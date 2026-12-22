import { Router } from "express";
import { z } from "zod";
import { ObjectId } from "mongodb";
import { verifyAuth, requireRole, findUserById } from "../middleware/auth.js";

export const FOOD_CATEGORIES = ["Appetizer", "Main Course", "Dessert", "Beverage", "Other"];

const menuItemSchema = z
  .object({
    name: z.string().trim().min(1, "Menu item name is required").max(120),
    description: z.string().trim().max(500).nullable().optional(),
    foodCategory: z.enum(FOOD_CATEGORIES),
    image: z.string().trim().max(2048).nullable().optional(),
  })
  .strict();

const packageSchema = z
  .object({
    name: z.string().trim().min(1, "Package name is required").max(150),
    description: z.string().trim().min(1, "Description is required").max(2000),
    categoryId: z.string().trim().min(1, "Category is required"),
    image: z.string().trim().min(1, "Package image URL is required").max(2048),
    pricePerPerson: z.number().positive("Price must be positive").max(10_000_000),
    minGuests: z.number().int().min(1).max(100_000),
    additionalInfo: z.string().trim().max(2000).nullable().optional(),
    isFeatured: z.boolean().optional(),
    menuItems: z.array(menuItemSchema).min(1, "At least one menu item is required").max(50),
  })
  .strict();

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function serializePackage(pkg) {
  return {
    id: String(pkg._id),
    name: pkg.name,
    description: pkg.description,
    categoryId: String(pkg.categoryId),
    image: pkg.image,
    pricePerPerson: pkg.pricePerPerson,
    minGuests: pkg.minGuests,
    additionalInfo: pkg.additionalInfo ?? null,
    isFeatured: pkg.isFeatured ?? false,
    isActive: pkg.isActive ?? true,
    managerId: String(pkg.managerId),
    menuItems: (pkg.menuItems ?? []).map((item) => ({
      name: item.name,
      description: item.description ?? null,
      foodCategory: item.foodCategory,
      image: item.image ?? null,
    })),
    createdAt: pkg.createdAt ?? null,
    updatedAt: pkg.updatedAt ?? null,
  };
}

async function findPackageById(db, id) {
  if (!id) return null;
  if (ObjectId.isValid(id)) {
    const byObjectId = await db.collection("packages").findOne({ _id: new ObjectId(id) });
    if (byObjectId) return byObjectId;
  }
  return db.collection("packages").findOne({ _id: id });
}

async function categoryExists(db, categoryId) {
  if (!ObjectId.isValid(categoryId)) return false;
  const category = await db
    .collection("categories")
    .findOne({ _id: new ObjectId(categoryId) });
  return Boolean(category && category.isActive !== false);
}

function parsePagination(req) {
  const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 12));
  return { page, limit };
}

