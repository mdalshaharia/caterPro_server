import { Router } from "express";
import { z } from "zod";
import { verifyAuth } from "../middleware/auth.js";
import { isAiConfigured, generateChatReply } from "../services/ai.js";

const chatSchema = z
  .object({
    message: z.string().trim().min(1, "Message is required").max(2000),
    history: z
      .array(
        z
          .object({
            role: z.enum(["user", "assistant"]),
            content: z.string().trim().min(1).max(2000),
          })
          .strict(),
      )
      .max(10)
      .optional(),
  })
  .strict();

const PLATFORM_FACTS = [
  "Platform facts (use these for FAQ answers):",
  "- Each package has a fixed price per person; there is no quotation or price negotiation.",
  "- A customer submits a booking request with event date, location, guest count and special instructions; the total is price-per-person multiplied by guests, calculated by the server.",
  "- The catering manager accepts or rejects a pending request. Accepting confirms the booking — no payment is taken then.",
  "- The manager progresses the event: Confirmed, Preparation, In Progress, Completed.",
  "- Customers can cancel only while a request is pending.",
  "- Payment is the full amount, paid online only AFTER the manager marks the event Completed. Managers cannot mark bookings paid manually.",
  "- Customers can review an event after it is completed.",
].join("\n");

function parseConstraints(message) {
  const guestsMatch = /(\d{1,5})\s*(guests?|people|persons?|pax|attendees)/i.exec(message);
  const budgetMatch =
    /budget[^0-9]{0,20}([0-9][0-9,]*)/i.exec(message) ??
    /([0-9][0-9,]*)\s*(bdt|taka|tk)\b/i.exec(message);
  return {
    guests: guestsMatch ? Number.parseInt(guestsMatch[1], 10) : null,
    budget: budgetMatch ? Number.parseInt(budgetMatch[1].replace(/,/g, ""), 10) : null,
  };
}

function formatPackage(pkg, categoryName) {
  const menu = (pkg.menuItems ?? [])
    .map((item) => `${item.name} (${item.foodCategory})`)
    .join(", ");
  return [
    `- "${pkg.name}" (id: ${pkg._id})`,
    `  Category: ${categoryName ?? "General"}`,
    `  Price: ${pkg.pricePerPerson} BDT per person; minimum ${pkg.minGuests} guests; ` +
      `estimated total for G guests = ${pkg.pricePerPerson} x G BDT.`,
    `  About: ${String(pkg.description ?? "").slice(0, 300)}`,
    `  Menu: ${menu || "not listed"}`,
  ].join("\n");
}

export function createAiRoutes(db) {
  const router = Router();

  router.post("/ai/chat", verifyAuth(db), async (req, res, next) => {
    try {
      if (!isAiConfigured()) {
        return res.status(503).json({ message: "The AI assistant is not configured yet" });
      }
      const result = chatSchema.safeParse(req.body ?? {});
      if (!result.success) {
        return res.status(400).json({ message: "Invalid chat message", errors: result.error.issues });
      }
      const { message, history = [] } = result.data;

      const packages = await db
        .collection("packages")
        .find({ isActive: { $ne: false } })
        .sort({ isFeatured: -1, createdAt: -1 })
        .limit(30)
        .toArray();
      const categories = await db.collection("categories").find({}).toArray();
      const categoryNames = new Map(categories.map((cat) => [String(cat._id), cat.name]));

      const { guests, budget } = parseConstraints(message);
      let candidates = packages;
      if (guests || budget) {
        const filtered = packages.filter((pkg) => {
          if (guests && pkg.minGuests > guests) return false;
          if (budget && guests && pkg.pricePerPerson * guests > budget) return false;
          if (budget && !guests && pkg.pricePerPerson > budget) return false;
          return true;
        });
        if (filtered.length > 0) candidates = filtered;
      }
      const grounded = candidates.slice(0, 12);

      const constraintText =
        guests || budget
          ? `\nThe customer mentioned: ${guests ? `${guests} guests` : "guest count not specified"}` +
            `${budget ? `, budget ${budget} BDT total` : ", no total budget specified"}. ` +
            `Only recommend packages whose estimated total (price per person x guests) fits the budget and whose minimum guests fit the guest count. If none fit, say so honestly.`
          : "";

      const systemInstruction = [
        "You are CaterPro Assistant, a helpful assistant for the CaterPro catering platform.",
        "Rules you must always follow:",
        "1. Recommend ONLY packages from the AVAILABLE PACKAGES list below. Never invent package names, prices, menus, or availability.",
        "2. Use the exact per-person prices from the list. Show simple total arithmetic (price x guests) when estimating cost.",
        "3. If no listed package fits the customer's needs, say so and suggest browsing all packages.",
        "4. You may suggest menu combinations using only items that appear in the listed packages.",
        "5. Be SHORT, concise and specific: lead with the direct answer, then at most 3 short bullet points. Keep the whole reply under ~80 words. No greetings, filler, restating the question, or closing offers. Name the exact package and price, and show the total arithmetic in one line when relevant.",
        constraintText,
        "",
        PLATFORM_FACTS,
        "",
        "AVAILABLE PACKAGES:",
        grounded.length > 0
          ? grounded.map((pkg) => formatPackage(pkg, categoryNames.get(String(pkg.categoryId)))).join("\n")
          : "(no catering packages are currently available)",
      ].join("\n");

      let reply;
      try {
        reply = await generateChatReply({ systemInstruction, history, message });
      } catch {
        return res.status(502).json({ message: "The AI assistant is unavailable right now. Please try again shortly." });
      }

      return res.json({
        reply,
        packages: grounded.slice(0, 6).map((pkg) => ({
          id: String(pkg._id),
          name: pkg.name,
          pricePerPerson: pkg.pricePerPerson,
          minGuests: pkg.minGuests,
          categoryName: categoryNames.get(String(pkg.categoryId)) ?? null,
        })),
      });
    } catch (err) {
      return next(err);
    }
  });

  return router;
}
