// ---------------------------------------------------------------------------
// Advanzia / Revolut PDF statement parsing.
//
// Input is the positioned text from js/pdf.js:
//   pages = [ { page, width, height, items: [{str, x, y, width, height}] } ]
// (PDF coordinates: origin bottom-left, y grows upwards.)
//
// The parser groups items into lines, finds the table header, and uses
// the header's column positions to decide what each amount on a row
// means — in particular the Balance/Saldo column is never counted as a
// transaction amount. Column layout carries over to following pages when
// the header is not repeated.
//
// Layouts understood:
//   Revolut statement:  Date | Description | Money out | Money in | Balance
//                       (or the German Datum | Beschreibung | Geldausgang |
//                       Geldeingang | Saldo, or a single signed Amount column)
//   Advanzia statement: Buchungsdatum | Beschreibung | Betrag
//                       (purchases positive, credits negative — sign flipped)
//   Advanzia export:    Date | Counterparty | Description | Category | Amount
//                       (English transaction export with SIGNED amounts:
//                       purchases negative, refunds positive, DD.MM.YY dates,
//                       a bank category word per row, and an "Einzahlung" /
//                       category "payment" repayment row)
//
// Output is exactly the same shape as the CSV/XLSX parsers in parsers.js
// ({ transactions, skipped }), so preview, deduplication,
// internal-transfer exclusion, categorization and undo all work the same.
// ---------------------------------------------------------------------------

import {
  makeTransaction, containsAny, parseAmount, assignFingerprints,
  ADVANZIA_PAYMENT_KEYWORDS,
} from "./parsers.js";
import { categorize, INTERNAL_KEYWORDS } from "./categories.js";

// --- text helpers -----------------------------------------------------------

// Simplify text (lowercase, no accents) so it is easy to compare.
function norm(s) {
  return String(s ?? "").toLowerCase().replace(/ß/g, "ss")
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();
}

// Group positioned items into lines, top of page first.
export function groupPdfLines(pages) {
  const lines = [];
  for (const page of pages) {
    const items = [...page.items].sort((a, b) => b.y - a.y || a.x - b.x);
    let current = null;
    for (const item of items) {
      const tolerance = Math.max(2.5, (item.height || 10) * 0.4);
      if (!current || Math.abs(item.y - current.y) > tolerance) {
        current = { page: page.page, y: item.y, items: [] };
        lines.push(current);
      }
      current.items.push(item);
    }
  }
  for (const line of lines) {
    line.items.sort((a, b) => a.x - b.x);
    line.text = line.items.map((i) => i.str.trim()).filter(Boolean).join(" ");
  }
  return lines;
}

// --- dates ------------------------------------------------------------------

const MONTHS = {
  jan: 1, january: 1, januar: 1,
  feb: 2, february: 2, februar: 2,
  mar: 3, march: 3, marz: 3, maerz: 3,
  apr: 4, april: 4,
  may: 5, mai: 5,
  jun: 6, june: 6, juni: 6,
  jul: 7, july: 7, juli: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10, okt: 10, oktober: 10,
  nov: 11, november: 11,
  dec: 12, december: 12, dez: 12, dezember: 12,
};

// Build a YYYY-MM-DD date, or nothing if the date doesn't exist.
function isoDate(year, month, day) {
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month - 1 ||
      dt.getUTCDate() !== day) return null;
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

