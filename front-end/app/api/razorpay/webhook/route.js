import crypto from "crypto";
import { connectDB } from "@/lib/mongodb";
import Exhibition from "@/models/Exhibition";
import Booking from "@/models/Booking";
import Payment from "@/models/Payment";
import { calculateTotalAmount, normalizeExtraTableCount } from "@/lib/pricing";

const CAPACITY_STATUSES = ["Pending", "Confirmed"];

export async function POST(req) {
  let rawBody;
  try {
    rawBody = await req.text();
  } catch (err) {
    console.error("Webhook: failed to read raw body", err);
    return Response.json({ success: false, message: "Invalid body" }, { status: 400 });
  }

  const signature = req.headers.get("x-razorpay-signature");
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET;

  if (!secret) {
    console.error("Webhook: RAZORPAY_WEBHOOK_SECRET is not set");
    return Response.json({ success: false, message: "Server misconfigured" }, { status: 500 });
  }
  if (!signature) {
    return Response.json({ success: false, message: "Missing signature" }, { status: 400 });
  }

  const expectedSignature = crypto
    .createHmac("sha256", secret)
    .update(rawBody)
    .digest("hex");

  const signaturesMatch =
    expectedSignature.length === signature.length &&
    crypto.timingSafeEqual(Buffer.from(expectedSignature), Buffer.from(signature));

  if (!signaturesMatch) {
    console.warn("Webhook: signature mismatch — rejecting");
    return Response.json({ success: false, message: "Invalid signature" }, { status: 400 });
  }

  let payload;
  try {
    payload = JSON.parse(rawBody);
  } catch (err) {
    console.error("Webhook: failed to parse JSON", err);
    return Response.json({ success: false, message: "Invalid JSON" }, { status: 400 });
  }

  const event = payload.event;

  try {
    await connectDB();

    switch (event) {
      case "payment.captured":
        await handlePaymentCaptured(payload);
        break;

      case "payment.failed":
        await handlePaymentFailed(payload);
        break;

      case "refund.processed":
        await handleRefundProcessed(payload);
        break;

      default:
        console.log(`Webhook: ignoring unhandled event "${event}"`);
    }

    return Response.json({ success: true }, { status: 200 });
  } catch (error) {
    console.error(`Webhook: error handling "${event}"`, error);
    return Response.json({ success: false, message: error.message }, { status: 500 });
  }
}

