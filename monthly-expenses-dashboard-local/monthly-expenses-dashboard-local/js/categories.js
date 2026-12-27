// ---------------------------------------------------------------------------
// Category rules — EDIT THIS FILE to change how transactions are categorized.
//
// Rules are checked top to bottom; the first rule with a keyword found in the
// transaction description (case-insensitive substring match) wins.
// Add your own merchants/keywords, reorder, or add whole new categories.
// A category you add here automatically appears in the app's dropdowns.
// ---------------------------------------------------------------------------

export const CATEGORIES = [
  "Income",
  "Rent & Housing",
  "Groceries",
  "Eating Out",
  "Transport",
  "Health",
  "Subscriptions",
  "Shopping",
  "Travel",
  "Fees",
  "Other",
  "Uncategorized",
];

export const CATEGORY_RULES = [
  {
    category: "Income",
    keywords: [
      "gehalt", "salary", "lohn", "gutschrift gehalt", "kindergeld",
      "arbeitslosengeld", "rente", "pension", "steuererstattung",
      "tax refund", "transfer from", "zahlung erhalten", "received from",
    ],
  },
  {
    category: "Rent & Housing",
    keywords: [
      "miete", "rent", "hausverwaltung", "nebenkosten", "strom", "gas",
      "wasser", "vattenfall", "eon", "e.on", "heizung", "rundfunkbeitrag",
      "internet", "telekom", "vodafone", "o2", "1&1", "unitymedia",
    ],
  },
  {
    category: "Health",
    keywords: [
      "techniker krankenkasse", "krankenkasse", "tk beitrag", "aok",
      "barmer", "dak", "apotheke", "pharmacy", "arzt", "zahnarzt",
      "krankenversicherung", "pflegeversicherung",
    ],
  },
  {
    category: "Groceries",
    keywords: [
      "rewe", "edeka", "aldi", "lidl", "netto", "penny", "kaufland",
      "dm-drogerie", "dm drogerie", "rossmann", "bio company", "denns",
      "alnatura", "supermarkt", "grocery", "lebensmittel", "tegut",
      "nahkauf", "famila", "globus", "hit markt",
    ],
  },
  {
    category: "Eating Out",
    keywords: [
      "restaurant", "cafe", "café", "coffee", "starbucks", "mcdonald",
      "burger king", "lieferando", "wolt", "uber eats", "dominos",
      "pizza", "kebab", "döner", "doener", "bakery", "bäckerei",
      "baeckerei", "imbiss", "sushi", "thai", "bar ", "pub",
    ],
  },
  {
    category: "Transport",
    keywords: [
      "bvg", "deutschlandticket", "monatskarte", "fahrkarte", "ticket",
      "uber", "bolt", "taxi", "tankstelle", "aral", "shell", "esso",
      "totalenergies", "parking", "parkhaus", "sixt", "miles",
    ],
  },
  {
    category: "Travel",
    keywords: [
      "db bahn", "deutsche bahn", "flixbus", "ryanair", "lufthansa",
      "easyjet", "booking.com", "airbnb", "hotel", "hostel", "flug",
      "flight", "trainline", "omio",
    ],
  },
  {
    category: "Subscriptions",
    keywords: [
      "netflix", "spotify", "amazon prime", "prime video", "disney",
      "youtube", "apple.com/bill", "apple services", "google play",
      "microsoft", "adobe", "chatgpt", "openai", "notion", "icloud",
      "hbo", "paramount", "dazn", "sky ", "audible", "kindle",
    ],
  },
  {
    category: "Shopping",
    keywords: [
      "amazon", "ebay", "zalando", "otto", "mediamarkt", "saturn",
      "ikea", "h&m", "zara", "shop", "store", "kaufland.de",
      "decathlon", "thalia", "expert", "alternate", "notebooksbilliger",
    ],
  },
  {
    category: "Fees",
    keywords: [
      "gebühr", "gebuehr", "fee", "zinsen", "interest", "kontoführung",
      "kontofuehrung", "mahnung", "überziehungszinsen", "fx fee",
      "entgeltabschluss", "abschluss", "entgelt",
    ],
  },
];

// Keywords that mark a transaction as an internal transfer between your own
// accounts (excluded from income/expenses so purchases count only once).
// Checked per source in parsers.js; these generic ones apply everywhere.
export const INTERNAL_KEYWORDS = [
  "advanzia",            // paying the Advanzia card bill from another account
  "kreditkartenabrechnung",
  "revolut top-up",
  "revolut aufladung",
  "aufladung revolut",
  "top-up by",
  "top up by",
];

// Pick a category for a transaction.
export function categorize(description, amount, merchantRules = {}, hintCategory = null) {
  const text = (description || "").toLowerCase();

  // 1. Rules you taught the app in the UI (merchant -> category) win.
  for (const [merchant, category] of Object.entries(merchantRules)) {
    if (merchant && text.includes(merchant.toLowerCase())) return category;
  }

  // 2. Interest earned (positive) is income, even though the Fees rule
  //    below matches "interest"/"zinsen" for interest charged (negative).
  if (amount > 0 && ["interest", "zinsen", "zinsgutschrift"]
      .some((k) => text.includes(k))) return "Income";

  // 3. Keyword rules from this file.
  for (const rule of CATEGORY_RULES) {
    if (rule.keywords.some((k) => text.includes(k))) return rule.category;
  }

  // 4. A category supplied by the bank export itself (e.g. Advanzia's
  //    grocery/healthcare/dining column), when no rule above matched.
  if (hintCategory && CATEGORIES.includes(hintCategory)) return hintCategory;

  // 5. Unknown money in is treated as income; unknown money out needs review.
  return amount > 0 ? "Income" : "Uncategorized";
}