// Parse a statement date at the START of `text`. Handles "01.12.2026",
// "01.12.26", "01.12." (year from fallbackYear), "2026-12-01",
// "1 Dec 2026", "1. Dez 2026", "Dec 1, 2026", "01 Dec" (fallback year).
// Returns { iso, length } where length is how many characters the date
// occupied (so it can be stripped from a combined date+description item),
// or null.
export function parseStatementDatePrefix(text, fallbackYear) {
  const s = String(text ?? "").trimStart();
  const year = (y) => y ? (y.length === 2 ? 2000 + Number(y) : Number(y))
                        : (fallbackYear || new Date().getFullYear());
  let m;

  m = s.match(/^(\d{1,2})\.(\d{1,2})\.(\d{2,4})\b/); // 01.12.2026
  if (m) { const iso = isoDate(year(m[3]), Number(m[2]), Number(m[1]));
           return iso && { iso, length: m[0].length }; }

  m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})\b/); // 2026-12-01
  if (m) { const iso = isoDate(Number(m[1]), Number(m[2]), Number(m[3]));
           return iso && { iso, length: m[0].length }; }

  m = s.match(/^(\d{1,2})\.(\d{1,2})\.(?!\d)/); // 01.12. (no year printed)
  if (m) { const iso = isoDate(year(null), Number(m[2]), Number(m[1]));
           return iso && { iso, length: m[0].length }; }

  m = s.match(/^(\d{1,2})\.?\s+([A-Za-zÄÖÜäöü]{3,9})\.?(?:\s+(\d{4}))?\b/); // 1 Dec 2026
  if (m && MONTHS[norm(m[2])]) {
    const iso = isoDate(year(m[3]), MONTHS[norm(m[2])], Number(m[1]));
    return iso && { iso, length: m[0].length };
  }

  m = s.match(/^([A-Za-zÄÖÜäöü]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?(?:\s+(\d{4}))?\b/); // Dec 1, 2026
  if (m && MONTHS[norm(m[1])]) {
    const iso = isoDate(year(m[3]), MONTHS[norm(m[1])], Number(m[2]));
    return iso && { iso, length: m[0].length };
  }

  return null;
}

// Get the date at the start of a text.
export function parseStatementDate(text, fallbackYear) {
  const parsed = parseStatementDatePrefix(text, fallbackYear);
  return parsed ? parsed.iso : null;
}

// Most frequent 20xx year in the document — used for dates printed
// without a year (the statement period year).
function documentYear(lines) {
  const counts = new Map();
  for (const line of lines) {
    for (const m of line.text.matchAll(/\b(20\d{2})\b/g)) {
      counts.set(m[1], (counts.get(m[1]) || 0) + 1);
    }
  }
  const best = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
  return best ? Number(best[0]) : null;
}

// --- amounts ----------------------------------------------------------------

// A money token needs a 2-digit decimal part (or an explicit €), so dates
// like 04.12.2026, card numbers and years are not mistaken for amounts.
const AMOUNT_RE = new RegExp(
  "(?<![\\d.,])" +
  "(?:€\\s*)?" +
  "(\\(?[+-]?\\d{1,3}(?:[.,]\\d{3})*[.,]\\d{2}\\)?-?" +
  "|\\(?[+-]?\\d+[.,]\\d{2}\\)?-?" +
  "|€\\s*[+-]?\\d[\\d.,]*\\d" +
  "|[+-]?\\d[\\d.,]*\\d\\s*€)" +
  "(?:\\s*(?:€|EUR))?" +
  "(?:\\s*([SH]))?(?![A-Za-z])" + // Advanzia Soll/Haben suffix
  "(?![\\d]|[.,]\\d)",
  "g");

