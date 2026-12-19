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

// Identify the logged-in user from the Better Auth session cookie.
// Simple version: read the cookie, find the session and the user in MongoDB.
// Nothing is blocked - without a session it falls back to a demo user.
app.use(async (req, res, next) => {
  try {
    // Cookie looks like: better-auth.session_token=<token>.<signature>
    const raw = (req.headers.cookie || "").match(
      /better-auth\.session_token=([^;]+)/
    )?.[1];
    const token = raw && decodeURIComponent(raw).split(".")[0];

    const session = token
      ? await sessionsCollection.findOne({
          token,
          expiresAt: { $gt: new Date() }, // not expired
        })
      : null;

    // session.userId can be a string or an ObjectId
    let user = session && (await usersCollection.findOne({ _id: session.userId }));
    if (!user && session && ObjectId.isValid(String(session.userId))) {
      user = await usersCollection.findOne({
        _id: new ObjectId(String(session.userId)),
      });
    }

    req.user = user
      ? {
          id: String(user._id),
          name: user.name,
          email: user.email,
          role: user.role || "donor",
          blocked: user.banned === true,
        }
      : {
          id: "demo-user",
          name: "Demo User",
          email: "demo@bloodlink.org",
          role: "donor",
          blocked: false,
        };

    next();
  } catch (error) {
    next(error);
  }
});


const BLOOD_GROUPS = ["A+", "A-", "B+", "B-", "AB+", "AB-", "O+", "O-"];
const REQUEST_STATUSES = ["pending", "inprogress", "done", "canceled"];

// ---------- helpers (used by the routes below - keep them in this file) ----------

// "6b25..." -> ObjectId (or null when the id is invalid)
function toObjectId(id) {
  return ObjectId.isValid(String(id)) ? new ObjectId(String(id)) : null;
}

// Donor information is only visible while the donation is in progress.
function publicRequest(request) {
  if (!request) return request;
  return {
    ...request,
    donor: request.status === "inprogress" ? request.donor : null,
  };
}

// Validate the fields shared by create and edit.
function validateRequestFields(body) {
  const {
    recipientName,
    recipientDistrict,
    recipientUpazila,
    hospitalName,
    fullAddress,
    bloodGroup,
    donationDate,
    donationTime,
  } = body;

  const required = {
    recipientName,
    recipientDistrict,
    recipientUpazila,
    hospitalName,
    fullAddress,
    bloodGroup,
    donationDate,
    donationTime,
  };

  for (const [field, value] of Object.entries(required)) {
    if (!value) return `${field} is required`;
  }

  if (!BLOOD_GROUPS.includes(bloodGroup)) {
    return `bloodGroup must be one of ${BLOOD_GROUPS.join(", ")}`;
  }

  if (Number.isNaN(new Date(donationDate).getTime())) {
    return "donationDate is not a valid date";
  }

  return null;
}



// routes 

app.get('/', (req, res) => {
  res.send('Blood Application Server is running!');
});


// For Donor Role
// Create donation request
app.post("/donation-request", async (req, res) => {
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
app.get("/donation-requests/recent", async (req, res) => {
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



// My requests with status filter + pagination (My Donation Requests page)
app.get("/donation-requests/mine", async (req, res) => {
  try {
    const { status } = req.query;
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit) || 10));

    const filter = { "requester.userId": req.user.id };

    if (status) {
      if (!REQUEST_STATUSES.includes(status)) {
        return res.status(400).json({ message: "Invalid status" });
      }
      filter.status = status;
    }

    const [data, total] = await Promise.all([
      donationRequestsCollection
        .find(filter)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .toArray(),
      donationRequestsCollection.countDocuments(filter),
    ]);

    res.status(200).json({
      data: data.map(publicRequest),
      total,
      page,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    });
  } catch (error) {
    console.error("Error fetching my donation requests:", error);
    res.status(500).json({ message: "Internal server error" });
  }
});

// All requests (admin / volunteer board)
// Counters for the dashboard home page
app.get("/stats", async (req, res) => {
  try {
    const [totalDonors, totalRequests, funding] = await Promise.all([
      // everyone who is a donor (users without a role are donors by default)
      usersCollection.countDocuments({
        $or: [{ role: "donor" }, { role: { $exists: false } }, { role: null }],
      }),
      donationRequestsCollection.countDocuments(),
      db
        .collection("fundings")
        .aggregate([{ $group: { _id: null, total: { $sum: "$amount" } } }])
        .toArray(),
    ]);

    res.status(200).json({
      totalDonors,
      totalFunding: funding[0]?.total ?? 0,
      totalRequests,
    });
  } catch (error) {
    console.error("Error fetching stats:", error);
    res.status(500).json({ message: "Internal server error" });
  }
});

// All users (admin) with status filter + pagination
app.get("/users", async (req, res) => {
  try {
    const { status } = req.query;
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit) || 10));

    const filter = {};
    if (status === "active") filter.banned = { $ne: true };
    else if (status === "blocked") filter.banned = true;
    else if (status) return res.status(400).json({ message: "Invalid status" });

    const [data, total] = await Promise.all([
      usersCollection
        .find(filter)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .toArray(),
      usersCollection.countDocuments(filter),
    ]);

    res.status(200).json({
      data: data.map((user) => ({
        id: String(user._id),
        name: user.name,
        email: user.email,
        image: user.image || null,
        role: user.role || "donor",
        status: user.banned === true ? "blocked" : "active",
      })),
      total,
      page,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    });
  } catch (error) {
    console.error("Error fetching users:", error);
    res.status(500).json({ message: "Internal server error" });
  }
});

