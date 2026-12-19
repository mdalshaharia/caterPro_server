import "dotenv/config";
import { connectDB, closeDB } from "../src/config/db.js";
import { createAuth } from "../src/auth/auth.js";

// Seeds a demo Catering Manager + categories + packages into the app DB.
// Idempotent: existing manager/categories/packages are reused, not duplicated.
//
// Usage:
//   SEED_MANAGER_PASSWORD=******** npm run seed:packages
// Optional env: SEED_MANAGER_NAME, SEED_MANAGER_EMAIL (defaults below).
const {
  SEED_MANAGER_NAME = "Golden Spoon Manager",
  SEED_MANAGER_EMAIL = "manager@caterpro.com",
  SEED_MANAGER_PASSWORD,
} = process.env;

if (!SEED_MANAGER_PASSWORD || SEED_MANAGER_PASSWORD.length < 8) {
  console.error("SEED_MANAGER_PASSWORD (min 8 chars) must be set, e.g. $env:SEED_MANAGER_PASSWORD='Manager123!'");
  process.exit(1);
}

const img = (id) => `https://images.unsplash.com/${id}?q=80&w=1200&auto=format&fit=crop`;

const CATEGORIES = [
  {
    name: "Wedding",
    description: "Reception buffets, seated dinners and live stations for your big day.",
    image: img("photo-1478146896981-b80fe463b330"),
  },
  {
    name: "Corporate",
    description: "Office lunches, conferences, product launches and gala dinners.",
    image: img("photo-1517248135467-4c7edcad34c4"),
  },
  {
    name: "Birthday Party",
    description: "Cakes, snacks and crowd-pleasing mains for birthdays of every age.",
    image: img("photo-1530103862676-de8c9debad1d"),
  },
  {
    name: "Outdoor Event",
    description: "Garden parties, festivals and open-air gatherings served at scale.",
    image: img("photo-1492684223066-81342ee5ff30"),
  },
  {
    name: "Family Gathering",
    description: "Comfort-food spreads for reunions and family celebrations at home.",
    image: img("photo-1504754524776-8f4f37790ca0"),
  },
];

