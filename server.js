require("dotenv").config();

const express = require("express");
const multer = require("multer");
const cors = require("cors");
const path = require("path");

const app = express();
const upload = multer({ dest: "uploads/" });

app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Serve website
app.use(express.static(path.join(__dirname, "public")));

// Upload endpoint
app.post("/create-order", upload.single("file"), (req, res) => {

  const file = req.file;
  const { color, copies } = req.body;

  if (!file) {
    return res.status(400).send("No file uploaded.");
  }

  console.log("File:", file.originalname);
  console.log("Color:", color);
  console.log("Copies:", copies);

  res.send("✅ Order received successfully!");
});

// Health check
app.get("/health", (req, res) => {
  res.send("OK");
});

// Start server
const PORT = process.env.PORT || 10000;

app.listen(PORT, "0.0.0.0", () => {
  console.log(`✅ Server running on ${PORT}`);
});