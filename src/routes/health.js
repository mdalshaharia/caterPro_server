import { Router } from "express";
import { pingDB } from "../config/db.js";

const router = Router();

router.get("/", async (_req, res) => {
  res.json({ status: "ok", db: (await pingDB()) ? "connected" : "disconnected" });
});

export default router;
