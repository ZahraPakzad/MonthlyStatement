// ---------------------------------------------------------------------------
// Import parsers for Sparkasse, Advanzia, Revolut and PayPal exports.
//
// Every parser takes a "grid" (array of rows, each row an array of cells —
// from parseCsv() below or parseXlsx() in xlsx.js) and returns:
//   {
//     transactions: [ normalized transaction, ... ],
//     skipped:      [ { reason, row } ],   // pending rows, authorizations…
//   }
//
// Normalized transaction:
//   {
//     source:      "sparkasse" | "advanzia" | "revolut" | "paypal",
//     date:        "YYYY-MM-DD",
//     description: string,
//     amount:      number,   // signed EUR: + income, - expense, fees included
//     category:    string,   // from categories.js ("Internal Transfer" if internal)
//     internal:    boolean,  // own-account transfer, excluded from totals
//     externalId:  string|null,  // e.g. PayPal Transaction ID
//     fingerprint: string,   // for deduplication (see assignFingerprints)
//   }
//
// PDF statements (Advanzia/Revolut) are parsed in pdf-statements.js from
// positioned text items (pdf.js, see pdf.js) and produce the same shape.
//
// To add a new source: write a parseXxx(grid, merchantRules) function like
// the ones below and register it in PARSERS at the bottom of this file.
// ---------------------------------------------------------------------------

import { categorize, INTERNAL_KEYWORDS } from "./categories.js";
import { excelSerialToDate } from "./xlsx.js";

export const SOURCES = {
  sparkasse: "Sparkasse",
  advanzia: "Advanzia",
  revolut: "Revolut",
  paypal: "PayPal",
};

// --- small helpers ----------------------------------------------------------

// Simplify a column title so different spellings match.
export function normalizeHeader(h) {
  return String(h ?? "")
    .toLowerCase()
    .replace(/ß/g, "ss")
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "") // ä->a, ü->u, …
    // Some exports transliterate umlauts instead ("Beguenstigter",
    // "Waehrung", "Glaeubiger"); fold those spellings onto the same form
    // so one alias list matches either spelling.
    .replace(/ue/g, "u").replace(/ae/g, "a").replace(/oe/g, "o")
    .replace(/[^a-z0-9]/g, "");
}

// Parse an amount that may be a number, "1.234,56", "-45,67", "1,234.56",
// "(12,99)", "12,99-" or "12,99 €". Returns NaN when unparseable.
export function parseAmount(value) {
  if (typeof value === "number") return value;
  if (value === null || value === undefined) return NaN;
  let s = String(value).trim().replace(/[€$£\s]/g, "").replace(/EUR/gi, "");
  if (!s) return NaN;
  let negative = false;
  if (/^\(.*\)$/.test(s)) { negative = true; s = s.slice(1, -1); }
  if (s.endsWith("-")) { negative = true; s = s.slice(0, -1); }
  if (s.startsWith("-")) { negative = true; s = s.slice(1); }
  if (s.startsWith("+")) s = s.slice(1);

  const hasDot = s.includes("."), hasComma = s.includes(",");
  if (hasDot && hasComma) {
    // Whichever separator comes last is the decimal separator.
    if (s.lastIndexOf(",") > s.lastIndexOf(".")) s = s.replace(/\./g, "").replace(",", ".");
    else s = s.replace(/,/g, "");
  } else if (hasComma) {
    s = s.replace(",", ".");
  }
  const num = parseFloat(s);
  return Number.isNaN(num) ? NaN : (negative ? -num : num);
}

// Parse a date cell into "YYYY-MM-DD" (or null).
// Handles Date objects, Excel serial numbers, ISO dates, German DD.MM.YYYY,
// and slash dates. Slash dates are ambiguous: PayPal's English export uses
// MM/DD/YYYY, most German exports use DD/MM/YYYY — pass slashOrder to say
// which one to assume when both numbers could be a month.
export function parseDate(value, slashOrder = "DMY") {
  if (value instanceof Date && !Number.isNaN(value)) return toIsoDate(value);
  if (typeof value === "number" && value > 20000 && value < 90000) {
    return toIsoDate(excelSerialToDate(value));
  }
  if (typeof value !== "string") return null;
  const s = value.trim();
  if (!s) return null;

  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/); // ISO
  if (m) return iso(m[1], m[2], m[3]);

  m = s.match(/^(\d{1,2})\.(\d{1,2})\.(\d{2,4})/); // German DD.MM.YYYY
  if (m) return iso(expandYear(m[3]), m[2], m[1]);

  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})/); // slash date
  if (m) {
    let [, a, b, y] = m;
    if (Number(a) > 12) return iso(expandYear(y), b, a);      // must be DMY
    if (Number(b) > 12) return iso(expandYear(y), a, b);      // must be MDY
    return slashOrder === "MDY" ? iso(expandYear(y), a, b) : iso(expandYear(y), b, a);
  }

  m = s.match(/^(\d{1,2})-(\d{1,2})-(\d{4})/); // DD-MM-YYYY
  if (m) return iso(m[3], m[2], m[1]);

  const parsed = new Date(s);
  return Number.isNaN(parsed) ? null : toIsoDate(parsed);
}

