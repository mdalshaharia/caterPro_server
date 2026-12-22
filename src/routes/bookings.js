import { Router } from "express";
import { z } from "zod";
import { ObjectId } from "mongodb";
import { verifyAuth, requireRole, findUserById } from "../middleware/auth.js";
import { findPackageById } from "./packages.js";
import { createNotification, notifyAdmins } from "../services/notify.js";

export const BOOKING_STATUSES = [
  "pending",
  "confirmed",
  "preparation",
  "in_progress",
  "completed",
  "rejected",
  "cancelled",
];

const PAYMENT_STATUSES = ["pending", "paid", "failed", "refunded"];

// Allowed manager event progression (no skipping, no backwards steps).
const NEXT_STATUS = {
  confirmed: "preparation",
  preparation: "in_progress",
  in_progress: "completed",
};

const createBookingSchema = z
  .object({
    packageId: z.string().trim().min(1, "Package is required"),
    eventType: z.string().trim().min(1, "Event type is required").max(100),
    eventDate: z.string().trim().min(1, "Event date is required"),
    location: z.string().trim().min(1, "Location is required").max(300),
    guests: z.number().int().min(1, "Guest count must be at least 1").max(100_000),
    specialInstructions: z.string().trim().max(2000).nullable().optional(),
  })
  .strict();

const statusSchema = z.object({ status: z.enum(BOOKING_STATUSES) }).strict();

const reportSchema = z
  .object({ reason: z.string().trim().min(1, "Please describe the issue").max(500) })
  .strict();

function serializeBooking(booking, extra = {}) {
  return {
    id: String(booking._id),
    customerId: String(booking.customerId),
    managerId: String(booking.managerId),
    packageId: String(booking.packageId),
    packageName: booking.packageName,
    pricePerPerson: booking.pricePerPerson,
    totalAmount: booking.totalAmount,
    eventType: booking.eventType,
    eventDate: booking.eventDate,
    location: booking.location,
    guests: booking.guests,
    specialInstructions: booking.specialInstructions ?? null,
    status: booking.status,
    paymentStatus: booking.paymentStatus ?? "pending",
    reportedAt: booking.reportedAt ?? null,
    reportReason: booking.reportReason ?? null,
    reportedBy: booking.reportedBy ?? null,
    menuItems: booking.menuItems ?? [],
    ...extra,
    createdAt: booking.createdAt ?? null,
    updatedAt: booking.updatedAt ?? null,
  };
}

async function findBookingById(db, id) {
  if (!id) return null;
  if (ObjectId.isValid(id)) {
    const byObjectId = await db.collection("bookings").findOne({ _id: new ObjectId(id) });
    if (byObjectId) return byObjectId;
  }
  return db.collection("bookings").findOne({ _id: id });
}

function userSummary(user) {
  if (!user) return null;
  return {
    id: user.id ?? String(user._id),
    name: user.name,
    email: user.email,
    image: user.image ?? null,
    businessName: user.businessName ?? null,
  };
}

async function withCustomer(db, booking) {
  const customer = await findUserById(db, booking.customerId);
  return serializeBooking(booking, { customer: userSummary(customer) });
}

