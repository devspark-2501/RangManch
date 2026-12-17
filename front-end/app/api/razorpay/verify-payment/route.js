import crypto from "crypto";
import mongoose from "mongoose";
import { connectDB } from "@/lib/mongodb";
import Exhibition from "@/models/Exhibition";
import Booking from "@/models/Booking";
import Payment from "@/models/Payment";
import { calculateTotalAmount, normalizeExtraTableCount } from "@/lib/pricing";

// Statuses that count toward a category's capacity
const CAPACITY_STATUSES = ["Pending", "Confirmed"];

export async function POST(req) {
  try {
    await connectDB();

    const body = await req.json();
    const {
      razorpayOrderId,
      razorpayPaymentId,
      razorpaySignature,
      vendorName,
      businessName,
      mobile,
      email,
      category,
      products,
      social,
      terms,
      extraTableCount,
      exhibitionId,
    } = body;

    // ── Validate required fields ─────────────────────────────────────────
    if (!razorpayOrderId || !razorpayPaymentId || !razorpaySignature) {
      return Response.json(
        { success: false, message: "Missing Razorpay payment fields." },
        { status: 400 }
      );
    }
    if (!exhibitionId) {
      return Response.json(
        { success: false, message: "Exhibition ID is required." },
        { status: 400 }
      );
    }
    if (!category?.trim()) {
      return Response.json(
        { success: false, message: "Category is required." },
        { status: 400 }
      );
    }

    // ── Verify Razorpay signature ────────────────────────────────────────
    const expectedSignature = crypto
      .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
      .update(`${razorpayOrderId}|${razorpayPaymentId}`)
      .digest("hex");

    if (expectedSignature !== razorpaySignature) {
      return Response.json(
        { success: false, message: "Payment verification failed. Invalid signature." },
        { status: 400 }
      );
    }

    // ── Idempotency: webhook may have already processed this order ───────
    const existingPayment = await Payment.findOne({ razorpayOrderId });
    if (existingPayment) {
      if (existingPayment.bookingId) {
        const existingBooking = await Booking.findById(existingPayment.bookingId).lean();
        return Response.json(
          { success: true, booking: existingBooking, payment: existingPayment, alreadyProcessed: true },
          { status: 200 }
        );
      }
      return Response.json(
        {
          success: false,
          message: `Payment received (Ref: ${razorpayPaymentId}), but no stall slot was available. Please contact support for a refund.`,
          payment: existingPayment,
        },
        { status: 409 }
      );
    }

    // ── Fetch exhibition ─────────────────────────────────────────────────
    const exhibition = await Exhibition.findById(exhibitionId).lean();
    if (!exhibition) {
      return Response.json(
        { success: false, message: "Exhibition not found." },
        { status: 404 }
      );
    }

    const categoryDef = (exhibition.categoryLimits ?? []).find(
      (c) => c.category === category
    );
    if (!categoryDef) {
      return Response.json(
        { success: false, message: "Category is not valid for this exhibition." },
        { status: 400 }
      );
    }

    // ── Server-side pricing ──────────────────────────────────────────────
    const safeCount = normalizeExtraTableCount(extraTableCount);
    const entryCost = Number(exhibition.entryCost) || 0;
    const extraTableCost = Number(exhibition.extraTableCost) || 0;
    const totalAmount = calculateTotalAmount(exhibition, safeCount);

    const session = await mongoose.startSession();

    try {
      let booking;
      let payment;
      let fullAfterPayment = false;

      await session.withTransaction(async () => {
        const existingCount = await Booking.countDocuments({
          exhibitionId: exhibition._id,
          category,
          status: { $in: CAPACITY_STATUSES },
        }).session(session);

        if (existingCount >= categoryDef.maxSlots) {
          fullAfterPayment = true;
          const [unallocatedPayment] = await Payment.create(
            [
              {
                bookingId: null,
                exhibitionId: exhibition._id,
                vendorName,
                email,
                mobile,
                amount: totalAmount,
                razorpayOrderId,
                razorpayPaymentId,
                razorpaySignature,
                paymentStatus: "Paid",
              },
            ],
            { session }
          );
          payment = unallocatedPayment;
          return;
        }

        const [newBooking] = await Booking.create(
          [
            {
              vendorName,
              businessName,
              mobile,
              email,
              category,
              products: products ?? "",
              social: social ?? "",
              terms: terms ?? false,
              status: "Confirmed",
              exhibitionId: exhibition._id,
              exhibitionTitle: exhibition.title,
              exhibitionDate: exhibition.date ?? "",
              exhibitionLocation: exhibition.location ?? "",
              entryCost,
              extraTableCost,
              extraTableCount: safeCount,
              totalAmount,
            },
          ],
          { session }
        );

        const [newPayment] = await Payment.create(
          [
            {
              bookingId: newBooking._id,
              exhibitionId: exhibition._id,
              vendorName,
              email,
              mobile,
              amount: totalAmount,
              razorpayOrderId,
              razorpayPaymentId,
              razorpaySignature,
              paymentStatus: "Paid",
            },
          ],
          { session }
        );

        booking = newBooking;
        payment = newPayment;
      });

      if (fullAfterPayment) {
        return Response.json(
          {
            success: false,
            message: `This category is full. Your payment was recorded for refund processing. Reference: ${razorpayPaymentId}`,
            payment,
          },
          { status: 409 }
        );
      }

      return Response.json(
        { success: true, booking, payment },
        { status: 201 }
      );
    } catch (err) {
      if (err.code === 11000) {
        const winningPayment = await Payment.findOne({ razorpayOrderId });
        const winningBooking = winningPayment?.bookingId
          ? await Booking.findById(winningPayment.bookingId).lean()
          : null;

        if (winningBooking) {
          return Response.json(
            { success: true, booking: winningBooking, payment: winningPayment, alreadyProcessed: true },
            { status: 200 }
          );
        }

        return Response.json(
          {
            success: false,
            message: `This category is full. Your payment was recorded for refund processing. Reference: ${razorpayPaymentId}`,
            payment: winningPayment,
          },
          { status: 409 }
        );
      }

      throw err;
    } finally {
      session.endSession();
    }
  } catch (error) {
    console.error("POST /api/razorpay/verify-payment error:", error);
    return Response.json(
      { success: false, message: error.message },
      { status: 500 }
    );
  }
}