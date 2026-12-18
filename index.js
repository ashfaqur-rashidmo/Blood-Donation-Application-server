import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import { MongoClient, ObjectId } from 'mongodb';

// connected to mongodb
const client = new MongoClient(process.env.MONGODB_URI);

export async function connectToMongoDB() {
  try {
    await client.connect();
    console.log("You successfully connected to MongoDB!");
    return client;
  } catch (err) {
    console.dir(err);
  }
}

const connectedDB = await connectToMongoDB();
if (!connectedDB) {
  console.error("Could not connect to MongoDB. Exiting.");
  process.exit(1);
}

const db = connectedDB.db('blood-donation-app');
const usersCollection = db.collection('user');
const sessionsCollection = db.collection('session'); // created by Better Auth
const donationRequestsCollection = db.collection('donation-requests');

const app = express();
const PORT = process.env.PORT || 5000;

// credentials: true so the browser sends the Better Auth session cookie
app.use(cors({
  origin: process.env.CLIENT_URL || 'http://localhost:3000',
  credentials: true,
}));
app.use(express.json());

const BLOOD_GROUPS = ["A+", "A-", "B+", "B-", "AB+", "AB-", "O+", "O-"];
const REQUEST_STATUSES = ["pending", "inprogress", "done", "canceled"];


// routes 

app.get('/', (req, res) => {
  res.send('Blood Application Server is running!');
});