// Turn a two-digit year like "26" into "2026".
function expandYear(y) { return y.length === 2 ? "20" + y : y; }
// Build a YYYY-MM-DD date, or nothing if the month or day is out of range.
function iso(y, mo, d) {
  const dt = new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d)));
  if (dt.getUTCFullYear() !== Number(y) || dt.getUTCMonth() !== Number(mo) - 1) return null;
  return `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}
// Turn a date object into YYYY-MM-DD.
function toIsoDate(d) {
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}

// Round to two decimal places (cents).
export function round2(n) { return Math.round(n * 100) / 100; }

// Put ' in front of text that Excel would run as a formula. Descriptions come
// from other people (e.g. a bank transfer's message), so they can't be trusted.
export function csvText(value) {
  const s = String(value ?? "");
  return /^[=+\-@\t\r\n]/.test(s) ? `'${s}` : s;
}

// --- CSV --------------------------------------------------------------------

// Decode CSV file bytes to text. Most exports are UTF-8, but German banks
// (Sparkasse CAMT CSV in particular) still ship Windows-1252, where ä/ü/ö/ß
// are single bytes that UTF-8 decoding would mangle into replacement
// characters. Try strict UTF-8 first; on invalid sequences (or replacement
// characters) fall back to Windows-1252.
export function decodeCsvBytes(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(view);
    if (!text.includes("\uFFFD")) return text;
  } catch { /* not valid UTF-8 — fall through to Windows-1252 */ }
  return new TextDecoder("windows-1252").decode(view);
}

// Parse CSV text into a grid. Detects ; , or tab delimiters and handles
// quoted fields (including delimiters/newlines inside quotes) and a BOM.
export function parseCsv(text) {
  const clean = text.replace(/^\uFEFF/, "");
  const firstLine = clean.split(/\r?\n/, 1)[0] || "";
  const counts = [";", ",", "\t"].map((d) => [d, firstLine.split(d).length - 1]);
  counts.sort((a, b) => b[1] - a[1]);
  const delimiter = counts[0][1] > 0 ? counts[0][0] : ",";

  const rows = [];
  let row = [], field = "", inQuotes = false;
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += ch;
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field); field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && clean[i + 1] === "\n") i++;
      row.push(field); field = "";
      if (row.some((c) => String(c).trim() !== "")) rows.push(row);
      row = [];
    } else field += ch;
  }
  row.push(field);
  if (row.some((c) => String(c).trim() !== "")) rows.push(row);
  return rows;
}

// --- header mapping ---------------------------------------------------------

// Find the header row (exports sometimes have preamble lines) and map the
// wanted fields to column indexes. `fields` is { fieldName: [aliases…] }
// with aliases already normalized (see normalizeHeader). A row counts as the
// header when it matches at least `minMatches` of the fields.
function findColumns(grid, fields, minMatches = 2) {
  for (let r = 0; r < Math.min(grid.length, 20); r++) {
    const headers = (grid[r] || []).map(normalizeHeader);
    const columns = {};
    for (const [field, aliases] of Object.entries(fields)) {
      // Aliases are in priority order (e.g. Verwendungszweck before Buchungstext).
      // Normalize aliases the same way as headers, so any umlaut spelling
      // ("begünstigter…", "beguenstigter…", "begunstigter…") matches.
      for (const alias of aliases) {
        const idx = headers.indexOf(normalizeHeader(alias));
        if (idx >= 0) { columns[field] = idx; break; }
      }
    }
    if (Object.keys(columns).length >= minMatches) {
      return { headerRow: r, columns };
    }
  }
  return null;
}

// Get one value from a row by field name.
function cell(row, columns, field) {
  const idx = columns[field];
  return idx === undefined ? null : row[idx];
}
// Get one value from a row as trimmed text.
function textCell(row, columns, field) {
  const v = cell(row, columns, field);
  return v === null || v === undefined ? "" : String(v).trim();
}

