require("dotenv").config();

const express = require("express");
const multer = require("multer");
const cors = require("cors");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const { createClient } = require("@supabase/supabase-js");

const fetchFn = (...args) => import("node-fetch").then(({ default: fetch }) => fetch(...args));
const app = express();
fs.mkdirSync(path.join(__dirname, "uploads"), { recursive: true });
const upload = multer({
  dest: path.join(__dirname, "uploads"),
  limits: { fileSize: 25 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (file.mimetype !== "application/pdf") return cb(new Error("Only PDF files are accepted"));
    cb(null, true);
  }
});

if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY || !process.env.YOCO_SECRET_KEY) {
  console.warn("Missing one or more required environment variables: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, YOCO_SECRET_KEY");
}

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
app.use(cors());
app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, "public")));

const PRICE_RAND = { blackwhite: 2, color: 6, copy: 2, scan: 2 };
const toCents = (rand) => Math.round(rand * 100);
const makeCode = () => crypto.randomBytes(4).toString("hex").toUpperCase();

function validPositiveInt(value, max = 500) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 && n <= max ? n : null;
}
function getPrice(service, colorMode, pages, copies) {
  const rate = service === "scan" ? PRICE_RAND.scan : ((service === "copy" || service === "id-copy") ? PRICE_RAND.copy : (colorMode === "color" ? PRICE_RAND.color : PRICE_RAND.blackwhite));
  return toCents(rate * pages * copies);
}
async function createYocoCheckout({ amountCents, code, description }) {
  const base = process.env.PUBLIC_BASE_URL;
  if (!base) throw new Error("PUBLIC_BASE_URL is not configured");
  const response = await fetchFn("https://payments.yoco.com/api/checkouts", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${process.env.YOCO_SECRET_KEY}`
    },
    body: JSON.stringify({
      amount: amountCents,
      currency: "ZAR",
      successUrl: `${base}/success.html?code=${encodeURIComponent(code)}`,
      cancelUrl: `${base}/cancel.html?code=${encodeURIComponent(code)}`,
      metadata: { order_code: code }
    })
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    console.error("YOCO CREATE CHECKOUT ERROR", response.status, data);
    throw new Error(data.message || data.error || `Yoco checkout failed (${response.status})`);
  }
  if (!data.id || !data.redirectUrl) throw new Error("Yoco response did not include checkout ID and redirect URL");
  return data;
}
async function verifyYocoCheckout(checkoutId, code) {
  const response = await fetchFn(`https://payments.yoco.com/api/checkouts/${encodeURIComponent(checkoutId)}`, {
    headers: { "Authorization": `Bearer ${process.env.YOCO_SECRET_KEY}` }
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.message || `Yoco verification failed (${response.status})`);

  const { data: order, error } = await supabase
    .from("print_orders")
    .select("code, amount_cents, status")
    .eq("code", code)
    .maybeSingle();
  if (error) throw error;
  if (!order) throw new Error("Order not found");

  const metadataCode = data.metadata?.order_code || data.metadata?.orderCode;
  const status = String(data.status || "").toLowerCase();
  const paid = ["completed", "succeeded", "successful", "paid"].includes(status);
  const amountMatches = Number(data.amount) === Number(order.amount_cents);
  const currencyMatches = String(data.currency || "").toUpperCase() === "ZAR";

  if (paid && amountMatches && currencyMatches && metadataCode === code) {
    const { error: updateError } = await supabase
      .from("print_orders")
      .update({ status: "paid" })
      .eq("code", code);
    if (updateError) throw updateError;
    return { paid: true, status, amount: data.amount, currency: data.currency };
  }
  return {
    paid: false,
    status: status || "pending",
    amountMatches,
    currencyMatches,
    metadataMatches: metadataCode === code
  };
}

