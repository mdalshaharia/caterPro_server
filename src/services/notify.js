// In-app notifications (PRD §Additional 4): booking accepted/rejected and
// payment success/failure outcomes are recorded for the customer dashboard bell.
// Best-effort by design — callers wrap in try/catch so a notification failure
// never breaks the booking/payment flow that triggered it.
export async function createNotification(db, { userId, type, title, body = null, bookingId = null }) {
  if (!db || !userId) return null;
  const doc = {
    userId: String(userId),
    type,
    title,
    body,
    bookingId: bookingId ? String(bookingId) : null,
    read: false,
    createdAt: new Date(),
  };
  const { insertedId } = await db.collection("notifications").insertOne(doc);
  return { id: String(insertedId), ...doc };
}

export function serializeNotification(notification) {
  return {
    id: String(notification._id),
    userId: String(notification.userId),
    type: notification.type,
    title: notification.title,
    body: notification.body ?? null,
    bookingId: notification.bookingId ?? null,
    read: Boolean(notification.read),
    createdAt: notification.createdAt ?? null,
  };
}
