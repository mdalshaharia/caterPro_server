import { Router } from "express";
import { randomBytes } from "node:crypto";
import { ObjectId } from "mongodb";
import { verifyAuth, requireRole, findUserById } from "../middleware/auth.js";
import { getAuthBaseURL } from "../auth/auth.js";
import { findBookingById } from "./bookings.js";
import {
  isGatewayConfigured,
  isWebhookConfigured,
  initiateStripePayment,
  retrieveStripeSession,
  refundStripePayment,
  constructStripeEvent,
} from "../services/payment.js";
import { createNotification } from "../services/notify.js";

function clientOrigin() {
  return (process.env.CLIENT_URLS || "http://localhost:3000").split(",")[0].trim();
}

function generateTranId() {
  const stamp = Date.now().toString(36).toUpperCase();
  const rand = randomBytes(4).toString("hex").toUpperCase();
  return `CP${stamp}${rand}`.slice(0, 30);
}

function serializePayment(payment, extra = {}) {
  return {
    id: String(payment._id),
    bookingId: String(payment.bookingId),
    customerId: String(payment.customerId),
    managerId: String(payment.managerId),
    amount: payment.amount,
    currency: payment.currency ?? "BDT",
    tranId: payment.tranId,
    gatewayTranId: payment.gatewayTranId ?? null,
    method: payment.method ?? null,
    status: payment.status,
    paidAt: payment.paidAt ?? null,
    refundId: payment.refundId ?? null,
    refundedAt: payment.refundedAt ?? null,
    ...extra,
    createdAt: payment.createdAt ?? null,
    updatedAt: payment.updatedAt ?? null,
  };
}

async function findPaymentByTranId(db, tranId) {
  if (!tranId) return null;
  return db.collection("payments").findOne({ tranId: String(tranId) });
}

async function findPaymentByStripeSession(db, sessionId) {
  if (!sessionId) return null;
  return db.collection("payments").findOne({ stripeSessionId: String(sessionId) });
}

async function findPaymentForCallback(db, { session_id, tran_id }) {
  return (
    (await findPaymentByStripeSession(db, session_id)) ??
    (await findPaymentByTranId(db, tran_id))
  );
}

async function enrich(db, payment) {
  const booking = await findBookingById(db, payment.bookingId);
  const customer = await findUserById(db, payment.customerId);
  const manager = await findUserById(db, payment.managerId);
  return serializePayment(payment, {
    packageName: booking?.packageName ?? null,
    eventDate: booking?.eventDate ?? null,
    customer: customer ? { id: customer.id ?? String(customer._id), name: customer.name, email: customer.email } : null,
    manager: manager
      ? { id: manager.id ?? String(manager._id), name: manager.name, businessName: manager.businessName ?? null }
      : null,
  });
}

// The ONLY path that can mark a payment/booking paid: a Stripe Checkout
// Session (retrieved server-side, or delivered by signed webhook) whose
// payment_status is "paid" and whose tran_id/amount/currency match our
// records. Forged or mismatched sessions never mark paid.
async function finalizeFromStripeSession(db, payment, session) {
  if (!payment || !session) return { ok: false };
  if (payment.status === "paid") return { ok: true, alreadyPaid: true };

  const matches =
    session.payment_status === "paid" &&
    session.metadata?.tran_id === payment.tranId &&
    Number(session.amount_total) === Math.round(Number(payment.amount) * 100) &&
    (!session.currency || String(session.currency).toLowerCase() === "bdt");

  if (!matches) {
    await db.collection("payments").updateOne(
      { _id: payment._id },
      { $set: { status: "failed", rawResponse: summarizeSession(session), updatedAt: new Date() } },
    );
    await db.collection("bookings").updateOne(
      { _id: payment.bookingId },
      { $set: { paymentStatus: "failed", updatedAt: new Date() } },
    );
    return { ok: false };
  }

  const paymentIntent = session.payment_intent;
  const now = new Date();
  await db.collection("payments").updateOne(
    { _id: payment._id },
    {
      $set: {
        status: "paid",
        gatewayTranId: typeof paymentIntent === "string" ? paymentIntent : paymentIntent?.id ?? null,
        method: "stripe",
        paidAt: now,
        rawResponse: summarizeSession(session),
        updatedAt: now,
      },
    },
  );
  await db
    .collection("bookings")
    .updateOne({ _id: payment.bookingId }, { $set: { paymentStatus: "paid", updatedAt: now } });
  // Notify both parties that payment succeeded (best-effort).
  try {
    const booking = await findBookingById(db, payment.bookingId);
    await Promise.allSettled([
      createNotification(db, {
        userId: payment.customerId,
        type: "payment_paid",
        title: "Payment successful",
        body: `Your payment of ${payment.amount} BDT for ${booking?.packageName ?? "your booking"} is confirmed. Thank you!`,
        bookingId: payment.bookingId,
      }),
      createNotification(db, {
        userId: payment.managerId,
        type: "payment_received",
        title: "Payment received",
        body: `${payment.amount} BDT received for ${booking?.packageName ?? "your booking"}.`,
        bookingId: payment.bookingId,
      }),
    ]);
  } catch (notifyErr) {
    console.warn("Payment notification skipped:", notifyErr.message);
  }
  return { ok: true };
}