// Build one transaction in the app's standard shape.
export function makeTransaction(source, date, description, amount, internal, externalId, merchantRules, categoryHint = null) {
  const desc = description.replace(/\s+/g, " ").trim() || "(no description)";
  return {
    source,
    date,
    description: desc,
    amount: round2(amount),
    category: internal ? "Internal Transfer"
      : categorize(desc, amount, merchantRules, categoryHint),
    internal: Boolean(internal),
    externalId: externalId || null,
    fingerprint: null, // filled by assignFingerprints
  };
}

// Check if the text contains any of the words.
export function containsAny(text, keywords) {
  // Normalize umlauts so "Währungsumrechnung" matches "wahrungsumrechnung"
  // and "Überweisung" matches "uberweisung", however the export spells it.
  // Transliterated spellings ("UEBERTRAG", "Ueberweisung") fold to the same
  // form as the umlaut spellings.
  const norm = (s) => s.toLowerCase().replace(/ß/g, "ss")
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/ue/g, "u").replace(/ae/g, "a").replace(/oe/g, "o");
  const t = norm(text);
  return keywords.some((k) => t.includes(norm(k)));
}

// --- Sparkasse --------------------------------------------------------------
// CAMT-style CSV (semicolon-separated, German amounts/dates, often
// Windows-1252 encoded — see decodeCsvBytes):
// Auftragskonto;Buchungstag;Valutadatum;Buchungstext;Verwendungszweck;
// Glaeubiger ID;Mandatsreferenz;…;Beguenstigter/Zahlungspflichtiger;
// Kontonummer/IBAN;BIC (SWIFT-Code);Betrag;Waehrung;Info;Kategorie
// Note the ASCII-transliterated headers (Beguenstigter, Waehrung, …);
// normalizeHeader folds those onto the umlaut spellings. Amounts are
// already signed (money out is negative), dates may be DD.MM.YY.

// Buchungstext values that move money between your own Sparkasse accounts
// (e.g. "UEBERTRAG (GUTSCHR. UEBERW)") — internal in both directions, so a
// positive Übertrag is not income.
const SPARKASSE_OWN_TRANSFER_KEYWORDS = ["übertrag", "uebertrag", "umbuchung"];
// Buchungstext values for account fees/closing charges.
const SPARKASSE_FEE_KEYWORDS = ["entgeltabschluss", "abschluss", "entgelt"];

// Read a Sparkasse export.
export function parseSparkasse(grid, merchantRules = {}) {
  const found = findColumns(grid, {
    date: ["buchungstag", "buchungsdatum", "valutadatum", "datum", "date", "bookingdate"],
    amount: ["betrag", "amount", "umsatz"],
    payee: ["begünstigterzahlungspflichtiger", "begünstigter", "zahlungspflichtiger",
            "empfänger", "auftraggeber", "name", "payee"],
    purpose: ["verwendungszweck", "beschreibung", "description", "purpose"],
    type: ["buchungstext", "umsatzart", "type"],
  });
  if (!found || found.columns.date === undefined || found.columns.amount === undefined) {
    throw new Error("Could not find date/amount columns. Is this a Sparkasse export?");
  }
  const { headerRow, columns } = found;
  const transactions = [], skipped = [];

  for (const row of grid.slice(headerRow + 1)) {
    const date = parseDate(cell(row, columns, "date"));
    const amount = parseAmount(cell(row, columns, "amount"));
    if (!date || Number.isNaN(amount)) {
      if (row.some((c) => String(c ?? "").trim())) skipped.push({ reason: "unreadable row", row });
      continue;
    }
    const payee = textCell(row, columns, "payee");
    const purpose = textCell(row, columns, "purpose");
    const type = textCell(row, columns, "type");
    let description = [payee, purpose].filter(Boolean).join(" — ") || type;
    // Fee/own-transfer rows often have an uninformative payee/purpose; keep
    // the Buchungstext visible so the preview explains the row.
    if (type && !description.toLowerCase().includes(type.toLowerCase()) &&
        containsAny(type, [...SPARKASSE_OWN_TRANSFER_KEYWORDS, ...SPARKASSE_FEE_KEYWORDS])) {
      description = [description, type].filter(Boolean).join(" — ");
    }

    // Internal transfers, detected over payee + purpose + Buchungstext
    // (Advanzia/PayPal/Revolut often appear only in the payee column):
    // paying the Advanzia bill, topping up Revolut, PayPal funding a
    // purchase / paying out to Sparkasse, and Übertrag/Umbuchung between
    // your own accounts. The real purchase (or income) is counted on the
    // other account, so this side is excluded from totals.
    const haystack = [payee, purpose, type].filter(Boolean).join(" ");
    const internal =
      containsAny(type, SPARKASSE_OWN_TRANSFER_KEYWORDS) ||
      containsAny(haystack, INTERNAL_KEYWORDS) ||
      containsAny(haystack, ["paypal", "revolut"]);

    // ABSCHLUSS/ENTGELTABSCHLUSS rows are account fees.
    const categoryHint = containsAny(type, SPARKASSE_FEE_KEYWORDS) ? "Fees" : null;

    transactions.push(makeTransaction(
      "sparkasse", date, description, amount, internal, null, merchantRules, categoryHint));
  }
  return { transactions, skipped };
}

