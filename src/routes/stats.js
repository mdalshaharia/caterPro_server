import { Router } from "express";
import { verifyAuth, requireRole, findUserById } from "../middleware/auth.js";
import { serializeBooking } from "./bookings.js";

const ACTIVE_EVENT_STATUSES = ["confirmed", "preparation", "in_progress"];

async function monthlyRevenue(db, match = {}) {
  const rows = await db
    .collection("payments")
    .aggregate([
      { $match: { status: "paid", ...match } },
      {
        $group: {
          _id: { $dateToString: { format: "%Y-%m", date: "$paidAt" } },
          revenue: { $sum: "$amount" },
          transactions: { $sum: 1 },
        },
      },
      { $sort: { _id: 1 } },
    ])
    .toArray();
  const byMonth = new Map(rows.map((row) => [row._id, { month: row._id, revenue: row.revenue, transactions: row.transactions }]));
  // Zero-fill a trailing 6-month window (UTC, matching $dateToString) so the
  // chart always has context bars instead of one full-width bar / gaps.
  const now = new Date();
  const months = [];
  for (let i = 5; i >= 0; i -= 1) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
    const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
    months.push(byMonth.get(key) ?? { month: key, revenue: 0, transactions: 0 });
  }
  return months;
}

async function statusDistribution(db, match = {}) {
  const rows = await db
    .collection("bookings")
    .aggregate([
      { $match: match },
      { $group: { _id: "$status", count: { $sum: 1 } } },
      { $sort: { count: -1 } },
    ])
    .toArray();
  return rows.map((row) => ({ status: row._id, count: row.count }));
}

async function popularPackages(db, match = {}, limit = 5) {
  const rows = await db
    .collection("bookings")
    .aggregate([
      // Popularity counts real demand only: cancelled/rejected requests excluded.
      { $match: { ...match, status: { $nin: ["cancelled", "rejected"] } } },
      { $group: { _id: "$packageId", bookings: { $sum: 1 } } },
      { $lookup: { from: "packages", localField: "_id", foreignField: "_id", as: "package" } },
      { $unwind: { path: "$package", preserveNullAndEmptyArrays: true } },
      {
        $project: {
          _id: 0,
          packageId: { $toString: "$_id" },
          packageName: "$package.name",
          bookings: 1,
        },
      },
      { $sort: { bookings: -1 } },
      { $limit: limit },
    ])
    .toArray();
  return rows;
}

// Total bookings per catering manager (Admin view). Counts come from a
// $group pipeline; user docs are then loaded via findUserById because
// BetterAuth may store user ids as strings or ObjectIds (same variance
// findUserById already handles elsewhere).
async function bookingsByManager(db) {
  const rows = await db
    .collection("bookings")
    .aggregate([
      { $group: { _id: "$managerId", bookings: { $sum: 1 } } },
      { $sort: { bookings: -1 } },
    ])
    .toArray();
  return Promise.all(
    rows.map(async (row) => {
      const manager = await findUserById(db, row._id);
      return {
        managerId: row._id == null ? null : String(row._id),
        managerName: manager?.name ?? null,
        businessName: manager?.businessName ?? null,
        bookings: row.bookings,
      };
    })
  );
}

export function createStatsRoutes(db) {
  const router = Router();

  router.get("/stats/customer", verifyAuth(db), requireRole("customer"), async (req, res, next) => {
    try {
      const match = { customerId: req.userId };
      const [totalBookings, pendingRequests, confirmedBookings, completedEvents, paidRows, recentBookings] =
        await Promise.all([
          db.collection("bookings").countDocuments(match),
          db.collection("bookings").countDocuments({ ...match, status: "pending" }),
          db.collection("bookings").countDocuments({ ...match, status: { $in: ACTIVE_EVENT_STATUSES } }),
          db.collection("bookings").countDocuments({ ...match, status: "completed" }),
          db
            .collection("payments")
            .aggregate([{ $match: { customerId: req.userId, status: "paid" } }, { $group: { _id: null, total: { $sum: "$amount" } } }])
            .toArray(),
          db.collection("bookings").find(match).sort({ createdAt: -1 }).limit(5).toArray(),
        ]);
      return res.json({
        totalBookings,
        pendingRequests,
        confirmedBookings,
        completedEvents,
        totalAmountPaid: paidRows[0]?.total ?? 0,
        recentBookings: recentBookings.map((b) => serializeBooking(b)),
      });
    } catch (err) {
      return next(err);
    }
  });

  router.get("/stats/manager", verifyAuth(db), requireRole("manager"), async (req, res, next) => {
    try {
      const bookingMatch = { managerId: req.userId };
      const paymentMatch = { managerId: req.userId };
      const [totalPackages, totalBookingRequests, confirmedBookings, completedEvents, awaitingPayment, paidRows, paidCount] =
        await Promise.all([
          db.collection("packages").countDocuments({ managerId: req.userId }),
          db.collection("bookings").countDocuments(bookingMatch),
          db.collection("bookings").countDocuments({ ...bookingMatch, status: { $in: ACTIVE_EVENT_STATUSES } }),
          db.collection("bookings").countDocuments({ ...bookingMatch, status: "completed" }),
          db.collection("bookings").countDocuments({ ...bookingMatch, status: "completed", paymentStatus: { $ne: "paid" } }),
          db
            .collection("payments")
            .aggregate([{ $match: { ...paymentMatch, status: "paid" } }, { $group: { _id: null, total: { $sum: "$amount" } } }])
            .toArray(),
          db.collection("payments").countDocuments({ ...paymentMatch, status: "paid" }),
        ]);
      const [monthly, distribution, popular] = await Promise.all([
        monthlyRevenue(db, paymentMatch),
        statusDistribution(db, bookingMatch),
        popularPackages(db, bookingMatch),
      ]);
      return res.json({
        totalPackages,
        totalBookingRequests,
        confirmedBookings,
        completedEvents,
        totalRevenue: paidRows[0]?.total ?? 0,
        successfulTransactions: paidCount,
        awaitingPayment,
        monthlyRevenue: monthly,
        statusDistribution: distribution,
        popularPackages: popular,
      });
    } catch (err) {
      return next(err);
    }
  });

  router.get("/stats/admin", verifyAuth(db), requireRole("admin"), async (req, res, next) => {
    try {
      const [totalCustomers, totalManagers, totalPackages, totalBookings, totalCompletedEvents, paidRows] =
        await Promise.all([
          db.collection("user").countDocuments({ role: "customer" }),
          db.collection("user").countDocuments({ role: "manager" }),
          db.collection("packages").countDocuments({}),
          db.collection("bookings").countDocuments({}),
          db.collection("bookings").countDocuments({ status: "completed" }),
          db
            .collection("payments")
            .aggregate([{ $match: { status: "paid" } }, { $group: { _id: null, total: { $sum: "$amount" } } }])
            .toArray(),
        ]);
      const [monthly, distribution, popular, byManager] = await Promise.all([
        monthlyRevenue(db),
        statusDistribution(db),
        popularPackages(db),
        bookingsByManager(db),
      ]);
      return res.json({
        totalCustomers,
        totalManagers,
        totalPackages,
        totalBookings,
        totalCompletedEvents,
        totalRevenueReceived: paidRows[0]?.total ?? 0,
        monthlyRevenue: monthly,
        statusDistribution: distribution,
        popularPackages: popular,
        bookingsByManager: byManager,
      });
    } catch (err) {
      return next(err);
    }
  });

  return router;
}
