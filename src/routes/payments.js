import { Router } from "express";
import { randomBytes } from "node:crypto";
import { ObjectId } from "mongodb";
import { verifyAuth, requireRole, findUserById } from "../middleware/auth.js";
import { getAuthBaseURL } from "../auth/auth.js";
import { findBookingById } from "./bookings.js";
import {
  isGatewayConfigured,
  initiateSslcommerzPayment,
  validateSslcommerzPayment,
} from "../services/payment.js";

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
    ...extra,
    createdAt: payment.createdAt ?? null,
    updatedAt: payment.updatedAt ?? null,
  };
}

async function findPaymentByTranId(db, tranId) {
  if (!tranId) return null;
  return db.collection("payments").findOne({ tranId: String(tranId) });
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

function amountsEqual(a, b) {
  return Math.round(Number(a) * 100) === Math.round(Number(b) * 100);
}

// The ONLY path that can mark a payment/booking paid: a gateway validation
// response whose tran_id, amount and currency match our records server-side.
async function finalizeFromValidation(db, payment, validation) {
  if (payment.status === "paid") return { ok: true, alreadyPaid: true };

  const validStatuses = ["VALID", "VALIDATED"];
  const currency = validation.currency_type || validation.currency;
  const matches =
    validStatuses.includes(validation.status) &&
    validation.tran_id === payment.tranId &&
    amountsEqual(validation.amount, payment.amount) &&
    (!currency || currency === "BDT");

  if (!matches) {
    await db.collection("payments").updateOne(
      { _id: payment._id },
      { $set: { status: "failed", rawResponse: validation, updatedAt: new Date() } },
    );
    await db.collection("bookings").updateOne(
      { _id: payment.bookingId },
      { $set: { paymentStatus: "failed", updatedAt: new Date() } },
    );
    return { ok: false };
  }

  const now = new Date();
  await db.collection("payments").updateOne(
    { _id: payment._id },
    {
      $set: {
        status: "paid",
        gatewayTranId: validation.bank_tran_id ?? null,
        method: validation.card_type ?? "sslcommerz",
        paidAt: now,
        rawResponse: validation,
        updatedAt: now,
      },
    },
  );
  await db
    .collection("bookings")
    .updateOne({ _id: payment.bookingId }, { $set: { paymentStatus: "paid", updatedAt: now } });
  return { ok: true };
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

function callbackParams(req) {
  return { ...req.query, ...(req.body ?? {}) };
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
      if (booking.paymentStatus === "refunded") {
        return res.status(400).json({ message: "This booking payment was refunded" });
      }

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
        method: "sslcommerz",
        status: "pending",
        paidAt: null,
        sessionkey: null,
        rawResponse: null,
        createdAt: now,
        updatedAt: now,
      };
      const { insertedId } = await db.collection("payments").insertOne(doc);

      const serverBase = getAuthBaseURL();
      let gateway;
      try {
        gateway = await initiateSslcommerzPayment({
          tranId,
          totalAmount: booking.totalAmount,
          successUrl: `${serverBase}/api/payments/success`,
          failUrl: `${serverBase}/api/payments/fail`,
          cancelUrl: `${serverBase}/api/payments/cancel`,
          ipnUrl: `${serverBase}/api/payments/ipn`,
          customer: {
            name: req.user.name,
            email: req.user.email,
            phone: req.user.phone,
            address: req.user.address,
          },
          productName: booking.packageName,
          bookingId: String(booking._id),
        });
      } catch (err) {
        await db
          .collection("payments")
          .updateOne({ _id: insertedId }, { $set: { status: "failed", rawResponse: { error: err.message }, updatedAt: new Date() } });
        return res.status(502).json({ message: `Could not start payment: ${err.message}` });
      }

      await db
        .collection("payments")
        .updateOne({ _id: insertedId }, { $set: { sessionkey: gateway.sessionkey, updatedAt: new Date() } });
      await db
        .collection("bookings")
        .updateOne({ _id: booking._id }, { $set: { paymentStatus: "pending", updatedAt: new Date() } });
      const payment = await db.collection("payments").findOne({ _id: insertedId });
      return res.status(201).json({ gatewayUrl: gateway.gatewayUrl, payment: serializePayment(payment) });
    } catch (err) {
      return next(err);
    }
  });

  // Gateway browser callbacks (form POST). Verify server-side, then redirect to the client.
  async function handleSuccess(req, res, next) {
    try {
      const { val_id, tran_id } = callbackParams(req);
      const payment = await findPaymentByTranId(db, tran_id);
      if (!payment || !val_id) {
        return res.redirect(`${clientOrigin()}/payments/result?status=failed`);
      }
      let validation;
      try {
        validation = await validateSslcommerzPayment(val_id);
      } catch {
        return res.redirect(`${clientOrigin()}/payments/result?status=failed&bookingId=${payment.bookingId}`);
      }
      const result = await finalizeFromValidation(db, payment, validation);
      const status = result.ok ? "paid" : "failed";
      return res.redirect(`${clientOrigin()}/payments/result?status=${status}&bookingId=${payment.bookingId}`);
    } catch (err) {
      return next(err);
    }
  }
  router.post("/payments/success", handleSuccess);
  router.get("/payments/success", handleSuccess);

  // Server-to-server IPN. Idempotent; also finalizes when the browser callback is missed.
  async function handleIpn(req, res, next) {
    try {
      const { val_id, tran_id } = callbackParams(req);
      const payment = await findPaymentByTranId(db, tran_id);
      if (!payment || !val_id) {
        return res.status(400).json({ received: false, message: "Unknown transaction" });
      }
      const validation = await validateSslcommerzPayment(val_id);
      const result = await finalizeFromValidation(db, payment, validation);
      return res.json({ received: true, ok: result.ok });
    } catch (err) {
      return next(err);
    }
  }
  router.post("/payments/ipn", handleIpn);
  router.get("/payments/ipn", handleIpn);

  function handleAbort(kind) {
    return async (req, res, next) => {
      try {
        const { tran_id } = callbackParams(req);
        const payment = await findPaymentByTranId(db, tran_id);
        await markFailed(db, payment, callbackParams(req));
        const bookingId = payment ? String(payment.bookingId) : "";
        return res.redirect(`${clientOrigin()}/payments/result?status=${kind}${bookingId ? `&bookingId=${bookingId}` : ""}`);
      } catch (err) {
        return next(err);
      }
    };
  }
  router.post("/payments/fail", handleAbort("failed"));
  router.get("/payments/fail", handleAbort("failed"));
  router.post("/payments/cancel", handleAbort("cancelled"));
  router.get("/payments/cancel", handleAbort("cancelled"));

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
      const payments = await db
        .collection("payments")
        .find({ managerId: req.userId })
        .sort({ createdAt: -1 })
        .toArray();
      const awaiting = await db
        .collection("bookings")
        .find({ managerId: req.userId, status: "completed", paymentStatus: { $ne: "paid" } })
        .toArray();
      const totalReceived = payments
        .filter((p) => p.status === "paid")
        .reduce((sum, p) => sum + Number(p.amount || 0), 0);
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
        totalAwaiting: awaiting.reduce((sum, b) => sum + Number(b.totalAmount || 0), 0),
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
      const payments = await db.collection("payments").find(filter).sort({ createdAt: -1 }).toArray();
      const allPaid = await db.collection("payments").find({ status: "paid" }).toArray();
      const totalRevenue = allPaid.reduce((sum, p) => sum + Number(p.amount || 0), 0);
      const enriched = await Promise.all(payments.map((p) => enrich(db, p)));
      return res.json({ payments: enriched, totalRevenue, total: enriched.length });
    } catch (err) {
      return next(err);
    }
  });

  return router;
}

export { serializePayment, finalizeFromValidation };
