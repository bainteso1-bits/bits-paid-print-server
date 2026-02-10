require("dotenv").config();

const express = require("express");
const multer = require("multer");
const cors = require("cors");
const path = require("path");
const { createClient } = require("@supabase/supabase-js");

// ✅ Fix for node-fetch v3
const fetch = (...args) =>
  import("node-fetch").then(({ default: fetch }) => fetch(...args));

const app = express();
const upload = multer({ dest: "uploads/" });

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Serve frontend
app.use(express.static(path.join(__dirname, "public")));


// =======================
// CREATE ORDER + PAYMENT
// =======================
app.post("/create-order", upload.single("file"), async (req, res) => {
  try {
    const file = req.file;
    const { color, copies } = req.body;

    if (!file) {
      return res.status(400).json({ error: "No file uploaded" });
    }

    // Prices from env
    const bwPrice = parseInt(process.env.BW_PRICE_CENTS);
    const colorPrice = parseInt(process.env.COLOR_PRICE_CENTS);

    const pricePerCopy = color === "color" ? colorPrice : bwPrice;
    const totalAmount = pricePerCopy * parseInt(copies);

    // Generate order code
    const code = Math.random().toString(36).substring(2, 8).toUpperCase();

    // Save order
    const { error } = await supabase
      .from("print_orders")
      .insert([{
        code,
        bucket: "paid-print-jobs",
        file_name: file.originalname,
        file_path: "",
        color_mode: color,
        copies: parseInt(copies),
        pages: 1,
        amount_cents: totalAmount,
        status: "pending"
      }]);

    if (error) {
      console.error("SUPABASE ERROR:", error);
      return res.status(500).json({ error: error.message });
    }

    // Create YOCO checkout
    const yocoRes = await fetch("https://payments.yoco.com/api/checkouts", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${process.env.YOCO_SECRET_KEY}`
      },
      body: JSON.stringify({
        amount: totalAmount,
        currency: "ZAR",
        successUrl: `${process.env.PUBLIC_BASE_URL}/success.html`,
        cancelUrl: `${process.env.PUBLIC_BASE_URL}/cancel.html`,
        metadata: { order_code: code }
      })
    });

    const yocoData = await yocoRes.json();

    return res.json({
      checkoutUrl: yocoData.redirectUrl
    });

  } catch (err) {
    console.error("SERVER ERROR:", err);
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