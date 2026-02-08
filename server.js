require("dotenv").config();

const express = require("express");
const multer = require("multer");
const cors = require("cors");
const path = require("path");
const fs = require("fs");
const { createClient } = require("@supabase/supabase-js");

const app = express();
const upload = multer({ dest: "uploads/" });

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Serve website
app.use(express.static(path.join(__dirname, "public")));

// ===============================
// CREATE ORDER
// ===============================
app.post("/create-order", upload.single("file"), async (req, res) => {
  try {

    const file = req.file;
    const { color, copies } = req.body;

    if (!file) {
      return res.status(400).json({ error: "No file uploaded" });
    }

    // Generate short code
    const code = Math.random()
      .toString(36)
      .substring(2, 8)
      .toUpperCase();

    // ---------------------------
    // Upload file to Supabase Storage
    // ---------------------------
    const fileExt = path.extname(file.originalname);
    const storageFileName = `${code}${fileExt}`;

    const { error: uploadError } = await supabase
      .storage
      .from("paid-print-jobs")
      .upload(
        storageFileName,
        fs.createReadStream(file.path)
      );

    if (uploadError) {
      console.error("UPLOAD ERROR:", uploadError);
      return res.status(500).json({ error: "File upload failed" });
    }

    // ---------------------------
    // Insert into database
    // ---------------------------
    const { error: dbError } = await supabase
      .from("print_orders")
      .insert([
        {
          code: code,
          bucket: "paid-print-jobs",
          file_name: file.originalname,
          file_path: storageFileName,
          color_mode: color,
          copies: parseInt(copies),
          pages: 1,
          amount_cents: 0,
          status: "pending"
        }
      ]);

    if (dbError) {
      console.error("SUPABASE ERROR:", dbError);
      return res.status(500).json({
        error: dbError.message,
        details: dbError.details,
        hint: dbError.hint
      });
    }

    // ---------------------------
    // Success
    // ---------------------------
    res.json({
      success: true,
      code: code
    });

  } catch (err) {
    console.error("SERVER ERROR:", err);
    res.status(500).json({ error: "Server error" });
  }
});

// ===============================
// HEALTH CHECK
// ===============================
app.get("/health", (req, res) => {
  res.send("OK");
});

// ===============================
// START SERVER
// ===============================
const PORT = process.env.PORT || 10000;

app.listen(PORT, "0.0.0.0", () => {
  console.log(`✅ Server running on ${PORT}`);
});