async function handlePaymentCaptured(payload) {
  const paymentEntity = payload.payload?.payment?.entity;
  if (!paymentEntity) {
    console.warn("Webhook: payment.captured missing payment entity");
    return;
  }

  const razorpayPaymentId = paymentEntity.id;
  const razorpayOrderId = paymentEntity.order_id;
  const amountInPaise = paymentEntity.amount;

  if (!razorpayOrderId) {
    console.warn("Webhook: payment.captured missing order_id");
    return;
  }

  const existing = await Payment.findOne({ razorpayOrderId });
  if (existing) {
    if (existing.paymentStatus !== "Paid") {
      existing.paymentStatus = "Paid";
      existing.razorpayPaymentId = razorpayPaymentId;
      await existing.save();
    }
    if (existing.bookingId) {
      await Booking.findByIdAndUpdate(existing.bookingId, { status: "Confirmed" });
    }
    return;
  }

  const notes = paymentEntity.notes ?? {};
  const { exhibitionId, category, vendorName, businessName, mobile, email, products, social } = notes;

  if (!exhibitionId || !category) {
    console.warn("Webhook: payment.captured order has insufficient notes to build a booking", { razorpayOrderId });
    return;
  }

  const exhibition = await Exhibition.findById(exhibitionId).lean();
  if (!exhibition) {
    console.warn("Webhook: exhibition not found for captured payment", { exhibitionId, razorpayOrderId });
    return;
  }

  const categoryDef = (exhibition.categoryLimits ?? []).find((c) => c.category === category);
  if (!categoryDef) {
    console.warn("Webhook: category not valid for exhibition", { category, exhibitionId });
    return;
  }

  const extraTableCount = normalizeExtraTableCount(notes.extraTableCount);
  const entryCost = Number(exhibition.entryCost) || 0;
  const extraTableCost = Number(exhibition.extraTableCost) || 0;
  const totalAmount = calculateTotalAmount(exhibition, extraTableCount);

  if (totalAmount * 100 !== amountInPaise) {
    console.warn("Webhook: captured amount does not match expected amount — flagging, not auto-confirming", {
      razorpayOrderId, expectedPaise: totalAmount * 100, capturedPaise: amountInPaise,
    });
    await createPaymentRecordOnly({
      razorpayOrderId, razorpayPaymentId, exhibitionId, vendorName, email, mobile,
      amount: amountInPaise / 100, status: "Paid",
    });
    return;
  }

  const existingCount = await Booking.countDocuments({
    exhibitionId: exhibition._id,
    category,
    status: { $in: CAPACITY_STATUSES },
  });
  if (existingCount >= categoryDef.maxSlots) {
    console.warn("Webhook: category filled before webhook could create booking — needs manual refund", {
      razorpayOrderId, razorpayPaymentId, category, exhibitionId,
    });
    await createPaymentRecordOnly({
      razorpayOrderId, razorpayPaymentId, exhibitionId, vendorName, email, mobile,
      amount: totalAmount, status: "Paid",
    });
    return;
  }

  let booking;
  try {
    booking = await Booking.create({
      vendorName: vendorName ?? "",
      businessName: businessName ?? "",
      mobile: mobile ?? "",
      email: email ?? "",
      category,
      products: products ?? "",
      social: social ?? "",
      terms: true,
      status: "Confirmed",
      exhibitionId: exhibition._id,
      exhibitionTitle: exhibition.title,
      exhibitionDate: exhibition.date ?? "",
      exhibitionLocation: exhibition.location ?? "",
      entryCost,
      extraTableCost,
      extraTableCount,
      totalAmount,
    });

    await Payment.create({
      bookingId: booking._id,
      exhibitionId: exhibition._id,
      vendorName: vendorName ?? "",
      email: email ?? "",
      mobile: mobile ?? "",
      amount: totalAmount,
      razorpayOrderId,
      razorpayPaymentId,
      paymentStatus: "Paid",
    });
  } catch (err) {
    if (err.code === 11000) {
      if (booking) {
        await Booking.findByIdAndDelete(booking._id);
      }
      console.log("Webhook: payment already processed by verify-payment, skipping duplicate", { razorpayOrderId });
      return;
    }
    throw err;
  }
}

async function createPaymentRecordOnly({ razorpayOrderId, razorpayPaymentId, exhibitionId, vendorName, email, mobile, amount, status }) {
  try {
    await Payment.create({
      bookingId: null,
      exhibitionId,
      vendorName: vendorName ?? "",
      email: email ?? "",
      mobile: mobile ?? "",
      amount,
      razorpayOrderId,
      razorpayPaymentId,
      paymentStatus: status,
    });
  } catch (err) {
    if (err.code === 11000) return;
    throw err;
  }
}

async function handlePaymentFailed(payload) {
  const paymentEntity = payload.payload?.payment?.entity;
  if (!paymentEntity) return;

  const razorpayOrderId = paymentEntity.order_id;
  const razorpayPaymentId = paymentEntity.id;
  if (!razorpayOrderId) return;

  const existing = await Payment.findOne({ razorpayOrderId });
  if (existing) {
    if (existing.paymentStatus === "Paid") return;
    existing.paymentStatus = "Failed";
    existing.razorpayPaymentId = razorpayPaymentId;
    await existing.save();
    return;
  }

  const notes = paymentEntity.notes ?? {};
  if (!notes.exhibitionId) return;

  await createPaymentRecordOnly({
    razorpayOrderId,
    razorpayPaymentId,
    exhibitionId: notes.exhibitionId,
    vendorName: notes.vendorName,
    email: notes.email,
    mobile: notes.mobile,
    amount: (paymentEntity.amount ?? 0) / 100,
    status: "Failed",
  });
}

async function handleRefundProcessed(payload) {
  const refundEntity = payload.payload?.refund?.entity;
  if (!refundEntity) return;

  const razorpayPaymentId = refundEntity.payment_id;
  if (!razorpayPaymentId) return;

  const payment = await Payment.findOne({ razorpayPaymentId });
  if (!payment) {
    console.warn("Webhook: refund.processed for unknown paymentId", { razorpayPaymentId });
    return;
  }

  if (payment.paymentStatus === "Refunded") return;

  payment.paymentStatus = "Refunded";
  await payment.save();

  if (payment.bookingId) {
    await Booking.findByIdAndUpdate(payment.bookingId, { status: "Cancelled" });
  }
}