// Existing public paid-print order. It now records the actual PDF in Supabase Storage.
app.post("/create-order", upload.single("file"), async (req, res) => {
  let localPath = req.file?.path;
  try {
    const file = req.file;
    if (!file) return res.status(400).json({ error: "No PDF uploaded" });
    const color = req.body.color === "color" ? "color" : "blackwhite";
    const copies = validPositiveInt(req.body.copies, 100);
    const pages = validPositiveInt(req.body.pages || 1, 500);
    if (!copies || !pages) return res.status(400).json({ error: "Invalid page or copy count" });

    const amountCents = getPrice("print", color, pages, copies);
    const code = makeCode();
    const storagePath = `${code}/${path.basename(file.originalname).replace(/[^\w.-]/g, "_")}`;

    const fileBuffer = fs.readFileSync(localPath);
    const { error: storageError } = await supabase.storage
      .from("paid-print-jobs")
      .upload(storagePath, fileBuffer, { contentType: "application/pdf", upsert: false });
    if (storageError) throw storageError;

    const { error: insertError } = await supabase.from("print_orders").insert([{
      code, bucket: "paid-print-jobs", file_name: file.originalname,
      file_path: storagePath, color_mode: color, copies, pages,
      amount_cents: amountCents, status: "pending"
    }]);
    if (insertError) {
      await supabase.storage.from("paid-print-jobs").remove([storagePath]);
      throw insertError;
    }

    const checkout = await createYocoCheckout({
      amountCents, code, description: `BiTS print order ${code}`
    });
    return res.json({
      checkoutUrl: checkout.redirectUrl,
      checkoutId: checkout.id,
      orderCode: code,
      amount: amountCents / 100
    });
  } catch (err) {
    console.error("CREATE ORDER ERROR:", err);
    return res.status(500).json({ error: err.message || "Could not create order" });
  } finally {
    if (localPath) fs.promises.unlink(localPath).catch(() => {});
  }
});

// Kiosk orders: charge is calculated on the server, never trusted from the kiosk UI.
app.post("/kiosk/create-checkout", async (req, res) => {
  try {
    const service = String(req.body.service || "");
    const allowed = ["usb-print", "phone-print", "copy", "id-copy", "scan"];
    if (!allowed.includes(service)) return res.status(400).json({ error: "Invalid service" });

    const pages = validPositiveInt(req.body.pages, 500);
    const copies = validPositiveInt(req.body.copies || 1, 100);
    const colorMode = req.body.colorMode === "color" ? "color" : "blackwhite";
    if (!pages || !copies) return res.status(400).json({ error: "Invalid pages or copies" });
    if (service === "scan" && copies !== 1) return res.status(400).json({ error: "Scan copies must be 1" });

    const priceService = service === "scan" ? "scan" : service;
    const amountCents = getPrice(priceService, colorMode, pages, copies);
    const code = makeCode();

    const { error } = await supabase.from("print_orders").insert([{
      code,
      bucket: "paid-print-jobs",
      file_name: `KIOSK-${service}`,
      file_path: "",
      color_mode: service === "scan" ? "scan" : colorMode,
      copies,
      pages,
      amount_cents: amountCents,
      status: "pending"
    }]);
    if (error) throw error;

    const checkout = await createYocoCheckout({
      amountCents, code, description: `BiTS ${service} ${code}`
    });
    return res.json({
      checkoutUrl: checkout.redirectUrl,
      checkoutId: checkout.id,
      orderCode: code,
      amount: amountCents / 100,
      amountCents
    });
  } catch (err) {
    console.error("KIOSK CHECKOUT ERROR:", err);
    return res.status(500).json({ error: err.message || "Could not create kiosk checkout" });
  }
});

// Called by the kiosk and success page. A redirect alone never marks an order paid.
app.get("/verify-payment", async (req, res) => {
  try {
    const checkoutId = String(req.query.checkoutId || "");
    const code = String(req.query.code || "");
    if (!checkoutId || !code) return res.status(400).json({ paid: false, error: "Missing checkoutId or code" });
    const result = await verifyYocoCheckout(checkoutId, code);
    return res.json(result);
  } catch (err) {
    console.error("VERIFY PAYMENT ERROR:", err);
    return res.status(500).json({ paid: false, error: "Payment verification unavailable" });
  }
});

app.get("/health", (_req, res) => res.json({ ok: true }));

const PORT = process.env.PORT || 10000;
app.listen(PORT, "0.0.0.0", () => console.log(`BiTS Paid Print Server running on ${PORT}`));
