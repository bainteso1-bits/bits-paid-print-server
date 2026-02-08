require("dotenv").config();

const express = require("express");
const multer = require("multer");
const cors = require("cors");
const path = require("path");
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

app.post("/create-order", upload.single("file"), async (req, res) => {

  try {
    const file = req.file;
    const { color, copies } = req.body;

    if (!file) {
      return res.status(400).json({ error: "No file uploaded" });
    }

    // Generate short code
    const code = Math.random().toString(36).substring(2, 8).toUpperCase();

    const { error } = await supabase
      .from("print_orders")
      .insert([
        {
          code: code,
          bucket: "paid-print-jobs",
          file_name: file.originalname,
          file_path: "",
          color_mode: color,
          copies: parseInt(copies),
          pages: 1,
          amount_cents: 0,
          status: "pending"
        }
      ]);

    if (error) {
      console.error("SUPABASE ERROR:", error);
      return res.status(500).json({
        error: error.message,
        details: error.details,
        hint: error.hint
      });
    }

    res.json({
      success: true,
      code: code
    });

  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Server error" });
  }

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