// category: category name (looked up after upsert). Prices in BDT per person.
const PACKAGES = [
  {
    name: "Royal Wedding Feast",
    category: "Wedding",
    description:
      "A complete Bangladeshi wedding buffet: fragrant kacchi biryani, slow-cooked beef rezala, golden chicken roast and traditional desserts, served hot in chafing dishes with live salad and borhani counters.",
    image: img("photo-1555244162-803834f70033"),
    pricePerPerson: 1850,
    minGuests: 200,
    isFeatured: true,
    additionalInfo:
      "Includes buffet setup, serving staff for 4 hours, plates/cutlery and mineral water. Tasting available for 4 guests on request.",
    menuItems: [
      { name: "Chicken Pakora", description: "Crisp spiced chicken fritters with mint chutney.", foodCategory: "Appetizer", image: null },
      { name: "Beef Shami Kebab", description: "Hand-ground beef kebabs with four-pepper seasoning.", foodCategory: "Appetizer", image: null },
      { name: "Kacchi Biryani", description: "Old-Dhaka style mutton biryani with aloo and saffron rice.", foodCategory: "Main Course", image: null },
      { name: "Chicken Roast", description: "Wedding-style roast chicken in rich brown gravy.", foodCategory: "Main Course", image: null },
      { name: "Beef Rezala", description: "Slow-cooked beef in white rezala curry.", foodCategory: "Main Course", image: null },
      { name: "Borhani", description: "Traditional spiced wedding drink.", foodCategory: "Beverage", image: null },
      { name: "Firni", description: "Chilled rice pudding with pistachio, in earthen bowls.", foodCategory: "Dessert", image: null },
    ],
  },
  {
    name: "Budget Birthday Feast",
    category: "Birthday Party",
    description:
      "Great-value birthday catering with the dishes everyone asks for — mini burgers, chicken curry, white-sauce pasta and a chocolate celebration cake, sized for home and community-hall parties.",
    image: img("photo-1530103862676-de8c9debad1d"),
    pricePerPerson: 450,
    minGuests: 50,
    isFeatured: true,
    additionalInfo: "Cake can be customised with a name/photo print. Decoration not included.",
    menuItems: [
      { name: "Mini Chicken Burgers", description: "Bite-size burgers with house sauce.", foodCategory: "Appetizer", image: null },
      { name: "Chicken Curry & Rice", description: "Homestyle chicken curry with steamed rice.", foodCategory: "Main Course", image: null },
      { name: "White Sauce Pasta", description: "Creamy pasta with chicken and mushrooms.", foodCategory: "Main Course", image: null },
      { name: "Cold Drinks", description: "Assorted soft drinks and juice.", foodCategory: "Beverage", image: null },
      { name: "Chocolate Celebration Cake", description: "1kg chocolate cake, serves about 20 slices.", foodCategory: "Dessert", image: null },
    ],
  },
  {
    name: "Corporate Power Lunch",
    category: "Corporate",
    description:
      "Reliable office catering delivered on time: grilled chicken with herb rice, fresh salads, sandwiches and coffee — packed for working lunches or served buffet-style in the pantry.",
    image: img("photo-1546069901-ba9599a7e63c"),
    pricePerPerson: 650,
    minGuests: 100,
    isFeatured: true,
    additionalInfo: "Delivery inside Dhaka city included for 100+ guests. Invoice/VAT documentation available.",
    menuItems: [
      { name: "Club Sandwich Platter", description: "Triple-decker sandwiches, assorted fillings.", foodCategory: "Appetizer", image: null },
      { name: "Caesar Salad", description: "Romaine, parmesan, croutons and Caesar dressing.", foodCategory: "Appetizer", image: null },
      { name: "Grilled Chicken with Herb Rice", description: "Char-grilled chicken breast, herbed rice and seasonal vegetables.", foodCategory: "Main Course", image: img("photo-1546069901-ba9599a7e63c") },
      { name: "Coffee & Tea", description: "Espresso-based coffee and garden tea service.", foodCategory: "Beverage", image: null },
      { name: "Fudge Brownie", description: "Individual chocolate fudge brownies.", foodCategory: "Dessert", image: null },
    ],
  },
  {
    name: "Garden BBQ Night",
    category: "Outdoor Event",
    description:
      "Open-air barbecue with live grills: chicken and beef skewers, grilled corn and salads served under string lights — built for lawns, rooftops and festival grounds.",
    image: img("photo-1555939594-58d7cb561ad1"),
    pricePerPerson: 1200,
    minGuests: 150,
    isFeatured: false,
    additionalInfo: "Includes grill setup, chef-grillers and fuel. Venue must allow open flame.",
    menuItems: [
      { name: "BBQ Chicken Skewers", description: "Charcoal-grilled marinated chicken skewers.", foodCategory: "Appetizer", image: img("photo-1555939594-58d7cb561ad1") },
      { name: "Beef Tikka Skewers", description: "Smoky beef tikka with onion and chilli.", foodCategory: "Main Course", image: null },
      { name: "Grilled Corn & Vegetables", description: "Butter-grilled corn, capsicum and mushrooms.", foodCategory: "Main Course", image: null },
      { name: "Mint Lemonade", description: "Fresh mint lemonade, served chilled.", foodCategory: "Beverage", image: null },
      { name: "Grilled Pineapple", description: "Caramelised pineapple with cinnamon sugar.", foodCategory: "Dessert", image: null },
    ],
  },
  {
    name: "Family Comfort Spread",
    category: "Family Gathering",
    description:
      "Home-style favourites for family reunions: beef tehari, beguni, mixed salad and creamy desserts — generous portions that feel like cooking at home, without the work.",
    image: img("photo-1504754524776-8f4f37790ca0"),
    pricePerPerson: 800,
    minGuests: 80,
    isFeatured: false,
    additionalInfo: "Serving bowls and spoons included; furniture and decor not included.",
    menuItems: [
      { name: "Beguni", description: "Crisp-battered eggplant fritters.", foodCategory: "Appetizer", image: null },
      { name: "Beef Tehari", description: "Fragrant beef and rice cooked with mustard oil.", foodCategory: "Main Course", image: null },
      { name: "Mixed Vegetable Curry", description: "Seasonal mixed vegetables, homestyle spices.", foodCategory: "Main Course", image: null },
      { name: "Sweet Lassi", description: "Thick sweet yogurt drink.", foodCategory: "Beverage", image: null },
      { name: "Custard Pudding", description: "Baked caramel custard, family-size trays.", foodCategory: "Dessert", image: null },
    ],
  },
  {
    name: "Premium Gold Gala Dinner",
    category: "Corporate",
    description:
      "Our flagship seated dinner: prawn cocktail, grilled steak and salmon mains, plated desserts and signature mocktails with full table service — for galas and milestone evenings.",
    image: img("photo-1414235077428-338989a2e8c0"),
    pricePerPerson: 2400,
    minGuests: 300,
    isFeatured: false,
    additionalInfo: "Seated service with assigned waitstaff. Menu tasting for organisers included.",
    menuItems: [
      { name: "Prawn Cocktail", description: "Chilled prawns with cocktail sauce and greens.", foodCategory: "Appetizer", image: null },
      { name: "Grilled Steak", description: "Beef steak with pepper sauce and roasted potatoes.", foodCategory: "Main Course", image: img("photo-1414235077428-338989a2e8c0") },
      { name: "Pan-Seared Salmon", description: "Salmon fillet with lemon-butter caper sauce.", foodCategory: "Main Course", image: null },
      { name: "Signature Mocktail", description: "House berry mocktail, served chilled.", foodCategory: "Beverage", image: null },
      { name: "Panna Cotta", description: "Vanilla panna cotta with berry compote.", foodCategory: "Dessert", image: null },
    ],
  },
];