// Server-side minimum lead time (matches the client date-picker rule):
// event date must be at least 2 days from today (UTC date comparison).
function isValidFutureDate(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  if (!match) return false;
  const date = new Date(`${match[1]}-${match[2]}-${match[3]}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return false;
  const threshold = new Date();
  threshold.setUTCDate(threshold.getUTCDate() + 2);
  const thresholdUtc = `${threshold.getUTCFullYear()}-${String(threshold.getUTCMonth() + 1).padStart(2, "0")}-${String(threshold.getUTCDate()).padStart(2, "0")}`;
  return value.slice(0, 10) >= thresholdUtc;
}

export function createBookingRoutes(db) {
  const router = Router();
  const customerOnly = [verifyAuth(db), requireRole("customer")];
  const managerOnly = [verifyAuth(db), requireRole("manager")];
  const adminOnly = [verifyAuth(db), requireRole("admin")];
  const anyRole = [verifyAuth(db)];

  // Customer: create a booking. Total is ALWAYS computed here from the DB package.
  router.post("/bookings", ...customerOnly, async (req, res, next) => {
    try {
      const result = createBookingSchema.safeParse(req.body ?? {});
      if (!result.success) {
        return res.status(400).json({ message: "Invalid booking data", errors: result.error.issues });
      }
      const { packageId, eventType, eventDate, location, guests, specialInstructions } = result.data;

      if (!isValidFutureDate(eventDate)) {
        return res.status(400).json({ message: "Event date must be at least 2 days from today" });
      }

      const pkg = await findPackageById(db, packageId);
      if (!pkg || pkg.isActive === false) {
        return res.status(404).json({ message: "Package not found" });
      }
      if (guests < pkg.minGuests) {
        return res.status(400).json({ message: `Guest count must be at least the package minimum of ${pkg.minGuests}` });
      }

      const now = new Date();
      const doc = {
        customerId: req.userId,
        managerId: String(pkg.managerId),
        packageId: pkg._id,
        packageName: pkg.name,
        pricePerPerson: pkg.pricePerPerson,
        totalAmount: pkg.pricePerPerson * guests,
        menuItems: pkg.menuItems ?? [],
        eventType,
        eventDate: eventDate.slice(0, 10),
        location,
        guests,
        specialInstructions: specialInstructions ?? null,
        status: "pending",
        paymentStatus: "pending",
        createdAt: now,
        updatedAt: now,
      };
      const { insertedId } = await db.collection("bookings").insertOne(doc);
      const created = await db.collection("bookings").findOne({ _id: insertedId });
      // Notify the package's manager of the new request (best-effort).
      try {
        await createNotification(db, {
          userId: String(pkg.managerId),
          type: "booking_requested",
          title: "New booking request",
          body: `${guests} guests · ${pkg.name} on ${eventDate.slice(0, 10)} at ${location}.`,
          bookingId: insertedId,
        });
      } catch (notifyErr) {
        console.warn("Booking notification skipped:", notifyErr.message);
      }
      return res.status(201).json({ booking: serializeBooking(created) });
    } catch (err) {
      return next(err);
    }
  });

  // Customer: own bookings.
  router.get("/bookings/mine", ...customerOnly, async (req, res, next) => {
    try {
      const bookings = await db
        .collection("bookings")
        .find({ customerId: req.userId })
        .sort({ createdAt: -1 })
        .toArray();
      return res.json({ bookings: bookings.map((b) => serializeBooking(b)) });
    } catch (err) {
      return next(err);
    }
  });

  // Manager: own bookings (requests + events), optional ?status= filter.
  router.get("/manager/bookings", ...managerOnly, async (req, res, next) => {
    try {
      const filter = { managerId: req.userId };
      if (req.query.status) {
        if (!BOOKING_STATUSES.includes(req.query.status)) {
          return res.status(400).json({ message: `status must be one of: ${BOOKING_STATUSES.join(", ")}` });
        }
        filter.status = req.query.status;
      }
      const bookings = await db.collection("bookings").find(filter).sort({ eventDate: 1 }).toArray();
      const enriched = await Promise.all(bookings.map((b) => withCustomer(db, b)));
      return res.json({ bookings: enriched });
    } catch (err) {
      return next(err);
    }
  });

  // Admin: all bookings with search/filters (customer name search via user lookup).
  router.get("/admin/bookings", verifyAuth(db), requireRole("admin"), async (req, res, next) => {
    try {
      const { search = "", managerId = "", date = "", status = "", paymentStatus = "", reported = "" } = req.query;
      const filter = {};
      if (reported === "true") filter.reportedAt = { $exists: true, $ne: null };
      if (managerId) filter.managerId = String(managerId);
      if (date) filter.eventDate = String(date).slice(0, 10);
      if (status) {
        if (!BOOKING_STATUSES.includes(status)) return res.status(400).json({ message: "Invalid status filter" });
        filter.status = status;
      }
      if (paymentStatus) {
        if (!PAYMENT_STATUSES.includes(paymentStatus)) return res.status(400).json({ message: "Invalid paymentStatus filter" });
        filter.paymentStatus = paymentStatus;
      }
      let bookings;
      if (search) {
        const pattern = new RegExp(String(search).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
        const matches = await db.collection("user").find({ name: pattern }).toArray();
        const ids = matches.map((u) => u.id ?? String(u._id));
        filter.customerId = { $in: ids };
        bookings = await db.collection("bookings").find(filter).sort({ createdAt: -1 }).toArray();
      } else {
        bookings = await db.collection("bookings").find(filter).sort({ createdAt: -1 }).toArray();
      }
      const enriched = await Promise.all(bookings.map((b) => withCustomer(db, b)));
      return res.json({ bookings: enriched, total: enriched.length });
    } catch (err) {
      return next(err);
    }
  });

  // Shared: booking detail for the owning customer, its manager, or admin.
  router.get("/bookings/:id", ...anyRole, async (req, res, next) => {
    try {
      const booking = await findBookingById(db, req.params.id);
      if (!booking) return res.status(404).json({ message: "Booking not found" });
      const isCustomer = req.user.role === "customer" && String(booking.customerId) === req.userId;
      const isManager = req.user.role === "manager" && String(booking.managerId) === req.userId;
      if (!isCustomer && !isManager && req.user.role !== "admin") {
        return res.status(403).json({ message: "You do not have access to this booking" });
      }
      const [customer, manager] = await Promise.all([
        findUserById(db, booking.customerId),
        findUserById(db, booking.managerId),
      ]);
      return res.json({
        booking: serializeBooking(booking, { customer: userSummary(customer), manager: userSummary(manager) }),
      });
    } catch (err) {
      return next(err);
    }
  });

  // Customer: cancel while pending.
  router.patch("/bookings/:id/cancel", ...customerOnly, async (req, res, next) => {
    try {
      const booking = await findBookingById(db, req.params.id);
      if (!booking) return res.status(404).json({ message: "Booking not found" });
      if (String(booking.customerId) !== req.userId) {
        return res.status(403).json({ message: "You can only cancel your own bookings" });
      }
      if (booking.status !== "pending") {
        return res.status(400).json({ message: "Only pending booking requests can be cancelled" });
      }
      await db
        .collection("bookings")
        .updateOne({ _id: booking._id }, { $set: { status: "cancelled", updatedAt: new Date() } });
      // Notify the manager that the customer withdrew the request (best-effort).
      try {
        await createNotification(db, {
          userId: booking.managerId,
          type: "booking_cancelled",
          title: "Booking cancelled by customer",
          body: `The customer cancelled their ${booking.packageName} request for ${booking.eventDate}.`,
          bookingId: booking._id,
        });
      } catch (notifyErr) {
        console.warn("Booking notification skipped:", notifyErr.message);
      }
      const updated = await db.collection("bookings").findOne({ _id: booking._id });
      return res.json({ booking: serializeBooking(updated) });
    } catch (err) {
      return next(err);
    }
  });

  // Customer: report an issue with their own booking (PRD Admin §F moderation intake).
  router.post("/bookings/:id/report", ...customerOnly, async (req, res, next) => {
    try {
      const result = reportSchema.safeParse(req.body ?? {});
      if (!result.success) {
        return res.status(400).json({ message: "Invalid report data", errors: result.error.issues });
      }
      const booking = await findBookingById(db, req.params.id);
      if (!booking) return res.status(404).json({ message: "Booking not found" });
      if (String(booking.customerId) !== req.userId) {
        return res.status(403).json({ message: "You can only report your own bookings" });
      }
      if (booking.status === "cancelled" || booking.status === "rejected") {
        return res.status(400).json({ message: "This booking can no longer be reported" });
      }
      if (booking.reportedAt) {
        return res.status(400).json({ message: "This booking has already been reported" });
      }
      await db.collection("bookings").updateOne(
        { _id: booking._id },
        {
          $set: {
            reportedAt: new Date(),
            reportedBy: String(req.userId),
            reportReason: result.data.reason,
            updatedAt: new Date(),
          },
        },
      );
      // Alert all admins so the report enters their moderation queue (best-effort).
      try {
        await notifyAdmins(db, {
          type: "booking_reported",
          title: "Booking reported by customer",
          body: `${booking.packageName} on ${booking.eventDate}: "${result.data.reason.slice(0, 140)}"`,
          bookingId: booking._id,
        });
      } catch (notifyErr) {
        console.warn("Booking notification skipped:", notifyErr.message);
      }
      const updated = await db.collection("bookings").findOne({ _id: booking._id });
      return res.json({ booking: serializeBooking(updated) });
    } catch (err) {
      return next(err);
    }
  });

  async function managerTransition(req, res, next, apply) {
    try {
      const booking = await findBookingById(db, req.params.id);
      if (!booking) return res.status(404).json({ message: "Booking not found" });
      if (String(booking.managerId) !== req.userId) {
        return res.status(403).json({ message: "You can only manage bookings for your own packages" });
      }
      const outcome = apply(booking);
      if (outcome.error) return res.status(outcome.error.status).json({ message: outcome.error.message });
      await db
        .collection("bookings")
        .updateOne(
          { _id: booking._id },
          { $set: { status: outcome.nextStatus, updatedAt: new Date() } },
        );
      // Notify the customer on accept/reject (best-effort; never blocks the transition).
      try {
        if (outcome.nextStatus === "confirmed") {
          await createNotification(db, {
            userId: booking.customerId,
            type: "booking_confirmed",
            title: "Your booking is confirmed",
            body: `${booking.packageName} on ${booking.eventDate} has been confirmed by the catering team.`,
            bookingId: booking._id,
          });
        } else if (outcome.nextStatus === "rejected") {
          await createNotification(db, {
            userId: booking.customerId,
            type: "booking_rejected",
            title: "Booking request rejected",
            body: `The catering team could not accept your ${booking.packageName} request for ${booking.eventDate}.`,
            bookingId: booking._id,
          });
        }
      } catch (notifyErr) {
        console.warn("Booking notification skipped:", notifyErr.message);
      }
      const updated = await db.collection("bookings").findOne({ _id: booking._id });
      return res.json({ booking: serializeBooking(updated) });
    } catch (err) {
      return next(err);
    }
  }

  router.patch("/bookings/:id/accept", ...managerOnly, (req, res, next) => {
    const apply = (booking) =>
      booking.status === "pending"
        ? { nextStatus: "confirmed" }
        : { error: { status: 400, message: "Only pending requests can be accepted" } };
    return managerTransition(req, res, next, apply);
  });

  router.patch("/bookings/:id/reject", ...managerOnly, (req, res, next) => {
    const apply = (booking) =>
      booking.status === "pending"
        ? { nextStatus: "rejected" }
        : { error: { status: 400, message: "Only pending requests can be rejected" } };
    return managerTransition(req, res, next, apply);
  });

  // Manager: event progression confirmed -> preparation -> in_progress -> completed.
  router.patch("/bookings/:id/status", ...managerOnly, async (req, res, next) => {
    try {
      const result = statusSchema.safeParse(req.body ?? {});
      if (!result.success) {
        return res.status(400).json({ message: "status is required and must be a valid booking status" });
      }
      const apply = (booking) => {
        if (NEXT_STATUS[booking.status] !== result.data.status) {
          return {
            error: {
              status: 400,
              message: `Cannot move a ${booking.status} booking to ${result.data.status}. Next step is ${NEXT_STATUS[booking.status] ?? "none"}.`,
            },
          };
        }
        return { nextStatus: result.data.status };
      };
      return managerTransition(req, res, next, apply);
    } catch (err) {
      return next(err);
    }
  });

  // Admin: dismiss a customer report (resolves it without cancelling the booking).
  router.patch("/admin/bookings/:id/report/dismiss", ...adminOnly, async (req, res, next) => {
    try {
      const booking = await findBookingById(db, req.params.id);
      if (!booking) return res.status(404).json({ message: "Booking not found" });
      if (!booking.reportedAt) {
        return res.status(400).json({ message: "This booking has not been reported" });
      }
      await db.collection("bookings").updateOne(
        { _id: booking._id },
        { $set: { reportedAt: null, reportedBy: null, reportReason: null, updatedAt: new Date() } },
      );
      const updated = await db.collection("bookings").findOne({ _id: booking._id });
      return res.json({ booking: serializeBooking(updated) });
    } catch (err) {
      return next(err);
    }
  });

  // Admin: cancel any not-yet-completed booking (fraud/moderation handling, PRD Admin §F).
  // Completed or already-terminal bookings cannot be cancelled this way.
  router.patch("/admin/bookings/:id/cancel", ...adminOnly, async (req, res, next) => {
    try {
      const booking = await findBookingById(db, req.params.id);
      if (!booking) return res.status(404).json({ message: "Booking not found" });
      if (booking.status === "completed" || booking.paymentStatus === "paid") {
        return res.status(400).json({ message: "Completed or paid bookings cannot be cancelled by an admin" });
      }
      if (booking.status === "cancelled" || booking.status === "rejected") {
        return res.status(400).json({ message: `This booking is already ${booking.status}` });
      }
      await db
        .collection("bookings")
        .updateOne({ _id: booking._id }, { $set: { status: "cancelled", updatedAt: new Date() } });
      try {
        await createNotification(db, {
          userId: booking.customerId,
          type: "booking_cancelled",
          title: "Booking cancelled by CaterPro",
          body: `Your ${booking.packageName} booking for ${booking.eventDate} was cancelled by the CaterPro team.`,
          bookingId: booking._id,
        });
      } catch (notifyErr) {
        console.warn("Booking notification skipped:", notifyErr.message);
      }
      try {
        await createNotification(db, {
          userId: booking.managerId,
          type: "booking_cancelled",
          title: "Booking cancelled by CaterPro",
          body: `CaterPro cancelled the ${booking.packageName} booking for ${booking.eventDate}.`,
          bookingId: booking._id,
        });
      } catch (notifyErr) {
        console.warn("Booking notification skipped:", notifyErr.message);
      }
      const updated = await db.collection("bookings").findOne({ _id: booking._id });
      return res.json({ booking: serializeBooking(updated) });
    } catch (err) {
      return next(err);
    }
  });

  return router;
}

export { serializeBooking, findBookingById };
