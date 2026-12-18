import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import dotenv from "dotenv";


dotenv.config();

// connected to mongodb
import { MongoClient } from 'mongodb';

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
const db = connectedDB.db('blood-donation-app');
const usersCollection = db.collection('user');
const donationRequestsCollection = db.collection('donation-requests');

const app = express();
const PORT = process.env.PORT || 5000;

app.use(cors());
app.use(express.json());

app.get('/', (req, res) => {
  res.send('Blood Application Server is running!');
});




// Create donation request
app.post("/donation-request", async (req, res) => {
  try {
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

    // Get authenticated user information
    const requester = req.user;

    if (!requester) {
      return res.status(401).json({
        message: "Unauthorized",
      });
    }

    if (requester.status !== "active") {
      return res.status(403).json({
        message: "Blocked users cannot create donation requests",
      });
    }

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
      requestMessage,

      donor: null,
      status: "pending",

      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const result = await donationRequestsCollection.insertOne(
      newDonationRequest
    );

    res.status(201).json({
      message: "Donation request submitted successfully",
      id: result.insertedId,
    });
  } catch (error) {
    console.error("Error submitting donation request:", error);

    res.status(500).json({
      message: "Internal server error",
    });
  }
});




app.listen(PORT, () => {
  console.log(`Server is running on port ${PORT}`);
})