function summarizeSession(session) {
  return {
    id: session.id ?? null,
    status: session.status ?? null,
    payment_status: session.payment_status ?? null,
    amount_total: session.amount_total ?? null,
    currency: session.currency ?? null,
    tran_id: session.metadata?.tran_id ?? null,
    payment_intent: typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent?.id ?? null,
  };
}

async function markFailed(db, payment, rawResponse) {
  if (!payment || payment.status === "paid") return;
  await db.collection("payments").updateOne(
    { _id: payment._id },
    { $set: { status: "failed", rawResponse: rawResponse ?? null, updatedAt: new Date() } },
  );
  await db.collection("bookings").updateOne(
    { _id: payment.bookingId },
    { $set: { paymentStatus: "failed", updatedAt: new Date() } },
  );
}

// Stripe webhook handler — mounted in app.js BEFORE the JSON body parser so
// req.body is the raw payload needed for signature verification.
export function createStripeWebhookHandler(db) {
  return async function handleStripeWebhook(req, res) {
    try {
      if (!isWebhookConfigured()) {
        return res.status(503).json({ message: "Stripe webhook is not configured on the server yet" });
      }
      let event;
      try {
        event = constructStripeEvent(req.body, req.headers["stripe-signature"]);
      } catch {
        return res.status(400).json({ message: "Invalid webhook signature" });
      }

      if (event.type !== "checkout.session.completed" && event.type !== "checkout.session.async_payment_succeeded") {
        return res.json({ received: true, ignored: event.type });
      }
      const session = event.data?.object ?? {};
      const payment =
        (await findPaymentByTranId(db, session.metadata?.tran_id)) ??
        (await findPaymentByStripeSession(db, session.id));
      if (!payment) {
        return res.json({ received: true, ignored: "unknown payment" });
      }
      // Webhook session objects carry payment_status/amount/metadata but the
      // PaymentIntent is only an id string — finalize directly from it.
      const result = await finalizeFromStripeSession(db, payment, session);
      return res.json({ received: true, ok: result.ok });
    } catch (err) {
      console.error(err);
      return res.status(500).json({ message: "Webhook processing failed" });
    }
  };
}