// --- Advanzia ---------------------------------------------------------------
// Card export: purchases are POSITIVE, payments/refunds negative — the
// opposite sign of a bank account, so we flip it. Columns vary; we look for
// Datum/Date, Beschreibung/Händler/Description and Betrag/Amount.

export const ADVANZIA_PAYMENT_KEYWORDS = [
  "einzahlung", "lastschrift", "zahlung erhalten", "zahlungseingang",
  "ausgleich", "payment received", "direct debit", "uberweisung erhalten",
  "überweisung erhalten",
];

// Read an Advanzia card export.
export function parseAdvanzia(grid, merchantRules = {}) {
  const found = findColumns(grid, {
    date: ["datum", "date", "buchungsdatum", "transaktionsdatum", "belegdatum"],
    amount: ["betrag", "amount", "umsatz", "betragineur"],
    description: ["beschreibung", "handler", "haendler", "description", "merchant",
                  "verwendungszweck", "buchungstext", "name"],
    type: ["typ", "type", "art", "umsatzart"],
  });
  if (!found || found.columns.date === undefined || found.columns.amount === undefined) {
    throw new Error("Could not find date/amount columns. Is this an Advanzia export?");
  }
  const { headerRow, columns } = found;
  const transactions = [], skipped = [];

  for (const row of grid.slice(headerRow + 1)) {
    const date = parseDate(cell(row, columns, "date"));
    const rawAmount = parseAmount(cell(row, columns, "amount"));
    if (!date || Number.isNaN(rawAmount)) {
      if (row.some((c) => String(c ?? "").trim())) skipped.push({ reason: "unreadable row", row });
      continue;
    }
    const description = textCell(row, columns, "description") || textCell(row, columns, "type");
    const amount = -rawAmount; // flip: purchases become negative

    // A payment settling the card bill is internal (the purchases already
    // counted). Merchant refunds ("Gutschrift" from a shop) are NOT internal:
    // they net against spending. PayPal funding debits are internal too.
    const internal =
      containsAny(description, ADVANZIA_PAYMENT_KEYWORDS) ||
      containsAny(description, ["paypal"]);

    transactions.push(makeTransaction("advanzia", date, description, amount, internal, null, merchantRules));
  }
  return { transactions, skipped };
}

// --- Revolut ----------------------------------------------------------------
// Columns: Type, Product, Started Date, Completed Date, Description,
// Amount, Fee, Currency, State, Balance. Amounts are signed; the Fee column
// is charged on top, so the real amount is Amount − Fee. Only COMPLETED
// rows count. TOPUP and EXCHANGE rows are internal transfers.