// For Donor Role
// Create donation request
app.post("/donation-request",  async (req, res) => {
  try {
    const requester = req.user;

    if (requester.blocked) {
      return res.status(403).json({
        message: "Blocked users cannot create donation requests",
      });
    }

    const error = validateRequestFields(req.body);
    if (error) {
      return res.status(400).json({ message: error });
    }

    const {
      recipientName,
      recipientDistrict,
      recipientUpazila,
      hospitalName,
      fullAddress,
      bloodGroup,
      donationDate,
      donationTime,
      requestMessage,
    } = req.body;

    const newDonationRequest = {
      requester: {
        userId: requester.id,
        name: requester.name,
        email: requester.email,
      },

      recipientName,
      recipientDistrict,
      recipientUpazila,
      hospitalName,
      fullAddress,
      bloodGroup,
      donationDate: new Date(donationDate),
      donationTime,
      requestMessage: requestMessage || "",

      donor: null,
      status: "pending",

      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const result = await donationRequestsCollection.insertOne(newDonationRequest);

    res.status(201).json({
      message: "Donation request submitted successfully",
      id: result.insertedId,
    });
  } catch (error) {
    console.error("Error submitting donation request:", error);
    res.status(500).json({ message: "Internal server error" });
  }
});


// My recent 3 requests (Dashboard home)
app.get("/donation-requests/recent",  async (req, res) => {
  try {
    const recent = await donationRequestsCollection
      .find({ "requester.userId": req.user.id })
      .sort({ createdAt: -1 })
      .limit(3)
      .toArray();

    res.status(200).json(recent.map(publicRequest));
  } catch (error) {
    console.error("Error fetching recent donation requests:", error);
    res.status(500).json({ message: "Internal server error" });
  }
});



// All requests (admin / volunteer board)
app.get("/donation-requests", async (req, res) => {
  try {
    const donationRequests = await donationRequestsCollection
      .find()
      .sort({ createdAt: -1 })
      .toArray();

    res.status(200).json(donationRequests.map(publicRequest));
  } catch (error) {
    console.error("Error fetching donation requests:", error);
    res.status(500).json({ message: "Internal server error" });
  }
});

// One request (details page)
app.get("/donation-requests/:id", async (req, res) => {
  try {
    const id = toObjectId(req.params.id);
    if (!id) return res.status(400).json({ message: "Invalid request id" });

    const request = await donationRequestsCollection.findOne({ _id: id });
    if (!request) return res.status(404).json({ message: "Donation request not found" });

    res.status(200).json(publicRequest(request));
  } catch (error) {
    console.error("Error fetching donation request:", error);
    res.status(500).json({ message: "Internal server error" });
  }
});

// Edit request (only the requester, not after done/canceled)
app.put("/donation-request/:id", async (req, res) => {
  try {
    const id = toObjectId(req.params.id);
    if (!id) return res.status(400).json({ message: "Invalid request id" });

    const request = await donationRequestsCollection.findOne({ _id: id });
    if (!request) return res.status(404).json({ message: "Donation request not found" });

    if (request.requester.userId !== req.user.id) {
      return res.status(403).json({ message: "You can only edit your own requests" });
    }

    if (["done", "canceled"].includes(request.status)) {
      return res.status(400).json({ message: "A finished request cannot be edited" });
    }

    const error = validateRequestFields(req.body);
    if (error) return res.status(400).json({ message: error });

    const {
      recipientName,
      recipientDistrict,
      recipientUpazila,
      hospitalName,
      fullAddress,
      bloodGroup,
      donationDate,
      donationTime,
      requestMessage,
    } = req.body;

    await donationRequestsCollection.updateOne(
      { _id: id },
      {
        $set: {
          recipientName,
          recipientDistrict,
          recipientUpazila,
          hospitalName,
          fullAddress,
          bloodGroup,
          donationDate: new Date(donationDate),
          donationTime,
          requestMessage: requestMessage || "",
          updatedAt: new Date(),
        },
      }
    );

    res.status(200).json({ message: "Donation request updated successfully" });
  } catch (error) {
    console.error("Error updating donation request:", error);
    res.status(500).json({ message: "Internal server error" });
  }
});

// Delete request (only the requester)
app.delete("/donation-request/:id", async (req, res) => {
  try {
    const id = toObjectId(req.params.id);
    if (!id) return res.status(400).json({ message: "Invalid request id" });

    const request = await donationRequestsCollection.findOne({ _id: id });
    if (!request) return res.status(404).json({ message: "Donation request not found" });

    if (request.requester.userId !== req.user.id) {
      return res.status(403).json({ message: "You can only delete your own requests" });
    }

    await donationRequestsCollection.deleteOne({ _id: id });

    res.status(200).json({ message: "Donation request deleted successfully" });
  } catch (error) {
    console.error("Error deleting donation request:", error);
    res.status(500).json({ message: "Internal server error" });
  }
});

// A donor accepts a pending request -> status becomes inprogress + donor info
app.patch("/donation-request/:id/assign", async (req, res) => {
  try {
    const id = toObjectId(req.params.id);
    if (!id) return res.status(400).json({ message: "Invalid request id" });

    const request = await donationRequestsCollection.findOne({ _id: id });
    if (!request) return res.status(404).json({ message: "Donation request not found" });

    if (request.status !== "pending") {
      return res.status(400).json({ message: "Only pending requests can be accepted" });
    }

    if (request.requester.userId === req.user.id) {
      return res.status(400).json({ message: "You cannot donate to your own request" });
    }

    await donationRequestsCollection.updateOne(
      { _id: id },
      {
        $set: {
          donor: {
            userId: req.user.id,
            name: req.user.name,
            email: req.user.email,
          },
          status: "inprogress",
          updatedAt: new Date(),
        },
      }
    );

    res.status(200).json({ message: "You are now the donor for this request" });
  } catch (error) {
    console.error("Error assigning donor:", error);
    res.status(500).json({ message: "Internal server error" });
  }
});

// The assigned donor marks the donation done or canceled (only from inprogress)
app.patch("/donation-request/:id/status", async (req, res) => {
  try {
    const { status } = req.body;
    if (!["done", "canceled"].includes(status)) {
      return res.status(400).json({ message: "status must be done or canceled" });
    }

    const id = toObjectId(req.params.id);
    if (!id) return res.status(400).json({ message: "Invalid request id" });

    const request = await donationRequestsCollection.findOne({ _id: id });
    if (!request) return res.status(404).json({ message: "Donation request not found" });

    if (request.status !== "inprogress") {
      return res.status(400).json({ message: "Only in-progress donations can be finished" });
    }

    if (request.donor?.userId !== req.user.id) {
      return res.status(403).json({ message: "Only the assigned donor can change the status" });
    }

    await donationRequestsCollection.updateOne(
      { _id: id },
      { $set: { status, updatedAt: new Date() } }
    );

    res.status(200).json({ message: `Donation marked as ${status}` });
  } catch (error) {
    console.error("Error updating donation status:", error);
    res.status(500).json({ message: "Internal server error" });
  }
});

app.listen(PORT, () => {
  console.log(`Server is running on port ${PORT}`);
});
