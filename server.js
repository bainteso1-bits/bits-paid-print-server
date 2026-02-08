require("dotenv").config();

const express = require("express");
const multer = require("multer");
const cors = require("cors");
const path = require("path");
const axios = require("axios");
const crypto = require("crypto");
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

// Serve frontend
app.use(express.static(path.join(__dirname, "public")));

// -----------------------------
// CREATE ORDER + YOCO CHECKOUT
// -----------------------------
app.post("/create-order", upload.single("file"), async (req, res) => {
  try {
    const file = req.file;
    const { color, copies } = req.body;

    if (!file) return res.status(400).json({ error: "No file uploaded" });

    const code = Math.random().toString(36).substring(2, 8).toUpperCase();

    const pricePerPage =
      color === "Color"
        ? Number(process.env.COLOR_PRICE_CENTS)
        : Number(process.env.BW_PRICE_CENTS);

    const pages = 1; // later: auto detect
    const amount = pricePerPage * pages * Number(copies);

    // Save order
    const { error } = await supabase.from("print_orders").insert([
      {
        code,
        bucket: "paid-print-jobs",
        file_name: file.originalname,
        file_path: "",
        color_mode: color,
        copies: Number(copies),
        pages,
        amount_cents: amount,
        status: "pending"
      }
    ]);

    if (error) return res.status(500).json({ error: error.message });

    // Create YOCO checkout
    const yoco = await axios.post(
      "https://payments.yoco.com/api/checkouts",
      {
        amount: amount,
        currency: "ZAR",
        successUrl: `${process.env.PUBLIC_BASE_URL}/success.html`,
        cancelUrl: `${process.env.PUBLIC_BASE_URL}/cancel.html`,
        metadata: { code }
      },
      {
        headers: {
          Authorization: `Bearer ${process.env.YOCO_SECRET_KEY}`
        }
      }
    );

    res.json({
      checkoutUrl: yoco.data.redirectUrl,
      code
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Server error" });
  }
});

// -----------------------------
// YOCO WEBHOOK
// -----------------------------
app.post("/yoco-webhook", express.raw({ type: "*/*" }), async (req, res) => {
  const signature = req.headers["webhook-signature"];

  const hash = crypto
    .createHmac("sha256", process.env.YOCO_WEBHOOK_SECRET)
    .update(req.body)
    .digest("hex");

  if (hash !== signature) return res.sendStatus(401);

  const event = JSON.parse(req.body.toString());

  if (event.type === "payment.succeeded") {
    const code = event.payload.metadata.code;

    await supabase
      .from("print_orders")
      .update({ status: "paid" })
      .eq("code", code);
  }

  res.sendStatus(200);
});

// -----------------------------
// HEALTH CHECK
// -----------------------------
app.get("/health", (req, res) => {
  res.send("OK");
});

// -----------------------------
const PORT = process.env.PORT || 10000;
app.listen(PORT, "0.0.0.0", () => {
  console.log(`✅ Server running on ${PORT}`);
});