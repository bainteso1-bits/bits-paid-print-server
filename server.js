require("dotenv").config();

const express = require("express");
const multer = require("multer");
const cors = require("cors");
const path = require("path");
const fetch = require("node-fetch");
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

// Serve static site
app.use(express.static(path.join(__dirname, "public")));

// ==========================
// CREATE ORDER + YOCO PAYMENT
// ==========================
app.post("/create-order", upload.single("file"), async (req, res) => {
  try {

    const file = req.file;
    const { color, copies } = req.body;

    if (!file) {
      return res.status(400).json({ error: "No file uploaded" });
    }

    // Pricing
    const bwPrice = Number(process.env.BW_PRICE_CENTS);
    const colorPrice = Number(process.env.COLOR_PRICE_CENTS);
    const pricePerCopy = color === "color" ? colorPrice : bwPrice;
    const totalAmount = pricePerCopy * Number(copies);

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
        copies: Number(copies),
        pages: 1,
        amount_cents: totalAmount,
        status: "pending"
      }]);

    if (error) {
      console.error("SUPABASE:", error);
      return res.status(500).json({ error: "Database insert failed" });
    }

    // Create YOCO checkout
    const yocoRes = await fetch("https://payments.yoco.com/api/checkouts", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${process.env.YOCO_SECRET_KEY}`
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

    if (!yocoData.redirectUrl) {
      console.error("YOCO:", yocoData);
      return res.status(500).json({ error: "Payment creation failed" });
    }

    // Send checkout + code
    res.json({
      checkoutUrl: yocoData.redirectUrl,
      checkoutId: yocoData.id,
      code: code
    });


  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Server error" });
  }
});


// ==========================
// VERIFY PAYMENT (NO WEBHOOK)
// ==========================
app.get("/verify-payment", async (req, res) => {
  try {

    const { checkoutId, code } = req.query;

    if (!checkoutId || !code) {
      return res.status(400).json({ error: "Missing parameters" });
    }

    const yocoRes = await fetch(
      `https://payments.yoco.com/api/checkouts/${checkoutId}`,
      {
        headers: {
          Authorization: `Bearer ${process.env.YOCO_SECRET_KEY}`
        }
      }
    );

    const yocoData = await yocoRes.json();

    if (yocoData.status === "succeeded") {

      const { error } = await supabase
        .from("print_orders")
        .update({ status: "paid" })
        .eq("code", code);

      if (error) {
        console.error(error);
        return res.status(500).json({ error: "Database update failed" });
      }

      return res.json({ paid: true });
    }

    res.json({ paid: false });

  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Verification error" });
  }
});


// Health
app.get("/health", (req, res) => {
  res.send("OK");
});

const PORT = process.env.PORT || 10000;

app.listen(PORT, "0.0.0.0", () => {
  console.log(`✅ Server running on ${PORT}`);
});