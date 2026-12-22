import { Router } from "express";
import { z } from "zod";
import { verifyAuth, requireRole, findUserById } from "../middleware/auth.js";

const ROLES = ["customer", "manager", "admin"];

function serializeUser(user) {
  if (!user) return null;
  return {
    id: user.id ?? String(user._id),
    name: user.name,
    email: user.email,
    emailVerified: user.emailVerified,
    image: user.image ?? null,
    role: user.role ?? "customer",
    isActive: user.isActive ?? true,
    phone: user.phone ?? null,
    address: user.address ?? null,
    businessName: user.businessName ?? null,
    businessDescription: user.businessDescription ?? null,
    businessImage: user.businessImage ?? null,
    createdAt: user.createdAt ?? null,
    updatedAt: user.updatedAt ?? null,
  };
}

// Only these fields may be changed by the account owner.
// role / isActive are server-owned and deliberately not accepted here.
const profileSchema = z
  .object({
    name: z.string().trim().min(1).max(100).optional(),
    image: z.string().trim().max(2048).nullable().optional(),
    phone: z.string().trim().max(30).nullable().optional(),
    address: z.string().trim().max(300).nullable().optional(),
    businessName: z.string().trim().max(150).nullable().optional(),
    businessDescription: z.string().trim().max(1000).nullable().optional(),
    businessImage: z.string().trim().max(2048).nullable().optional(),
  })
  .strict();

const roleSchema = z.object({ role: z.enum(ROLES) }).strict();
const statusSchema = z.object({ isActive: z.boolean() }).strict();

export function createUserRoutes(db) {
  const router = Router();
  const authGuard = verifyAuth(db);

  router.get("/users/me", authGuard, (req, res) => {
    res.json({ user: serializeUser(req.user) });
  });

  router.patch("/users/me", authGuard, async (req, res, next) => {
    try {
      const result = profileSchema.safeParse(req.body ?? {});
      if (!result.success) {
        return res.status(400).json({ message: "Invalid profile data", errors: result.error.issues });
      }
      if (Object.keys(result.data).length === 0) {
        return res.status(400).json({ message: "No updatable fields provided" });
      }
      await db
        .collection("user")
        .updateOne({ _id: req.user._id }, { $set: { ...result.data, updatedAt: new Date() } });
      const updated = await db.collection("user").findOne({ _id: req.user._id });
      return res.json({ user: serializeUser(updated) });
    } catch (err) {
      return next(err);
    }
  });

  router.get("/admin/users", authGuard, requireRole("admin"), async (req, res, next) => {
    try {
      const { role, search = "" } = req.query;
      const filter = {};
      if (role) {
        if (!ROLES.includes(role)) {
          return res.status(400).json({ message: `role must be one of: ${ROLES.join(", ")}` });
        }
        filter.role = role;
      }
      if (search) {
        const pattern = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
        filter.$or = [{ name: pattern }, { email: pattern }];
      }
      const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
      const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 20));
      const total = await db.collection("user").countDocuments(filter);
      const users = await db
        .collection("user")
        .find(filter)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .toArray();
      return res.json({ users: users.map(serializeUser), total, page, limit });
    } catch (err) {
      return next(err);
    }
  });

  router.patch("/admin/users/:id/role", authGuard, requireRole("admin"), async (req, res, next) => {
    try {
      const result = roleSchema.safeParse(req.body ?? {});
      if (!result.success) {
        return res.status(400).json({ message: "role must be one of: customer, manager, admin" });
      }
      if (req.params.id === req.userId) {
        return res.status(400).json({ message: "You cannot change your own role" });
      }
      const target = await findUserById(db, req.params.id);
      if (!target) return res.status(404).json({ message: "User not found" });
      await db
        .collection("user")
        .updateOne(
          { _id: target._id },
          { $set: { role: result.data.role, updatedAt: new Date() } },
        );
      const updated = await db.collection("user").findOne({ _id: target._id });
      return res.json({ user: serializeUser(updated) });
    } catch (err) {
      return next(err);
    }
  });

  router.patch("/admin/users/:id/status", authGuard, requireRole("admin"), async (req, res, next) => {
    try {
      const result = statusSchema.safeParse(req.body ?? {});
      if (!result.success) {
        return res.status(400).json({ message: "isActive must be a boolean" });
      }
      if (req.params.id === req.userId) {
        return res.status(400).json({ message: "You cannot deactivate your own account" });
      }
      const target = await findUserById(db, req.params.id);
      if (!target) return res.status(404).json({ message: "User not found" });
      await db
        .collection("user")
        .updateOne(
          { _id: target._id },
          { $set: { isActive: result.data.isActive, updatedAt: new Date() } },
        );
      if (result.data.isActive === false) {
        // Revoke live sessions so deactivation takes effect immediately.
        const targetId = target.id ?? String(target._id);
        await db
          .collection("session")
          .deleteMany({ $or: [{ userId: targetId }, { userId: target._id }, { userId: String(target._id) }] });
      }
      const updated = await db.collection("user").findOne({ _id: target._id });
      return res.json({ user: serializeUser(updated) });
    } catch (err) {
      return next(err);
    }
  });

  return router;
}

export { serializeUser };