// Read a Revolut export.
export function parseRevolut(grid, merchantRules = {}) {
  const found = findColumns(grid, {
    type: ["type", "typ"],
    started: ["starteddate", "startdatum"],
    completed: ["completeddate", "abschlussdatum", "datum", "date"],
    description: ["description", "beschreibung"],
    amount: ["amount", "betrag"],
    fee: ["fee", "gebuhr", "gebuehr"],
    state: ["state", "status"],
  });
  if (!found || found.columns.amount === undefined ||
      (found.columns.completed === undefined && found.columns.started === undefined)) {
    throw new Error("Could not find date/amount columns. Is this a Revolut export?");
  }
  const { headerRow, columns } = found;
  const transactions = [], skipped = [];

  for (const row of grid.slice(headerRow + 1)) {
    const state = textCell(row, columns, "state").toUpperCase();
    if (state && state !== "COMPLETED" && state !== "ABGESCHLOSSEN") {
      skipped.push({ reason: `state ${state}`, row });
      continue;
    }
    const date = parseDate(cell(row, columns, "completed")) ||
                 parseDate(cell(row, columns, "started"));
    const amount = parseAmount(cell(row, columns, "amount"));
    const fee = parseAmount(cell(row, columns, "fee"));
    if (!date || Number.isNaN(amount)) {
      if (row.some((c) => String(c ?? "").trim())) skipped.push({ reason: "unreadable row", row });
      continue;
    }
    const type = textCell(row, columns, "type").toUpperCase();
    const description = textCell(row, columns, "description") || type;
    const netAmount = amount - (Number.isNaN(fee) ? 0 : Math.abs(fee));

    const internal =
      type === "TOPUP" || type === "EXCHANGE" ||
      containsAny(description, INTERNAL_KEYWORDS) ||
      containsAny(description, ["paypal", "top-up", "top up", "aufladung"]);

    transactions.push(makeTransaction("revolut", date, description, netAmount, internal, null, merchantRules));
  }
  return { transactions, skipped };
}

// --- PayPal -----------------------------------------------------------------
// Columns (English / German): Date/Datum, Name, Type/Typ, Status,
// Currency/Währung, Gross/Brutto, Fee/Gebühr, Net/Netto,
// Transaction ID/Transaktionscode.
// One German layout has no Typ/Status columns at all; there the
// transaction type sits in "Beschreibung" (e.g. "Handyzahlung",
// "Zahlung im Einzugsverfahren mit Zahlungsrechnung", "Einzahlung") and
// the fee column is called "Entgelt". Beschreibung/Description is
// therefore a type-column fallback — in layouts where it is free text,
// matching internal/skip keywords against it is still desirable.
// Net already includes the fee; without Net we compute Gross − |Fee|.
// Only completed rows count; authorizations/holds are skipped (the real
// payment follows as its own row); refunds count as positive amounts and
// net against the original purchase. Top-ups, withdrawals and currency
// conversions are internal transfers.

const PAYPAL_INTERNAL_KEYWORDS = [
  "bank deposit", "deposit to pp", "top up", "top-up", "guthaben aufladen",
  "aufladung", "einzahlung", "withdrawal", "abbuchung", "auszahlung",
  "currency conversion", "wahrungsumrechnung", "waehrungsumrechnung",
  "general withdrawal", "transfer to bank",
  "uberweisung auf bankkonto", "überweisung auf bankkonto",
];
const PAYPAL_SKIP_TYPE_KEYWORDS = [
  "authorization", "autorisierung", "hold", "einbehalt", "memo",
  "pending authorization", "vormerkung", "vorgemerkt",
];
const PAYPAL_OK_STATUS = ["completed", "abgeschlossen", "complete", "erledigt"];

// Read a PayPal export.
export function parsePaypal(grid, merchantRules = {}) {
  const found = findColumns(grid, {
    date: ["date", "datum"],
    name: ["name"],
    type: ["type", "typ", "beschreibung", "description"],
    status: ["status"],
    gross: ["gross", "brutto"],
    fee: ["fee", "gebuhr", "gebuehr", "entgelt"],
    net: ["net", "netto"],
    externalId: ["transactionid", "transaktionscode", "transactioncode"],
  }, 3);
  if (!found || found.columns.date === undefined ||
      (found.columns.net === undefined && found.columns.gross === undefined)) {
    throw new Error("Could not find date/amount columns. Is this a PayPal export?");
  }
  const { headerRow, columns } = found;
  const transactions = [], skipped = [];

  for (const row of grid.slice(headerRow + 1)) {
    const type = textCell(row, columns, "type");
    const status = textCell(row, columns, "status").toLowerCase();
    if (status && !PAYPAL_OK_STATUS.includes(status)) {
      skipped.push({ reason: `status ${status}`, row });
      continue;
    }
    if (containsAny(type, PAYPAL_SKIP_TYPE_KEYWORDS)) {
      skipped.push({ reason: "authorization/hold", row });
      continue;
    }
    // English PayPal dates are MM/DD/YYYY; German ones DD.MM.YYYY (dots are
    // unambiguous in parseDate), so MDY is the right slash assumption here.
    const date = parseDate(cell(row, columns, "date"), "MDY");
    const net = parseAmount(cell(row, columns, "net"));
    const gross = parseAmount(cell(row, columns, "gross"));
    const fee = parseAmount(cell(row, columns, "fee"));
    const amount = !Number.isNaN(net) ? net
      : !Number.isNaN(gross) ? gross - (Number.isNaN(fee) ? 0 : Math.abs(fee))
      : NaN;
    if (!date || Number.isNaN(amount)) {
      if (row.some((c) => String(c ?? "").trim())) skipped.push({ reason: "unreadable row", row });
      continue;
    }
    const name = textCell(row, columns, "name");
    const description = [name, type].filter(Boolean).join(" — ");
    const internal = containsAny(type + " " + name, PAYPAL_INTERNAL_KEYWORDS);
    const externalId = textCell(row, columns, "externalId") || null;

    transactions.push(makeTransaction("paypal", date, description, amount, internal, externalId, merchantRules));
  }
  return { transactions, skipped };
}