const db = await connectDB();
if (!db) {
  console.error("Could not connect to MongoDB. Check MONGODB_URI.");
  process.exit(1);
}

// 1) Manager account (create via BetterAuth, then promote — same pattern as seed-admin).
const auth = createAuth(db);
const existingManager = await db.collection("user").findOne({ email: SEED_MANAGER_EMAIL });
if (!existingManager) {
  await auth.api.signUpEmail({
    body: { name: SEED_MANAGER_NAME, email: SEED_MANAGER_EMAIL, password: SEED_MANAGER_PASSWORD },
  });
  console.log(`Created user ${SEED_MANAGER_EMAIL}`);
} else {
  console.log(`User ${SEED_MANAGER_EMAIL} already exists — promoting to manager`);
}
await db.collection("user").updateOne(
  { email: SEED_MANAGER_EMAIL },
  {
    $set: {
      role: "manager",
      isActive: true,
      emailVerified: true,
      phone: "+880 1700-000000",
      businessName: "Golden Spoon Catering",
      businessDescription:
        "Dhaka-based catering company for weddings, corporate events and family gatherings since 2015. Live stations, seated dinners and buffets for 50 to 2,000 guests.",
      businessImage: img("photo-1517248135467-4c7edcad34c4"),
      updatedAt: new Date(),
    },
  },
);
const manager = await db.collection("user").findOne({ email: SEED_MANAGER_EMAIL });
console.log(`Manager ready: ${manager.email} (role: ${manager.role}, business: ${manager.businessName})`);

// 2) Categories (upsert by name).
const categoryIdByName = {};
for (const cat of CATEGORIES) {
  const result = await db.collection("categories").updateOne(
    { name: cat.name },
    { $set: { ...cat, isActive: true, updatedAt: new Date() }, $setOnInsert: { createdAt: new Date() } },
    { upsert: true },
  );
  const doc = await db.collection("categories").findOne({ name: cat.name });
  categoryIdByName[cat.name] = doc._id;
  console.log(`Category ${result.upsertedCount ? "created" : "ready"}: ${cat.name}`);
}

// 3) Packages (skip names that already exist).
let created = 0;
let skipped = 0;
for (const pkg of PACKAGES) {
  const exists = await db.collection("packages").findOne({ name: pkg.name });
  if (exists) {
    skipped += 1;
    console.log(`Package exists, skipped: ${pkg.name}`);
    continue;
  }
  await db.collection("packages").insertOne({
    name: pkg.name,
    description: pkg.description,
    categoryId: categoryIdByName[pkg.category],
    image: pkg.image,
    pricePerPerson: pkg.pricePerPerson,
    minGuests: pkg.minGuests,
    additionalInfo: pkg.additionalInfo ?? null,
    isFeatured: pkg.isFeatured ?? false,
    isActive: true,
    // API stores the JWT subject (string id) — match it so manager queries find these.
    managerId: String(manager._id),
    menuItems: pkg.menuItems,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  created += 1;
  console.log(`Package created: ${pkg.name} — ৳${pkg.pricePerPerson}/person, min ${pkg.minGuests} guests`);
}

console.log(`Done. Packages created: ${created}, skipped: ${skipped}.`);
await closeDB();
process.exit(0);