export function createPackageRoutes(db) {
  const router = Router();
  const managerOnly = [verifyAuth(db), requireRole("manager")];
  const managerOrAdmin = [verifyAuth(db), requireRole("manager", "admin")];

  // Public: featured packages for Home (registered before /:id).
  router.get("/packages/featured", async (req, res, next) => {
    try {
      const limit = Math.min(12, Math.max(1, Number.parseInt(req.query.limit, 10) || 6));
      const packages = await db
        .collection("packages")
        .find({ isActive: { $ne: false }, isFeatured: true })
        .sort({ createdAt: -1 })
        .limit(limit)
        .toArray();
      const categoryIds = [...new Set(packages.map((pkg) => pkg.categoryId))];
      const categories = await db
        .collection("categories")
        .find({ _id: { $in: categoryIds } })
        .toArray();
      const byId = new Map(categories.map((cat) => [String(cat._id), cat.name]));
      res.json({
        packages: packages.map((pkg) => ({ ...serializePackage(pkg), categoryName: byId.get(String(pkg.categoryId)) ?? null })),
      });
    } catch (err) {
      next(err);
    }
  });

  // Public: search / filter / sort / paginate — all server-side.
  router.get("/packages", async (req, res, next) => {
    try {
      const { search = "", categoryId = "", minPrice = "", maxPrice = "", sort = "newest" } = req.query;
      const filter = { isActive: { $ne: false } };
      if (search) filter.name = new RegExp(escapeRegExp(String(search)), "i");
      if (categoryId) {
        if (!ObjectId.isValid(categoryId)) {
          return res.status(400).json({ message: "categoryId must be a valid id" });
        }
        filter.categoryId = new ObjectId(categoryId);
      }
      const price = {};
      if (minPrice !== "") {
        const value = Number(minPrice);
        if (!Number.isFinite(value) || value < 0) return res.status(400).json({ message: "minPrice must be a non-negative number" });
        price.$gte = value;
      }
      if (maxPrice !== "") {
        const value = Number(maxPrice);
        if (!Number.isFinite(value) || value < 0) return res.status(400).json({ message: "maxPrice must be a non-negative number" });
        price.$lte = value;
      }
      if (Object.keys(price).length > 0) filter.pricePerPerson = price;

      const sortMap = {
        newest: { createdAt: -1 },
        "price-asc": { pricePerPerson: 1 },
        "price-desc": { pricePerPerson: -1 },
      };
      if (!sortMap[sort]) {
        return res.status(400).json({ message: "sort must be one of: newest, price-asc, price-desc" });
      }

      const { page, limit } = parsePagination(req);
      const total = await db.collection("packages").countDocuments(filter);
      const packages = await db
        .collection("packages")
        .find(filter)
        .sort(sortMap[sort])
        .skip((page - 1) * limit)
        .limit(limit)
        .toArray();
      const categoryIds = [...new Set(packages.map((pkg) => pkg.categoryId))];
      const categories = await db.collection("categories").find({ _id: { $in: categoryIds } }).toArray();
      const byId = new Map(categories.map((cat) => [String(cat._id), cat.name]));

      return res.json({
        packages: packages.map((pkg) => ({ ...serializePackage(pkg), categoryName: byId.get(String(pkg.categoryId)) ?? null })),
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      });
    } catch (err) {
      return next(err);
    }
  });

  // Public: details with category + manager/business info.
  router.get("/packages/:id", async (req, res, next) => {
    try {
      const pkg = await findPackageById(db, req.params.id);
      if (!pkg || pkg.isActive === false) {
        return res.status(404).json({ message: "Package not found" });
      }
      const [category, manager] = await Promise.all([
        db.collection("categories").findOne({ _id: pkg.categoryId instanceof ObjectId ? pkg.categoryId : ObjectId.isValid(pkg.categoryId) ? new ObjectId(pkg.categoryId) : pkg.categoryId }),
        findUserById(db, pkg.managerId),
      ]);
      return res.json({
        package: {
          ...serializePackage(pkg),
          categoryName: category?.name ?? null,
          manager: manager
            ? {
                id: String(manager._id),
                name: manager.name,
                image: manager.image ?? null,
                businessName: manager.businessName ?? null,
                businessDescription: manager.businessDescription ?? null,
                businessImage: manager.businessImage ?? null,
              }
            : null,
        },
      });
    } catch (err) {
      return next(err);
    }
  });

  // Admin: all packages incl. inactive, with search/filters (management UI).
  router.get("/admin/packages", verifyAuth(db), requireRole("admin"), async (req, res, next) => {
    try {
      const { search = "", categoryId = "", managerId = "", isActive = "" } = req.query;
      const filter = {};
      if (search) filter.name = new RegExp(escapeRegExp(String(search)), "i");
      if (categoryId) {
        if (!ObjectId.isValid(categoryId)) return res.status(400).json({ message: "categoryId must be a valid id" });
        filter.categoryId = new ObjectId(categoryId);
      }
      if (managerId) filter.managerId = String(managerId);
      if (isActive === "true") filter.isActive = { $ne: false };
      else if (isActive === "false") filter.isActive = false;
      else if (isActive !== "") return res.status(400).json({ message: "isActive must be true or false" });

      const { page, limit } = parsePagination(req);
      const total = await db.collection("packages").countDocuments(filter);
      const packages = await db
        .collection("packages")
        .find(filter)
        .sort({ updatedAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .toArray();
      const enriched = await Promise.all(
        packages.map(async (pkg) => {
          const [category, manager] = await Promise.all([
            db.collection("categories").findOne({ _id: pkg.categoryId }),
            findUserById(db, pkg.managerId),
          ]);
          return {
            ...serializePackage(pkg),
            categoryName: category?.name ?? null,
            managerName: manager?.name ?? null,
            managerBusinessName: manager?.businessName ?? null,
          };
        }),
      );
      return res.json({ packages: enriched, total, page, limit, totalPages: Math.max(1, Math.ceil(total / limit)) });
    } catch (err) {
      return next(err);
    }
  });

  // Admin: toggle package visibility.
  router.patch("/admin/packages/:id/visibility", verifyAuth(db), requireRole("admin"), async (req, res, next) => {
    try {
      const schema = z.object({ isActive: z.boolean() }).strict();
      const result = schema.safeParse(req.body ?? {});
      if (!result.success) return res.status(400).json({ message: "isActive must be a boolean" });
      const pkg = await findPackageById(db, req.params.id);
      if (!pkg) return res.status(404).json({ message: "Package not found" });
      await db
        .collection("packages")
        .updateOne({ _id: pkg._id }, { $set: { isActive: result.data.isActive, updatedAt: new Date() } });
      const updated = await db.collection("packages").findOne({ _id: pkg._id });
      return res.json({ package: serializePackage(updated) });
    } catch (err) {
      return next(err);
    }
  });

  // Manager: create own package (menu items embedded).
  router.post("/packages", ...managerOnly, async (req, res, next) => {
    try {
      const result = packageSchema.safeParse(req.body ?? {});
      if (!result.success) {
        return res.status(400).json({ message: "Invalid package data", errors: result.error.issues });
      }
      if (!(await categoryExists(db, result.data.categoryId))) {
        return res.status(400).json({ message: "Category not found or inactive" });
      }
      const now = new Date();
      const doc = {
        ...result.data,
        categoryId: new ObjectId(result.data.categoryId),
        additionalInfo: result.data.additionalInfo ?? null,
        isFeatured: result.data.isFeatured ?? false,
        isActive: true,
        managerId: req.userId,
        menuItems: result.data.menuItems.map((item) => ({
          name: item.name,
          description: item.description ?? null,
          foodCategory: item.foodCategory,
          image: item.image ?? null,
        })),
        createdAt: now,
        updatedAt: now,
      };
      const { insertedId } = await db.collection("packages").insertOne(doc);
      const created = await db.collection("packages").findOne({ _id: insertedId });
      return res.status(201).json({ package: serializePackage(created) });
    } catch (err) {
      return next(err);
    }
  });

  // Manager: own packages (including inactive).
  router.get("/manager/packages", ...managerOnly, async (req, res, next) => {
    try {
      const packages = await db
        .collection("packages")
        .find({ managerId: req.userId })
        .sort({ updatedAt: -1 })
        .toArray();
      return res.json({ packages: packages.map(serializePackage) });
    } catch (err) {
      return next(err);
    }
  });

  function assertCanManage(req, pkg, res) {
    if (req.user.role === "manager" && String(pkg.managerId) !== req.userId) {
      res.status(403).json({ message: "You can only manage your own packages" });
      return false;
    }
    return true;
  }

  // Manager (own) or Admin: update package + menu items.
  router.put("/packages/:id", ...managerOrAdmin, async (req, res, next) => {
    try {
      const result = packageSchema.partial().safeParse(req.body ?? {});
      if (!result.success || Object.keys(result.data).length === 0) {
        return res.status(400).json({ message: "Invalid package data", errors: result.error?.issues });
      }
      const pkg = await findPackageById(db, req.params.id);
      if (!pkg) return res.status(404).json({ message: "Package not found" });
      if (!assertCanManage(req, pkg, res)) return undefined;

      const update = { ...result.data };
      if (update.categoryId !== undefined) {
        if (!(await categoryExists(db, update.categoryId))) {
          return res.status(400).json({ message: "Category not found or inactive" });
        }
        update.categoryId = new ObjectId(update.categoryId);
      }
      if (update.menuItems !== undefined) {
        update.menuItems = update.menuItems.map((item) => ({
          name: item.name,
          description: item.description ?? null,
          foodCategory: item.foodCategory,
          image: item.image ?? null,
        }));
      }
      await db
        .collection("packages")
        .updateOne({ _id: pkg._id }, { $set: { ...update, updatedAt: new Date() } });
      const updated = await db.collection("packages").findOne({ _id: pkg._id });
      return res.json({ package: serializePackage(updated) });
    } catch (err) {
      return next(err);
    }
  });

  // Manager (own) or Admin: hard delete only when no bookings reference it;
  // otherwise deactivate so historical booking records stay intact.
  router.delete("/packages/:id", ...managerOrAdmin, async (req, res, next) => {
    try {
      const pkg = await findPackageById(db, req.params.id);
      if (!pkg) return res.status(404).json({ message: "Package not found" });
      if (!assertCanManage(req, pkg, res)) return undefined;

      const bookings = await db
        .collection("bookings")
        .countDocuments({ $or: [{ packageId: pkg._id }, { packageId: String(pkg._id) }] });
      if (bookings > 0) {
        await db
          .collection("packages")
          .updateOne({ _id: pkg._id }, { $set: { isActive: false, updatedAt: new Date() } });
        return res.json({ message: "Package deactivated because existing bookings reference it.", deactivated: true });
      }
      await db.collection("packages").deleteOne({ _id: pkg._id });
      return res.json({ message: "Package deleted.", deactivated: false });
    } catch (err) {
      return next(err);
    }
  });

  return router;
}

export { serializePackage, findPackageById };
