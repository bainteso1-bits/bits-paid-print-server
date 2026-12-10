
require("dotenv").config();

const express = require("express");
const multer = require("multer");
const cors = require("cors");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const { createClient } = require("@supabase/supabase-js");

// node-fetch v3 compatibility
const fetch = (...args) =>
  import("node-fetch").then(({ default: fetch }) => fetch(...args));

const app = express();
const PORT = process.env.PORT || 10000;

const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || "").replace(/\/+$/, "");
const BUCKET = process.env.SUPABASE_BUCKET || "paid-print-jobs";

const uploadDir = path.join(__dirname, "uploads");
fs.mkdirSync(uploadDir, { recursive: true });

const upload = multer({
  dest: uploadDir,
  limits: {
    fileSize: 25 * 1024 * 1024,
    files: 1
  },
  fileFilter: (req, file, cb) => {
    const valid =
      file.mimetype === "application/pdf" ||
      path.extname(file.originalname).toLowerCase() === ".pdf";

    if (!valid) {
      return cb(new Error("Only PDF files are accepted."));
    }

    cb(null, true);
  }
});

// Environment validation
if (!process.env.SUPABASE_URL ||
    !process.env.SUPABASE_SERVICE_ROLE_KEY) {
  throw new Error("Missing Supabase environment variables.");
}

if (!process.env.YOCO_SECRET_KEY) {
  throw new Error("Missing YOCO_SECRET_KEY.");
}

if (!PUBLIC_BASE_URL) {
  throw new Error("Missing PUBLIC_BASE_URL.");
}

// Supabase connection
const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY,
  {
    auth: {
      persistSession: false,
      autoRefreshToken: false
    }
  }
);

app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Serve website
app.use(express.static(path.join(__dirname, "public")));

// ======================================
// PRICES (AMOUNTS IN CENTS)
// ======================================

const PRICES = {
  blackwhite: Number(process.env.BW_PRICE_CENTS || 200),
  color: Number(process.env.COLOR_PRICE_CENTS || 600),
  copy: Number(process.env.COPY_PRICE_CENTS || 200),
  scan: Number(process.env.SCAN_PRICE_CENTS || 200)
};

// ======================================
// HELPER FUNCTIONS
// ======================================

function positiveInt(value, name, max = 500) {
  const number = Number(value);

  if (
    !Number.isSafeInteger(number) ||
    number < 1 ||
    number > max
  ) {
    throw new Error(
      `${name} must be between 1 and ${max}.`
    );
  }

  return number;
}

function generateOrderCode() {
  return crypto.randomBytes(4).toString("hex").toUpperCase();
}

async function removeLocalFile(filePath) {
  if (!filePath) return;

  try {
    await fs.promises.unlink(filePath);
  } catch (error) {
    console.error("Temporary file cleanup:", error.message);
  }
}

// Yoco API request
async function yocoRequest(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: {
      Authorization: `Bearer ${process.env.YOCO_SECRET_KEY}`,
      "Content-Type": "application/json",
      ...(options.headers || {})
    }
  });

  const raw = await response.text();

  let data = {};

  try {
    data = raw ? JSON.parse(raw) : {};
  } catch {
    data = { raw };
  }

  if (!response.ok) {
    console.error("YOCO ERROR:", data);

    throw new Error(
      data.message || `Yoco returned HTTP ${response.status}`
    );
  }

  return data;
}

function handleError(res, error) {
  console.error("SERVER ERROR:", error);

  res.status(500).json({
    success: false,
    error: "Server error. Please try again."
  });
}

// ======================================
// HEALTH CHECK
// ======================================

app.get("/health", (req, res) => {
  res.json({
    success: true,
    message: "BiTS Paid Print Server is running."
  });
});

// ======================================
// CREATE ORDER AND YOCO CHECKOUT
// ======================================

