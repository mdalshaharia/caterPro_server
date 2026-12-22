import { Router } from "express";
import { z } from "zod";
import { ObjectId } from "mongodb";
import { verifyAuth, requireRole } from "../middleware/auth.js";

async function findCategoryById(db, id) {
  if (!id) return null;
  if (ObjectId.isValid(id)) {
    const byObjectId = await db.collection("categories").findOne({ _id: new ObjectId(id) });
    if (byObjectId) return byObjectId;
  }
  return db.collection("categories").findOne({ _id: id });
}

const categorySchema = z
  .object({
    name: z.string().trim().min(1, "Name is required").max(80),
    description: z.string().trim().max(500).nullable().optional(),
    image: z.string().trim().max(2048).nullable().optional(),
  })
  .strict();

function serializeCategory(cat) {
  return {
    id: String(cat._id),
    name: cat.name,
    description: cat.description ?? null,
    image: cat.image ?? null,
    isActive: cat.isActive ?? true,
    createdAt: cat.createdAt ?? null,
    updatedAt: cat.updatedAt ?? null,
  };
}

export function createCategoryRoutes(db) {
  const router = Router();
  const adminOnly = [verifyAuth(db), requireRole("admin")];

  // Public: active categories only.
  router.get("/categories", async (_req, res, next) => {
    try {
      const categories = await db
        .collection("categories")
        .find({ isActive: { $ne: false } })
        .sort({ name: 1 })
        .toArray();
      res.json({ categories: categories.map(serializeCategory) });
    } catch (err) {
      next(err);
    }
  });

  // Admin: all categories including inactive (for management UI).
  router.get("/admin/categories", ...adminOnly, async (_req, res, next) => {
    try {
      const categories = await db
        .collection("categories")
        .find({})
        .sort({ name: 1 })
        .toArray();
      res.json({ categories: categories.map(serializeCategory) });
    } catch (err) {
      next(err);
    }
  });

  router.post("/categories", ...adminOnly, async (req, res, next) => {
    try {
      const result = categorySchema.safeParse(req.body ?? {});
      if (!result.success) {
        return res.status(400).json({ message: "Invalid category data", errors: result.error.issues });
      }
      const duplicate = await db
        .collection("categories")
        .findOne({ name: new RegExp(`^${result.data.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i") });
      if (duplicate) {
        return res.status(409).json({ message: "A category with this name already exists" });
      }
      const now = new Date();
      const doc = { ...result.data, description: result.data.description ?? null, image: result.data.image ?? null, isActive: true, createdAt: now, updatedAt: now };
      const { insertedId } = await db.collection("categories").insertOne(doc);
      const created = await db.collection("categories").findOne({ _id: insertedId });
      return res.status(201).json({ category: serializeCategory(created) });
    } catch (err) {
      return next(err);
    }
  });

  router.put("/categories/:id", ...adminOnly, async (req, res, next) => {
    try {
      // Update also accepts isActive so deactivated categories can be re-activated.
      const updateSchema = categorySchema.partial().extend({ isActive: z.boolean().optional() }).strict();
      const result = updateSchema.safeParse(req.body ?? {});
      if (!result.success || Object.keys(result.data).length === 0) {
        return res.status(400).json({ message: "Invalid category data", errors: result.error?.issues });
      }
      const target = await findCategoryById(db, req.params.id);
      if (!target) return res.status(404).json({ message: "Category not found" });
      if (result.data.name && result.data.name.toLowerCase() !== target.name.toLowerCase()) {
        const duplicate = await db
          .collection("categories")
          .findOne({ name: new RegExp(`^${result.data.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i"), _id: { $ne: target._id } });
        if (duplicate) return res.status(409).json({ message: "A category with this name already exists" });
      }
      await db
        .collection("categories")
        .updateOne({ _id: target._id }, { $set: { ...result.data, updatedAt: new Date() } });
      const updated = await db.collection("categories").findOne({ _id: target._id });
      return res.json({ category: serializeCategory(updated) });
    } catch (err) {
      return next(err);
    }
  });

  // Delete deactivates (packages may reference the category); never hard-deletes.
  router.delete("/categories/:id", ...adminOnly, async (req, res, next) => {
    try {
      const target = await findCategoryById(db, req.params.id);
      if (!target) return res.status(404).json({ message: "Category not found" });
      await db
        .collection("categories")
        .updateOne({ _id: target._id }, { $set: { isActive: false, updatedAt: new Date() } });
      return res.json({ category: serializeCategory({ ...target, isActive: false }) });
    } catch (err) {
      return next(err);
    }
  });

  return router;
}

export { serializeCategory };
