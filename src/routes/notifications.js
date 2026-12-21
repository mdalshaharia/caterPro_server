import { Router } from "express";
import { ObjectId } from "mongodb";
import { verifyAuth } from "../middleware/auth.js";
import { serializeNotification } from "../services/notify.js";

// In-app notifications for the logged-in user (dashboard bell).
// Records are created server-side by booking/payment flows (services/notify.js).
export function createNotificationRoutes(db) {
  const router = Router();
  const authOnly = [verifyAuth(db)];

  // Latest notifications + unread count for the caller.
  router.get("/notifications/mine", ...authOnly, async (req, res, next) => {
    try {
      const limit = Math.min(50, Math.max(1, Number.parseInt(req.query.limit, 10) || 20));
      const notifications = await db
        .collection("notifications")
        .find({ userId: String(req.userId) })
        .sort({ createdAt: -1 })
        .limit(limit)
        .toArray();
      const unreadCount = await db
        .collection("notifications")
        .countDocuments({ userId: String(req.userId), read: false });
      return res.json({ notifications: notifications.map(serializeNotification), unreadCount });
    } catch (err) {
      return next(err);
    }
  });

  // Mark one notification read (owner only; other users' ids look like 404).
  router.patch("/notifications/:id/read", ...authOnly, async (req, res, next) => {
    try {
      const id = req.params.id;
      const filter = ObjectId.isValid(id)
        ? { _id: new ObjectId(id), userId: String(req.userId) }
        : { _id: id, userId: String(req.userId) };
      const result = await db
        .collection("notifications")
        .updateOne(filter, { $set: { read: true } });
      if (result.matchedCount === 0) {
        return res.status(404).json({ message: "Notification not found" });
      }
      const updated = await db.collection("notifications").findOne(filter);
      return res.json({ notification: serializeNotification(updated) });
    } catch (err) {
      return next(err);
    }
  });

  // Mark all of the caller's notifications read.
  router.patch("/notifications/read-all", ...authOnly, async (req, res, next) => {
    try {
      const result = await db
        .collection("notifications")
        .updateMany({ userId: String(req.userId), read: false }, { $set: { read: true } });
      return res.json({ updated: result.modifiedCount });
    } catch (err) {
      return next(err);
    }
  });

  return router;
}