app.post("/create-order", upload.single("file"), async (req, res) => {
  let localFile = req.file?.path;
  let storagePath = null;
  let orderCode = null;
  let orderSaved = false;

  try {
    const file = req.file;

    if (!file) {
      return res.status(400).json({
        success: false,
        error: "Please select a PDF file."
      });
    }

    const color =
      req.body.color === "color" ? "color" : "blackwhite";

    const copies = positiveInt(
      req.body.copies || 1,
      "Copies",
      100
    );

    const pages = positiveInt(
      req.body.pages || 1,
      "Pages",
      500
    );

    const pricePerPage = PRICES[color];

    const totalAmount = pricePerPage * pages * copies;

    if (
      !Number.isSafeInteger(totalAmount) ||
      totalAmount <= 0
    ) {
      throw new Error("Invalid order amount.");
    }

    orderCode = generateOrderCode();

    const safeFileName = path
      .basename(file.originalname)
      .replace(/[^a-zA-Z0-9._-]/g, "_");

    storagePath =
      `${orderCode}/${Date.now()}_${safeFileName}`;

    // Upload PDF to Supabase Storage
    const fileBuffer = await fs.promises.readFile(localFile);

    const { error: storageError } = await supabase.storage
      .from(BUCKET)
      .upload(storagePath, fileBuffer, {
        contentType: "application/pdf",
        upsert: false
      });

    if (storageError) {
      throw new Error(
        `Supabase upload failed: ${storageError.message}`
      );
    }

    // Save order in Supabase database
    const { error: insertError } = await supabase
      .from("print_orders")
      .insert([{
        code: orderCode,
        bucket: BUCKET,
        file_name: safeFileName,
        file_path: storagePath,
        color_mode: color,
        copies: copies,
        pages: pages,
        amount_cents: totalAmount,
        status: "pending"
      }]);

    if (insertError) {
      throw new Error(
        `Order database error: ${insertError.message}`
      );
    }

    orderSaved = true;

    // Create Yoco checkout
    const checkout = await yocoRequest(
      "https://payments.yoco.com/api/checkouts",
      {
        method: "POST",
        body: JSON.stringify({
          amount: totalAmount,
          currency: "ZAR",

          successUrl:
            `${PUBLIC_BASE_URL}/success.html?code=${encodeURIComponent(orderCode)}`,

          cancelUrl:
            `${PUBLIC_BASE_URL}/cancel.html?code=${encodeURIComponent(orderCode)}`,

          metadata: {
            order_code: orderCode
          }
        })
      }
    );

    if (!checkout.id || !checkout.redirectUrl) {
      throw new Error(
        "Yoco did not return the checkout details."
      );
    }

    return res.json({
      success: true,
      checkoutId: checkout.id,
      orderCode: orderCode,
      checkoutUrl: checkout.redirectUrl,
      amountCents: totalAmount,
      amount: (totalAmount / 100).toFixed(2),
      currency: "ZAR"
    });

  } catch (error) {
    if (orderSaved && orderCode) {
      await supabase
        .from("print_orders")
        .update({ status: "checkout_failed" })
        .eq("code", orderCode);
    }

    if (storagePath) {
      await supabase.storage
        .from(BUCKET)
        .remove([storagePath]);
    }

    handleError(res, error);

  } finally {
    await removeLocalFile(localFile);
  }
});

// ======================================
// VERIFY YOCO PAYMENT
// NO WEBHOOK - DIRECT YOCO VERIFICATION
// ======================================

app.get("/verify-payment", async (req, res) => {
  try {
    const checkoutId = String(
      req.query.checkoutId || ""
    ).trim();

    const code = String(
      req.query.code || ""
    ).trim().toUpperCase();

    if (!checkoutId || !code) {
      return res.status(400).json({
        paid: false,
        error: "Missing payment reference."
      });
    }

    // Find order
    const { data: order, error: orderError } =
      await supabase
        .from("print_orders")
        .select(
          "code, amount_cents, status, bucket, file_path"
        )
        .eq("code", code)
        .maybeSingle();

    if (orderError) {
      throw new Error(orderError.message);
    }

    if (!order) {
      return res.status(404).json({
        paid: false,
        error: "Order not found."
      });
    }

    if (order.status === "paid") {
      return res.json({
        paid: true,
        code: code,
        status: "completed"
      });
    }

    // Retrieve checkout directly from Yoco
    const checkout = await yocoRequest(
      `https://payments.yoco.com/api/checkouts/${encodeURIComponent(checkoutId)}`,
      { method: "GET" }
    );

    const checkoutCode = String(
      checkout.metadata?.order_code || ""
    ).toUpperCase();

    const correctOrder = checkoutCode === code;

    const correctAmount =
      Number(checkout.amount) === Number(order.amount_cents);

    const correctCurrency =
      String(checkout.currency || "").toUpperCase() === "ZAR";

    const paymentCompleted =
      String(checkout.status || "").toLowerCase() === "completed";

    // Validate payment details
    if (
      !correctOrder ||
      !correctAmount ||
      !correctCurrency
    ) {
      console.error("PAYMENT MISMATCH:", {
        orderCode: code,
        checkoutCode,
        checkoutAmount: checkout.amount,
        expectedAmount: order.amount_cents,
        currency: checkout.currency
      });

      return res.status(409).json({
        paid: false,
        error: "Payment does not match this order."
      });
    }

    if (!paymentCompleted) {
      return res.json({
        paid: false,
        status: checkout.status || "pending"
      });
    }

    // Mark order as paid only after verification
    const { error: updateError } = await supabase
      .from("print_orders")
      .update({ status: "paid" })
      .eq("code", code)
      .neq("status", "paid");

    if (updateError) {
      throw new Error(updateError.message);
    }

    return res.json({
      paid: true,
      code: code,
      status: "completed"
    });

  } catch (error) {
    handleError(res, error);
  }
});

// ======================================
// ORDER STATUS
// ======================================

app.get("/order-status/:code", async (req, res) => {
  try {
    const code = String(
      req.params.code || ""
    ).trim().toUpperCase();

    const { data, error } = await supabase
      .from("print_orders")
      .select(
        "code, file_name, color_mode, copies, pages, amount_cents, status"
      )
      .eq("code", code)
      .maybeSingle();

    if (error) {
      throw new Error(error.message);
    }

    if (!data) {
      return res.status(404).json({
        success: false,
        error: "Order not found."
      });
    }

    res.json({
      success: true,
      order: data
    });

  } catch (error) {
    handleError(res, error);
  }
});

// ======================================
// ERROR HANDLER
// ======================================

app.use((error, req, res, next) => {
  console.error("REQUEST ERROR:", error);

  res.status(400).json({
    success: false,
    error: error.message || "Invalid request."
  });
});

// ======================================
// START SERVER
// ======================================

app.listen(PORT, "0.0.0.0", () => {
  console.log(
    `BiTS Paid Print Server running on port ${PORT}`
  );
});
