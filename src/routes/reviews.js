import { Router } from "express";
import { z } from "zod";
import { verifyAuth, requireRole, findUserById } from "../middleware/auth.js";
import { findBookingById } from "./bookings.js";

const createReviewSchema = z
  .object({
    bookingId: z.string().trim().min(1, "Booking is required"),
    rating: z.number().int().min(1).max(5),
    comment: z.string().trim().max(1000).nullable().optional(),
  })
  .strict();

function serializeReview(review, extra = {}) {
  return {
    id: String(review._id),
    bookingId: String(review.bookingId),
    packageId: String(review.packageId),
    managerId: String(review.managerId),
    customerId: String(review.customerId),
    rating: review.rating,
    comment: review.comment ?? null,
    isVisible: review.isVisible ?? true,
    ...extra,
    createdAt: review.createdAt ?? null,
  };
}

export function createReviewRoutes(db) {
  const router = Router();

  async function enrich(review) {
    const [customer, booking] = await Promise.all([
      findUserById(db, review.customerId),
      findBookingById(db, review.bookingId),
    ]);
    return serializeReview(review, {
      customerName: customer?.name ?? "Customer",
      packageName: booking?.packageName ?? null,
    });
  }

  // Public: visible testimonials for the Home page.
  router.get("/reviews/testimonials", async (req, res, next) => {
    try {
      const limit = Math.min(12, Math.max(1, Number.parseInt(req.query.limit, 10) || 6));
      const reviews = await db
        .collection("reviews")
        .find({ isVisible: { $ne: false } })
        .sort({ createdAt: -1 })
        .limit(limit)
        .toArray();
      const enriched = await Promise.all(reviews.map(enrich));
      return res.json({ reviews: enriched });
    } catch (err) {
      return next(err);
    }
  });

  // Customer: the review on one of their bookings (to render form vs. existing review).
  router.get("/reviews/booking/:bookingId", verifyAuth(db), requireRole("customer"), async (req, res, next) => {
    try {
      const booking = await findBookingById(db, req.params.bookingId);
      if (!booking) return res.status(404).json({ message: "Booking not found" });
      if (String(booking.customerId) !== req.userId) {
        return res.status(403).json({ message: "You can only view reviews on your own bookings" });
      }
      const review = await db.collection("reviews").findOne({ bookingId: booking._id });
      return res.json({ review: review ? serializeReview(review) : null });
    } catch (err) {
      return next(err);
    }
  });

  // Customer: review a completed booking (one review per booking).
  router.post("/reviews", verifyAuth(db), requireRole("customer"), async (req, res, next) => {
    try {
      const result = createReviewSchema.safeParse(req.body ?? {});
      if (!result.success) {
        return res.status(400).json({ message: "Invalid review data", errors: result.error.issues });
      }
      const booking = await findBookingById(db, result.data.bookingId);
      if (!booking) return res.status(404).json({ message: "Booking not found" });
      if (String(booking.customerId) !== req.userId) {
        return res.status(403).json({ message: "You can only review your own bookings" });
      }
      if (booking.status !== "completed") {
        return res.status(400).json({ message: "You can review an event after it is completed" });
      }
      const existing = await db.collection("reviews").findOne({ bookingId: booking._id });
      if (existing) {
        return res.status(409).json({ message: "You have already reviewed this booking" });
      }
      const now = new Date();
      const doc = {
        bookingId: booking._id,
        packageId: booking.packageId,
        managerId: booking.managerId,
        customerId: booking.customerId,
        rating: result.data.rating,
        comment: result.data.comment ?? null,
        isVisible: true,
        createdAt: now,
        updatedAt: now,
      };
      const { insertedId } = await db.collection("reviews").insertOne(doc);
      const created = await db.collection("reviews").findOne({ _id: insertedId });
      return res.status(201).json({ review: await enrich(created) });
    } catch (err) {
      return next(err);
    }
  });

  return router;
}

export { serializeReview };