// Find amount tokens in a line, with approximate x positions. A standalone
// "-"/"+" item directly before an amount item applies its sign.
function findAmountTokens(line) {
  const tokens = [];
  let pendingSign = null;
  for (const item of line.items) {
    const trimmed = item.str.trim();
    if (trimmed === "-" || trimmed === "−" || trimmed === "+") {
      pendingSign = trimmed === "+" ? 1 : -1;
      continue;
    }
    AMOUNT_RE.lastIndex = 0;
    let m;
    while ((m = AMOUNT_RE.exec(item.str)) !== null) {
      let value = parseAmount(m[1]);
      if (Number.isNaN(value)) continue;
      if (pendingSign !== null && !/^[+-]/.test(m[1].replace(/^\(/, ""))) {
        value = pendingSign * Math.abs(value);
      }
      const ratio = item.str.length ? m.index / item.str.length : 0;
      const endRatio = item.str.length ? (m.index + m[0].length) / item.str.length : 1;
      tokens.push({
        value,
        suffix: m[2] || null, // "S" (Soll) / "H" (Haben) on Advanzia statements
        item,
        matchText: m[0],
        x: item.x + ratio * (item.width || 0),
        xEnd: item.x + endRatio * (item.width || 0),
        column: null, // filled by classifyTokens
      });
    }
    pendingSign = null;
  }
  return tokens;
}

// --- table header / columns -------------------------------------------------

const HEADER_SPECS = {
  revolut: {
    date: /^(date|datum)$/,
    description: /^(description|beschreibung)$/,
    out: /^(money out|geldausgang|ausgang|debit|belastung)$/,
    in: /^(money in|geldeingang|eingang|credit)$/,
    balance: /^(balance|saldo|kontostand)$/,
    amount: /^(amount|betrag)( \(eur\))?$/,
  },
  advanzia: {
    date: /^(buchungsdatum|transaktionsdatum|belegdatum|datum|date)$/,
    counterparty: /^(counterparty|empfanger|auftraggeber|zahlungspartner)$/,
    description: /^(beschreibung|description|buchungstext|verwendungszweck|handler|haendler)$/,
    category: /^(category|kategorie)$/,
    amount: /^(betrag|amount|umsatz)( in eur| eur| \(eur\))?$/,
  },
};

// If `line` is the table header for `source`, return its columns:
// { spans: [{field, x, xEnd, center}] sorted by position,
//   boundaries: [x between span i and i+1] }
// Amounts are classified by their right edge (statements right-align
// amounts under the column header). Returns null for non-header lines.
function matchHeader(line, source) {
  // The two sources share generic header words (Date/Description/Amount),
  // so rule out the other source's distinctive columns first. In
  // particular the Advanzia export header (… | Counterparty | … |
  // Category | Amount) must not be read as a Revolut Amount-column
  // statement, and a Revolut Money out/in/Balance header is not Advanzia.
  const headerText = norm(line.text).replace(/\s+/g, " ");
  if (source === "revolut" &&
      /\b(counterparty|category|kategorie|buchungsdatum|transaktionsdatum|belegdatum)\b/.test(headerText)) {
    return null;
  }
  if (source === "advanzia" &&
      /\b(money out|money in|geldausgang|geldeingang|balance|saldo)\b/.test(headerText)) {
    return null;
  }
  const spec = HEADER_SPECS[source];
  const spans = [];
  const consumed = new Set();
  const items = line.items;

  const tryMatch = (text, x, xEnd) => {
    const t = norm(text).replace(/\s+/g, " ");
    for (const [field, re] of Object.entries(spec)) {
      if (re.test(t)) {
        spans.push({ field, x, xEnd, center: (x + xEnd) / 2 });
        return true;
      }
    }
    return false;
  };

  for (let i = 0; i < items.length; i++) {
    if (consumed.has(i)) continue;
    // Two-word headers split into items ("Money" + "out", "Betrag" + "(EUR)").
    if (i + 1 < items.length && !consumed.has(i + 1) &&
        tryMatch(`${items[i].str} ${items[i + 1].str}`,
                 items[i].x, items[i + 1].x + (items[i + 1].width || 0))) {
      consumed.add(i); consumed.add(i + 1);
      continue;
    }
    if (tryMatch(items[i].str, items[i].x, items[i].x + (items[i].width || 0))) {
      consumed.add(i);
    }
  }

  const fields = new Set(spans.map((s) => s.field));
  const isHeader = source === "revolut"
    ? fields.has("description") && ((fields.has("out") && fields.has("in")) || fields.has("amount"))
    : fields.has("amount") &&
      (fields.has("date") || fields.has("description") || fields.has("counterparty"));
  if (!isHeader) return null;

  spans.sort((a, b) => a.center - b.center);
  const boundaries = [];
  for (let i = 0; i + 1 < spans.length; i++) {
    const a = spans[i], b = spans[i + 1];
    boundaries.push(b.x > a.xEnd ? (a.xEnd + b.x) / 2 : (a.center + b.center) / 2);
  }
  return { spans, boundaries };
}

// Decide which column each amount belongs to.
function classifyTokens(tokens, columns) {
  for (const token of tokens) {
    let idx = columns.boundaries.findIndex((b) => token.xEnd <= b);
    if (idx === -1) idx = columns.spans.length - 1;
    token.column = columns.spans[idx].field;
  }
  return tokens;
}

// --- summary / footer lines -------------------------------------------------

const SUMMARY_KEYWORDS = [
  "alter saldo", "neuer saldo", "saldo", "gesamtbetrag", "rechnungsbetrag",
  "mindestbetrag", "kreditrahmen", "zwischensumme", "summe", "total",
  "opening balance", "closing balance", "previous balance", "new balance",
  "balance brought forward", "balance carried forward", "amount due",
  "minimum payment", "credit limit", "falliger betrag", "faelliger betrag",
  "zu zahlender betrag", "ausstehender betrag", "verfugbarer betrag",
  "verfuegbarer betrag",
];

// Check if a line is a balance or total, not a purchase.
function isSummaryLine(text) {
  const t = norm(text);
  return SUMMARY_KEYWORDS.some((k) => t === k || t.startsWith(k + " ") ||
    t.startsWith(k + ":"));
}

// Check if a line is just a page number.
function isFooterLine(text) {
  return /^(page|seite)\s+\d+(\s+(of|von)\s+\d+)?$/i.test(text.trim());
}

// --- description building ---------------------------------------------------

// Which column a text item belongs to, by where it STARTS. (Amounts are
// classified by right edge in classifyTokens; text columns are
// left-aligned, and a long counterparty name may stretch into the next
// column without belonging to it.)
function columnFieldForItem(item, columns) {
  if (!columns) return null;
  let idx = columns.boundaries.findIndex((b) => item.x < b);
  if (idx === -1) idx = columns.spans.length - 1;
  return columns.spans[idx].field;
}

// Description = line text minus the date, minus amount tokens that fell
// into an amount/balance column, minus the bank-category column (its
// word is a categorization hint, not part of the merchant name), minus
// stray currency/sign items.
function buildDescription(line, dateLength, tokens, columns = null) {
  const amountItems = new Map(); // item -> [matchText]
  for (const token of tokens) {
    if (["out", "in", "balance", "amount"].includes(token.column)) {
      if (!amountItems.has(token.item)) amountItems.set(token.item, []);
      amountItems.get(token.item).push(token.matchText);
    }
  }
  const parts = [];
  line.items.forEach((item, idx) => {
    if (columnFieldForItem(item, columns) === "category") return;
    let text = item.str;
    if (idx === 0 && dateLength) text = text.trimStart().slice(dateLength);
    for (const matchText of amountItems.get(item) || []) {
      text = text.replace(matchText, " ");
    }
    text = text.replace(/\s+/g, " ").trim()
      .replace(/^(€|EUR|[-+−])$/, "")
      .replace(/^[-–—:·|]\s*/, "").replace(/\s*[-–—:·|]$/, "");
    if (text) parts.push(text);
  });
  // A second date column (e.g. Transaktionsdatum next to Buchungsdatum)
  // would otherwise end up in the description. Counterparty and
  // Description columns sometimes repeat the same text — keep it once.
  const unique = [...new Set(
    parts.filter((p) => !parseStatementDate(p) || p.length > 12))];
  return unique.join(" ");
}

// The bank's own category word for a row (Advanzia export layout), read
// from the Category column by position. Returns "" when there is none.
function bankCategoryOf(line, columns) {
  if (!columns || !columns.spans.some((s) => s.field === "category")) return "";
  return line.items
    .filter((item) => columnFieldForItem(item, columns) === "category")
    .map((item) => item.str.trim()).filter(Boolean).join(" ");
}

// Advanzia export category words -> dashboard categories, used as a hint
// when no keyword rule matches the merchant (see categorize()).
const ADVANZIA_BANK_CATEGORIES = {
  grocery: "Groceries",
  groceries: "Groceries",
  healthcare: "Health",
  health: "Health",
  dining: "Eating Out",
  travel: "Travel",
  shopping: "Shopping",
  business: "Other",
  miscellaneous: "Other",
};

// --- per-source row interpretation ------------------------------------------

const REVOLUT_INTERNAL_KEYWORDS = [
  "top-up", "top up", "added money", "aufladung", "geld hinzugefugt",
  "geld hinzugefuegt", "exchanged", "exchange to", "exchange from",
  "currency exchange", "umtausch", "to vault", "from vault",
  "savings vault", "transfer to savings", "transfer from savings",
  "to pocket", "from pocket", "paypal",
];

// Work out the amount and transfer status of a Revolut row.
function interpretRevolut(description, tokens) {
  const out = tokens.filter((t) => t.column === "out");
  const incoming = tokens.filter((t) => t.column === "in");
  const amountCol = tokens.filter((t) => t.column === "amount");
  let amount;
  if (out.length || incoming.length) {
    amount = incoming.reduce((s, t) => s + Math.abs(t.value), 0) -
             out.reduce((s, t) => s + Math.abs(t.value), 0);
  } else if (amountCol.length) {
    amount = amountCol[amountCol.length - 1].value; // signed Amount column
  } else {
    return null; // only a Balance value on this row — not a transaction
  }
  const internal =
    containsAny(description, INTERNAL_KEYWORDS) ||
    containsAny(description, REVOLUT_INTERNAL_KEYWORDS);
  return { amount, internal };
}

const ADVANZIA_INTERNAL_KEYWORDS = [
  ...ADVANZIA_PAYMENT_KEYWORDS,
  "ihre zahlung", "ausgleichszahlung", "paypal", "paypal_",
  // Funding the user's own Revolut account from the card ("Revolut**1234"
  // in the export layout): the spending counts on Revolut, not here.
  "revolut**",
];

// Work out the amount and transfer status of an Advanzia row.
function interpretAdvanzia(description, tokens, { exportLayout = false, bankCategory = "" } = {}) {
  const amountTokens = tokens.filter((t) => t.column === "amount");
  if (!amountTokens.length) return null;
  // With several amount columns (foreign currency + EUR) the EUR amount
  // is the rightmost one.
  const token = amountTokens[amountTokens.length - 1];
  let raw = token.value;
  if (token.suffix === "H") raw = -Math.abs(raw);      // Haben = credit
  else if (token.suffix === "S") raw = Math.abs(raw);  // Soll = purchase

  const internal =
    norm(bankCategory) === "payment" || // repayment row in the export layout
    containsAny(description, ADVANZIA_INTERNAL_KEYWORDS);
  let amount;
  if (exportLayout) {
    amount = raw; // signed already: purchases negative, refunds positive
  } else if (!internal && containsAny(description, ["gutschrift"])) {
    amount = Math.abs(raw); // merchant refund nets against spending
  } else {
    amount = -raw; // purchases print positive, credits/repayments negative
  }
  return { amount, internal };
}

// --- main entry points ------------------------------------------------------

// Turn the pages of a PDF statement into transactions.
function parseStatementPdf(pages, source, merchantRules) {
  const lines = groupPdfLines(pages);
  const fallbackYear = documentYear(lines);
  const transactions = [], skipped = [];
  let columns = null;
  let lastTx = null;

  for (const line of lines) {
    const header = matchHeader(line, source);
    if (header) { columns = header; lastTx = null; continue; }
    if (isFooterLine(line.text)) { lastTx = null; continue; }

    const firstItem = line.items[0];
    const dateParsed = firstItem
      ? parseStatementDatePrefix(firstItem.str, fallbackYear) : null;

    if (!dateParsed) {
      const tokens = findAmountTokens(line);
      if (isSummaryLine(line.text) && tokens.length) {
        skipped.push({ reason: "summary line", row: line.text });
        lastTx = null;
        continue;
      }
      // Wrapped description line belonging to the previous transaction.
      if (columns && lastTx && tokens.length === 0) {
        const descSpan = columns.spans.find((s) => s.field === "description");
        const firstAmountBoundary = columns.boundaries[
          columns.spans.findIndex((s) => ["out", "in", "amount", "balance"].includes(s.field)) - 1];
        const inDescColumn = firstItem && descSpan &&
          firstItem.x >= descSpan.x - 10 &&
          (firstAmountBoundary === undefined || firstItem.x < firstAmountBoundary);
        if (inDescColumn && line.text && !isSummaryLine(line.text)) {
          lastTx.description = `${lastTx.description} ${line.text}`.replace(/\s+/g, " ").trim();
          if (!lastTx.internal) {
            lastTx.category = categorize(lastTx.description, lastTx.amount,
              merchantRules, lastTx.categoryHint || null);
          }
          continue;
        }
      }
      continue;
    }

    if (!columns) {
      // A dated row before any table header: we cannot tell the amount
      // column from the balance column, so do not guess.
      skipped.push({ reason: "row before table header", row: line.text });
      continue;
    }

    const tokens = classifyTokens(findAmountTokens(line), columns);
    const description = buildDescription(line, dateParsed.length, tokens, columns);
    if (isSummaryLine(description)) {
      skipped.push({ reason: "summary line", row: line.text });
      lastTx = null;
      continue;
    }
    // Advanzia's English export layout is recognized by its Counterparty
    // + Category columns; it uses signed amounts (see header comment).
    const exportLayout = source === "advanzia" &&
      columns.spans.some((s) => s.field === "counterparty") &&
      columns.spans.some((s) => s.field === "category");
    const bankCategory = exportLayout ? bankCategoryOf(line, columns) : "";
    const categoryHint = ADVANZIA_BANK_CATEGORIES[norm(bankCategory)] || null;
    const interpreted = source === "revolut"
      ? interpretRevolut(description, tokens)
      : interpretAdvanzia(description, tokens, { exportLayout, bankCategory });
    if (!interpreted) {
      skipped.push({ reason: "no amount in amount column", row: line.text });
      lastTx = null;
      continue;
    }
    const tx = makeTransaction(source, dateParsed.iso, description,
      interpreted.amount, interpreted.internal, null, merchantRules, categoryHint);
    if (categoryHint) {
      // Kept (non-enumerable, so it is not stored/exported) only so a
      // wrapped description line can re-categorize with the same hint.
      Object.defineProperty(tx, "categoryHint", { value: categoryHint });
    }
    transactions.push(tx);
    lastTx = tx;
  }
  return { transactions, skipped };
}

// Read a Revolut PDF statement.
export function parseRevolutPdf(pages, merchantRules = {}) {
  return parseStatementPdf(pages, "revolut", merchantRules);
}

// Read an Advanzia PDF statement.
export function parseAdvanziaPdf(pages, merchantRules = {}) {
  return parseStatementPdf(pages, "advanzia", merchantRules);
}

// Guess the source from the table header / statement text. The header
// layout is checked BEFORE brand names in the text: an Advanzia export
// contains funding rows mentioning Revolut/PayPal, and a Revolut
// statement can contain a payment mentioning Advanzia, so a plain
// substring search over the whole document guesses wrong.
export function detectPdfSource(pages) {
  const lines = groupPdfLines(pages);
  const text = norm(lines.map((l) => l.text).join("\n"));

  // Advanzia English export signature: Counterparty + Category columns
  // (usually with an "Exported date range:" line above the table).
  for (const line of lines) {
    const header = matchHeader(line, "advanzia");
    if (header && header.spans.some((s) => s.field === "counterparty") &&
        header.spans.some((s) => s.field === "category")) {
      return "advanzia";
    }
  }
  if (text.includes("exported date range") && text.includes("counterparty")) {
    return "advanzia";
  }

  // Distinctive table headers.
  for (const line of lines) {
    const revolutHeader = matchHeader(line, "revolut");
    if (revolutHeader && revolutHeader.spans.some(
        (s) => ["out", "in", "balance"].includes(s.field))) {
      return "revolut";
    }
    const headerText = norm(line.text);
    if (matchHeader(line, "advanzia") &&
        /\b(buchungsdatum|transaktionsdatum|belegdatum|beschreibung|betrag)\b/.test(headerText)) {
      return "advanzia";
    }
  }

  // Brand names near the top of the document (statement title area),
  // not in transaction rows further down.
  const headText = norm(lines.slice(0, 15).map((l) => l.text).join("\n"));
  if (headText.includes("advanzia") || headText.includes("gebuhrenfrei") ||
      headText.includes("kreditkartenabrechnung")) return "advanzia";
  if (headText.includes("revolut")) return "revolut";

  for (const line of lines) {
    if (matchHeader(line, "revolut")) return "revolut";
    if (matchHeader(line, "advanzia")) return "advanzia";
  }
  if (text.includes("advanzia") || text.includes("gebuhrenfrei") ||
      text.includes("kreditkartenabrechnung")) return "advanzia";
  if (text.includes("revolut")) return "revolut";
  return null;
}

// Parse PDF pages with the given source ("auto" to detect), assign
// fingerprints, and return { source, transactions, skipped }.
// Throws a clear error when no transactions could be read, so the UI can
// show it instead of silently saving nothing.
export function parsePdfImport(pages, source, merchantRules = {}) {
  if (source === "sparkasse" || source === "paypal") {
    throw new Error(
      "PDF import is supported for Advanzia and Revolut statements. " +
      "For Sparkasse and PayPal, please export Excel (.xlsx) or CSV instead.");
  }
  const resolved = source === "auto" ? detectPdfSource(pages) : source;
  if (!resolved) {
    throw new Error(
      "Could not tell whether this PDF is an Advanzia or Revolut statement. " +
      "Please pick the source manually and try again.");
  }
  const { transactions, skipped } = parseStatementPdf(pages, resolved, merchantRules);
  if (!transactions.length) {
    throw new Error(
      `No transactions found in this ${resolved === "revolut" ? "Revolut" : "Advanzia"} PDF. ` +
      "Check that you picked the right source and that this is the statement " +
      "with the transaction table (scanned/image PDFs have no readable text " +
      "and are not supported). Nothing was saved.");
  }
  assignFingerprints(transactions);
  return { source: resolved, transactions, skipped };
}