export function createPaymentRoutes(db) {
  const router = Router();
  const customerOnly = [verifyAuth(db), requireRole("customer")];
  const managerOnly = [verifyAuth(db), requireRole("manager")];
  const adminOnly = [verifyAuth(db), requireRole("admin")];

  // Customer: start payment for a completed, unpaid booking.
  router.post("/payments/initiate/:bookingId", ...customerOnly, async (req, res, next) => {
    try {
      if (!isGatewayConfigured()) {
        return res.status(503).json({ message: "Online payment is not configured on the server yet" });
      }
      const booking = await findBookingById(db, req.params.bookingId);
      if (!booking) return res.status(404).json({ message: "Booking not found" });
      if (String(booking.customerId) !== req.userId) {
        return res.status(403).json({ message: "You can only pay for your own bookings" });
      }
      if (booking.status !== "completed") {
        return res.status(400).json({ message: "Payment is available only after the event is completed" });
      }
      if (booking.paymentStatus === "paid") {
        return res.status(400).json({ message: "This booking has already been paid" });
      }
      // A refunded payment may be paid again: the refunded record stays as
      // history and a fresh payment is created for the still-completed booking.

      // Supersede any earlier pending attempts for this booking.
      await db
        .collection("payments")
        .updateMany(
          { bookingId: booking._id, status: "pending" },
          { $set: { status: "failed", updatedAt: new Date() } },
        );

      const tranId = generateTranId();
      const now = new Date();
      const doc = {
        bookingId: booking._id,
        customerId: booking.customerId,
        managerId: booking.managerId,
        amount: booking.totalAmount,
        currency: "BDT",
        tranId,
        gatewayTranId: null,
        method: "stripe",
        status: "pending",
        paidAt: null,
        stripeSessionId: null,
        rawResponse: null,
        createdAt: now,
        updatedAt: now,
      };
      const { insertedId } = await db.collection("payments").insertOne(doc);

      const serverBase = getAuthBaseURL();
      let gateway;
      try {
        gateway = await initiateStripePayment({
          tranId,
          totalAmount: booking.totalAmount,
          successUrl: `${serverBase}/api/payments/success?session_id={CHECKOUT_SESSION_ID}`,
          cancelUrl: `${serverBase}/api/payments/cancel?session_id={CHECKOUT_SESSION_ID}`,
          customerEmail: req.user.email,
          productName: booking.packageName,
          bookingId: String(booking._id),
          paymentId: String(insertedId),
        });
      } catch (err) {
        await db
          .collection("payments")
          .updateOne({ _id: insertedId }, { $set: { status: "failed", rawResponse: { error: err.message }, updatedAt: new Date() } });
        return res.status(502).json({ message: `Could not start payment: ${err.message}` });
      }

      await db
        .collection("payments")
        .updateOne({ _id: insertedId }, { $set: { stripeSessionId: gateway.sessionId, updatedAt: new Date() } });
      await db
        .collection("bookings")
        .updateOne({ _id: booking._id }, { $set: { paymentStatus: "pending", updatedAt: new Date() } });
      const payment = await db.collection("payments").findOne({ _id: insertedId });
      return res.status(201).json({ gatewayUrl: gateway.gatewayUrl, payment: serializePayment(payment) });
    } catch (err) {
      return next(err);
    }
  });

  // Stripe redirects the browser here after Checkout. Never trust the
  // redirect alone: retrieve the session server-side and verify it.
  async function handleSuccess(req, res, next) {
    try {
      const { session_id, tran_id } = req.query;
      const payment = await findPaymentForCallback(db, { session_id, tran_id });
      if (!payment || !session_id) {
        return res.redirect(`${clientOrigin()}/payments/result?status=failed`);
      }
      let session;
      try {
        session = await retrieveStripeSession(session_id);
      } catch {
        return res.redirect(`${clientOrigin()}/payments/result?status=failed&bookingId=${payment.bookingId}`);
      }
      const result = await finalizeFromStripeSession(db, payment, session);
      const status = result.ok ? "paid" : "failed";
      return res.redirect(`${clientOrigin()}/payments/result?status=${status}&bookingId=${payment.bookingId}`);
    } catch (err) {
      return next(err);
    }
  }
  router.post("/payments/success", handleSuccess);
  router.get("/payments/success", handleSuccess);

  // Checkout cancelled/expired: fail this attempt so the booking is payable again.
  function handleAbort(kind) {
    return async (req, res, next) => {
      try {
        const payment = await findPaymentForCallback(db, req.query);
        await markFailed(db, payment, { session_id: req.query.session_id ?? null, result: kind });
        const bookingId = payment ? String(payment.bookingId) : "";
        return res.redirect(`${clientOrigin()}/payments/result?status=${kind}${bookingId ? `&bookingId=${bookingId}` : ""}`);
      } catch (err) {
        return next(err);
      }
    };
  }
  router.post("/payments/cancel", handleAbort("cancelled"));
  router.get("/payments/cancel", handleAbort("cancelled"));
  router.post("/payments/fail", handleAbort("failed"));
  router.get("/payments/fail", handleAbort("failed"));

  // Customer: own payment history.
  router.get("/payments/mine", ...customerOnly, async (req, res, next) => {
    try {
      const payments = await db
        .collection("payments")
        .find({ customerId: req.userId })
        .sort({ createdAt: -1 })
        .toArray();
      const enriched = await Promise.all(payments.map((p) => enrich(db, p)));
      return res.json({ payments: enriched });
    } catch (err) {
      return next(err);
    }
  });

  // Any participant (owning customer / its manager) or admin: one transaction.
  router.get("/payments/:id", verifyAuth(db), async (req, res, next) => {
    try {
      let payment = null;
      if (ObjectId.isValid(req.params.id)) {
        payment = await db.collection("payments").findOne({ _id: new ObjectId(req.params.id) });
      }
      if (!payment) payment = await db.collection("payments").findOne({ _id: req.params.id });
      if (!payment) return res.status(404).json({ message: "Payment not found" });
      const allowed =
        req.user.role === "admin" ||
        String(payment.customerId) === req.userId ||
        String(payment.managerId) === req.userId;
      if (!allowed) return res.status(403).json({ message: "You do not have access to this payment" });
      return res.json({ payment: await enrich(db, payment) });
    } catch (err) {
      return next(err);
    }
  });

  // Manager: own payments + revenue/awaiting totals.
  router.get("/manager/payments", ...managerOnly, async (req, res, next) => {
    try {
      const awaitingMatch = { managerId: req.userId, status: "completed", paymentStatus: { $ne: "paid" } };
      const [payments, awaiting, receivedRows, awaitingRows] = await Promise.all([
        db.collection("payments").find({ managerId: req.userId }).sort({ createdAt: -1 }).toArray(),
        db.collection("bookings").find(awaitingMatch).toArray(),
        db
          .collection("payments")
          .aggregate([
            { $match: { managerId: req.userId, status: "paid" } },
            { $group: { _id: null, total: { $sum: "$amount" } } },
          ])
          .toArray(),
        db
          .collection("bookings")
          .aggregate([{ $match: awaitingMatch }, { $group: { _id: null, total: { $sum: "$totalAmount" } } }])
          .toArray(),
      ]);
      const totalReceived = receivedRows[0]?.total ?? 0;
      const enriched = await Promise.all(payments.map((p) => enrich(db, p)));
      return res.json({
        payments: enriched,
        totalReceived,
        awaitingPayments: awaiting.map((b) => ({
          bookingId: String(b._id),
          packageName: b.packageName,
          eventDate: b.eventDate,
          totalAmount: b.totalAmount,
          paymentStatus: b.paymentStatus ?? "pending",
        })),
        totalAwaiting: awaitingRows[0]?.total ?? 0,
      });
    } catch (err) {
      return next(err);
    }
  });

  // Admin: all transactions + platform revenue.
  router.get("/admin/transactions", ...adminOnly, async (req, res, next) => {
    try {
      const filter = {};
      if (req.query.status) {
        if (!["pending", "paid", "failed", "refunded"].includes(req.query.status)) {
          return res.status(400).json({ message: "Invalid status filter" });
        }
        filter.status = req.query.status;
      }
      const [payments, revenueRows] = await Promise.all([
        db.collection("payments").find(filter).sort({ createdAt: -1 }).toArray(),
        db
          .collection("payments")
          .aggregate([
            { $match: { status: "paid" } },
            { $group: { _id: null, total: { $sum: "$amount" } } },
          ])
          .toArray(),
      ]);
      const totalRevenue = revenueRows[0]?.total ?? 0;
      const enriched = await Promise.all(payments.map((p) => enrich(db, p)));
      return res.json({ payments: enriched, totalRevenue, total: enriched.length });
    } catch (err) {
      return next(err);
    }
  });

  // Admin: completed bookings still awaiting customer payment (PRD Admin §G).
  router.get("/admin/awaiting-payments", ...adminOnly, async (req, res, next) => {
    try {
      const awaitingMatch = { status: "completed", paymentStatus: { $in: ["pending", "failed", "refunded"] } };
      const [bookings, totalRows] = await Promise.all([
        db.collection("bookings").find(awaitingMatch).sort({ eventDate: 1 }).toArray(),
        db
          .collection("bookings")
          .aggregate([{ $match: awaitingMatch }, { $group: { _id: null, total: { $sum: "$totalAmount" } } }])
          .toArray(),
      ]);
      const enriched = await Promise.all(
        bookings.map(async (b) => {
          const customer = await findUserById(db, b.customerId);
          const manager = await findUserById(db, b.managerId);
          return {
            id: String(b._id),
            packageName: b.packageName,
            eventType: b.eventType,
            eventDate: b.eventDate,
            totalAmount: b.totalAmount,
            paymentStatus: b.paymentStatus ?? "pending",
            customer: customer
              ? { id: customer.id ?? String(customer._id), name: customer.name, email: customer.email }
              : null,
            manager: manager
              ? { id: manager.id ?? String(manager._id), name: manager.name, businessName: manager.businessName ?? null }
              : null,
          };
        }),
      );
      const totalAwaiting = totalRows[0]?.total ?? 0;
      return res.json({ bookings: enriched, count: enriched.length, totalAwaiting });
    } catch (err) {
      return next(err);
    }
  });

  // Admin: refund a settled payment in full via Stripe, then mark payment + booking refunded.
  router.post("/admin/payments/:id/refund", ...adminOnly, async (req, res, next) => {
    try {
      if (!isGatewayConfigured()) {
        return res.status(503).json({ message: "Online payment is not configured on the server yet" });
      }
      const payment = ObjectId.isValid(req.params.id)
        ? await db.collection("payments").findOne({ _id: new ObjectId(req.params.id) })
        : await db.collection("payments").findOne({ _id: req.params.id });
      if (!payment) return res.status(404).json({ message: "Payment not found" });
      if (payment.status !== "paid") {
        return res.status(400).json({ message: `Only paid payments can be refunded (current status: ${payment.status})` });
      }
      if (!payment.gatewayTranId) {
        return res.status(400).json({ message: "No payment intent recorded for this payment; refund is unavailable" });
      }
      const refund = await refundStripePayment(payment.gatewayTranId);
      const now = new Date();
      await db.collection("payments").updateOne(
        { _id: payment._id },
        { $set: { status: "refunded", refundId: refund.id ?? null, refundedAt: now, updatedAt: now } },
      );
      await db
        .collection("bookings")
        .updateOne({ _id: payment.bookingId }, { $set: { paymentStatus: "refunded", updatedAt: now } });
      try {
        const booking = await findBookingById(db, payment.bookingId);
        await Promise.allSettled([
          createNotification(db, {
            userId: payment.customerId,
            type: "payment_refunded",
            title: "Payment refunded",
            body: `Your payment of ${payment.amount} BDT for ${booking?.packageName ?? "your booking"} has been refunded.`,
            bookingId: payment.bookingId,
          }),
          createNotification(db, {
            userId: payment.managerId,
            type: "payment_refunded",
            title: "Payment refunded by CaterPro",
            body: `${payment.amount} BDT for ${booking?.packageName ?? "your booking"} was refunded to the customer.`,
            bookingId: payment.bookingId,
          }),
        ]);
      } catch (notifyErr) {
        console.warn("Refund notification skipped:", notifyErr.message);
      }
      const updated = await db.collection("payments").findOne({ _id: payment._id });
      return res.json({ payment: await enrich(db, updated) });
    } catch (err) {
      return next(err);
    }
  });

  return router;
}

export { serializePayment, finalizeFromStripeSession };