// Block / unblock a user
app.patch("/users/:id/status", async (req, res) => {
  try {
    const { status } = req.body;
    if (!["active", "blocked"].includes(status)) {
      return res.status(400).json({ message: "status must be active or blocked" });
    }

    const id = toObjectId(req.params.id);
    if (!id) return res.status(400).json({ message: "Invalid user id" });

    const result = await usersCollection.updateOne(
      { _id: id },
      { $set: { banned: status === "blocked", status } }
    );

    if (result.matchedCount === 0) {
      return res.status(404).json({ message: "User not found" });
    }

    res.status(200).json({ message: `User is now ${status}` });
  } catch (error) {
    console.error("Error updating user status:", error);
    res.status(500).json({ message: "Internal server error" });
  }
});

// Change a user's role (donor -> volunteer -> admin)
app.patch("/users/:id/role", async (req, res) => {
  try {
    const { role } = req.body;
    if (!["donor", "volunteer", "admin"].includes(role)) {
      return res.status(400).json({ message: "Invalid role" });
    }

    const id = toObjectId(req.params.id);
    if (!id) return res.status(400).json({ message: "Invalid user id" });

    const result = await usersCollection.updateOne(
      { _id: id },
      { $set: { role } }
    );

    if (result.matchedCount === 0) {
      return res.status(404).json({ message: "User not found" });
    }

    res.status(200).json({ message: `User role changed to ${role}` });
  } catch (error) {
    console.error("Error updating user role:", error);
    res.status(500).json({ message: "Internal server error" });
  }
});

// All requests (admin / volunteer board) - status filter + pagination
app.get("/donation-requests", async (req, res) => {
  try {
    const { status } = req.query;
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit) || 10));

    const filter = {};
    if (status) {
      if (!REQUEST_STATUSES.includes(status)) {
        return res.status(400).json({ message: "Invalid status" });
      }
      filter.status = status;
    }

    const [data, total] = await Promise.all([
      donationRequestsCollection
        .find(filter)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .toArray(),
      donationRequestsCollection.countDocuments(filter),
    ]);

    res.status(200).json({
      data: data.map(publicRequest),
      total,
      page,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    });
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

    // The owner or an admin can do this.
    if (request.requester.userId !== req.user.id && req.user.role !== "admin") {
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

    // The owner or an admin can do this.
    if (request.requester.userId !== req.user.id && req.user.role !== "admin") {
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

    // The assigned donor, an admin or a volunteer can finish the donation.
    if (
      request.donor?.userId !== req.user.id &&
      req.user.role !== "admin" &&
      req.user.role !== "volunteer"
    ) {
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



// editable profile information
app.get("/profile", async (req, res) => {
  try {
    // req.user.id is a string - _id in MongoDB is an ObjectId.
    const user = await usersCollection.findOne({ _id: toObjectId(req.user.id) });
    if (!user) return res.status(404).json({ message: "User not found" });

    res.status(200).json({
      name: user.name,
      email: user.email,
      role: user.role || "donor",
      blocked: user.banned === true,
    });
  } catch (error) {
    console.error("Error fetching profile:", error);
    res.status(500).json({ message: "Internal server error" });
  }
});

app.put("/profile", async (req, res) => {
  try {
    // The email is never changed here.
    const { name, bloodGroup, district, upazila, image } = req.body;

    if (!name) {
      return res.status(400).json({ message: "Name is required" });
    }

    if (bloodGroup && !BLOOD_GROUPS.includes(bloodGroup)) {
      return res.status(400).json({ message: "Invalid blood group" });
    }

    const result = await usersCollection.updateOne(
      { _id: toObjectId(req.user.id) },
      {
        $set: {
          name,
          bloodGroup: bloodGroup || "",
          district: district || "",
          upazila: upazila || "",
          // Avatar URL from ImageBB (only when a new one was uploaded).
          ...(image ? { image } : {}),
        },
      }
    );

    if (result.matchedCount === 0) {
      return res.status(404).json({ message: "User not found" });
    }

    res.status(200).json({ message: "Profile updated successfully" });
  } catch (error) {
    console.error("Error updating profile:", error);
    res.status(500).json({ message: "Internal server error" });
  }
});


// Admin routes
// all-users (admin only)
app.get("/users", async (req, res) => {
  try {
    // if (req.user.role !== "admin") {
    //   return res.status(403).json({ message: "Only admins can access this route" });
    // }

    const users = await usersCollection.find().toArray();
    res.status(200).json(users.map(user => ({
      id: String(user._id),
      name: user.name,
      email: user.email,
      role: user.role || "donor",
      blocked: user.banned === true,
    })));
  } catch (error) {
    console.error("Error fetching users:", error);
    res.status(500).json({ message: "Internal server error" });
  }
});

app.listen(PORT, () => {
  console.log(`Server is running on port ${PORT}`);
});
