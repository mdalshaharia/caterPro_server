import { Router } from "express";
import { z } from "zod";

// Public contact form: messages are stored for the team to follow up by email.
const contactSchema = z
  .object({
    name: z.string().trim().min(1, "Name is required").max(100),
    email: z.string().trim().email("A valid email is required").max(254),
    subject: z.enum(["General enquiry", "Booking help", "Become a catering partner", "Payment question", "Other"]).optional().default("General enquiry"),
    message: z.string().trim().min(1, "Message is required").max(2000),
  })
  .strict();

export function createContactRoutes(db) {
  const router = Router();

  router.post("/contact", async (req, res, next) => {
    try {
      const result = contactSchema.safeParse(req.body ?? {});
      if (!result.success) {
        return res.status(400).json({ message: "Invalid contact message", errors: result.error.issues });
      }
      const { insertedId } = await db.collection("contactMessages").insertOne({
        ...result.data,
        read: false,
        createdAt: new Date(),
      });
      return res.status(201).json({ id: String(insertedId), message: "Message received" });
    } catch (err) {
      return next(err);
    }
  });

  return router;
}