// --- deduplication ----------------------------------------------------------

// Give every transaction a stable fingerprint. PayPal rows use their
// Transaction ID. Other rows use source+date+amount+description; identical
// rows inside one file (two coffees, same day, same price) get an occurrence
// suffix so both are kept, while re-importing the same file reproduces the
// same fingerprints and is deduplicated.
export function assignFingerprints(transactions) {
  const seen = new Map();
  for (const tx of transactions) {
    let base;
    if (tx.externalId) {
      base = `${tx.source}:id:${tx.externalId}`;
    } else {
      const desc = tx.description.toLowerCase().replace(/\s+/g, " ").trim();
      base = `${tx.source}:${tx.date}:${tx.amount.toFixed(2)}:${desc}`;
    }
    const occurrence = seen.get(base) || 0;
    seen.set(base, occurrence + 1);
    tx.fingerprint = occurrence === 0 ? base : `${base}#${occurrence + 1}`;
  }
  return transactions;
}

// Split parsed transactions into new ones vs duplicates of already-imported
// fingerprints (including duplicates within the same file).
export function splitDuplicates(transactions, existingFingerprints) {
  const known = new Set(existingFingerprints);
  const fresh = [], duplicates = [];
  for (const tx of transactions) {
    if (known.has(tx.fingerprint)) duplicates.push(tx);
    else { fresh.push(tx); known.add(tx.fingerprint); }
  }
  return { fresh, duplicates };
}

// --- registry + auto-detection ----------------------------------------------

export const PARSERS = {
  sparkasse: parseSparkasse,
  advanzia: parseAdvanzia,
  revolut: parseRevolut,
  paypal: parsePaypal,
};

// Guess the source from the header row. Returns a source key or null.
export function detectSource(grid) {
  for (let r = 0; r < Math.min(grid.length, 20); r++) {
    const headers = (grid[r] || []).map(normalizeHeader);
    const has = (...names) => names.some((n) => headers.includes(normalizeHeader(n)));
    if (has("transactionid", "transaktionscode") || (has("gross", "brutto") && has("net", "netto"))) return "paypal";
    if (has("starteddate") && has("state", "balance")) return "revolut";
    if (has("buchungstag", "verwendungszweck", "auftragskonto",
            "begünstigterzahlungspflichtiger")) return "sparkasse";
    if (has("handler", "haendler") && has("betrag")) return "advanzia";
    // Advanzia's generic Datum/Beschreibung/Betrag layout (Sparkasse and
    // PayPal are already ruled out above). Pick the source manually in the
    // UI if auto-detection ever guesses wrong for a similar file.
    if (has("datum") && has("beschreibung") && has("betrag")) return "advanzia";
  }
  return null;
}

// Parse a grid with the given source ("auto" to detect), assign fingerprints,
// and return { source, transactions, skipped }.
export function parseImport(grid, source, merchantRules = {}) {
  const resolved = source === "auto" ? detectSource(grid) : source;
  if (!resolved || !PARSERS[resolved]) {
    throw new Error("Could not detect the source from the file headers. Please pick the source manually.");
  }
  const { transactions, skipped } = PARSERS[resolved](grid, merchantRules);
  assignFingerprints(transactions);
  return { source: resolved, transactions, skipped };
}

// Summary used by the import preview.
export function summarize(transactions) {
  const counted = transactions.filter((t) => !t.internal);
  const dates = transactions.map((t) => t.date).sort();
  return {
    count: transactions.length,
    internalCount: transactions.length - counted.length,
    income: round2(counted.filter((t) => t.amount > 0).reduce((s, t) => s + t.amount, 0)),
    expenses: round2(counted.filter((t) => t.amount < 0).reduce((s, t) => s - t.amount, 0)),
    dateFrom: dates[0] || null,
    dateTo: dates[dates.length - 1] || null,
  };
}
