// Automated tests for the parsers/logic. Run with:  node tests/run-tests.mjs
// (or: npm test). Uses the synthetic files in samples/ plus inline fixtures.
// Expected December 2026 totals for the four samples, calculated by hand:
//   Income   = 3200.00 salary + 50.00 Revolut transfer + 41.50 PayPal refund
//              + 73.00 PayPal received (75 - 2 fee)            = 3364.50
//   Expenses = 950 rent + 45.67 REWE + 291.71 TK + 58 BVG + 79.99 Amazon
//              + 32.10 REWE + 49.90 DB + 11.99 Spotify + 8.60 cafe (incl. fee)
//              + 12.99 Netflix + 41.50 PayPal shop (incl. fee) = 1582.45
//   Net      = 1782.05
// PDF samples (December 2026, hand-calculated):
//   Revolut PDF: income 50.00 (transfer from Alex), expenses 111.69
//     (11.99 + 8.60 + 32.10 + 1.00 fee + 58.00), 2 internal (top-up,
//     exchange), Balance column never counted.
//   Advanzia PDF: income 20.00 (refund), expenses 166.49
//     (79.99 + 32.10 + 4.50 Zinsen + 49.90), 1 internal (repayment).
//   Advanzia export PDF (English Date/Counterparty/Description/Category/
//     Amount, signed amounts): income 20.00 (refund), expenses 335.03
//     (45.67 + 8.60 + 25.00 + 120.00 + 79.99 + 30.00 + 5.00 + 3×3.59
//     identical rows + 10.00 on page 2), 3 internal (Einzahlung payment,
//     Revolut funding, PayPal funding), 15 rows total.
//   Internal transfers excluded: 3 Sparkasse (Advanzia bill, Revolut top-up,
//   PayPal funding) + 1 Advanzia payment + 1 Revolut top-up + 1 PayPal
//   bank deposit = 6. Skipped: 1 Revolut PENDING + 1 PayPal Pending +
//   1 PayPal authorization = 3.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  parseCsv, decodeCsvBytes, parseImport, splitDuplicates, summarize,
  parseAmount, parseDate, detectSource, normalizeHeader, csvText,
} from "../js/parsers.js";
import { parseXlsx } from "../js/xlsx.js";
import { categorize } from "../js/categories.js";
import { exportBackup, importBackup } from "../js/store.js";
import { extractPdfPages } from "../js/pdf.js";
import {
  parsePdfImport, detectPdfSource, parseStatementDate,
} from "../js/pdf-statements.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0, failed = 0;
// Record one test as passed or failed.
function check(name, condition, detail = "") {
  if (condition) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.log(`  ✗ ${name} ${detail}`); }
}
// Test that two values are the same.
function eq(name, actual, expected) {
  check(name, actual === expected, `(got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)})`);
}

console.log("Amount parsing");
eq("German thousands", parseAmount("3.200,00"), 3200);
eq("German negative", parseAmount("-45,67"), -45.67);
eq("English thousands", parseAmount("1,234.56"), 1234.56);
eq("trailing minus", parseAmount("12,99-"), -12.99);
eq("euro sign", parseAmount("12,99 €"), 12.99);
eq("number passthrough", parseAmount(-8.5), -8.5);

console.log("Date parsing");
eq("German date", parseDate("01.12.2026"), "2026-12-01");
eq("ISO date", parseDate("2026-12-06 10:00:00"), "2026-12-06");
eq("PayPal US slash date", parseDate("12/07/2026", "MDY"), "2026-12-07");
eq("German slash date", parseDate("07/12/2026", "DMY"), "2026-12-07");
eq("Excel serial", parseDate(46327), "2026-11-01"); // 46327 = 2026-11-01

console.log("Sample imports (all four sources)");
const sampleFiles = {
  sparkasse: "samples/sample-sparkasse.csv",
  advanzia: "samples/sample-advanzia.csv",
  revolut: "samples/sample-revolut.csv",
  paypal: "samples/sample-paypal.csv",
};
let all = [], totalSkipped = 0;
for (const [source, path] of Object.entries(sampleFiles)) {
  const grid = parseCsv(readFileSync(join(root, path), "utf8"));
  eq(`auto-detect ${source}`, detectSource(grid), source);
  const result = parseImport(grid, "auto");
  eq(`${source} resolved`, result.source, source);
  all.push(...result.transactions);
  totalSkipped += result.skipped.length;
}
const summary = summarize(all);
eq("December income", summary.income, 3364.50);
eq("December expenses", summary.expenses, 1582.45);
eq("December net", Math.round((summary.income - summary.expenses) * 100) / 100, 1782.05);
eq("internal transfers excluded", summary.internalCount, 6);
eq("pending/authorization rows skipped", totalSkipped, 3);
eq("date range start", summary.dateFrom, "2026-12-01");
eq("date range end", summary.dateTo, "2026-12-21");

console.log("Categorization");
// Find a sample transaction by part of its description.
const byDesc = (frag) => all.find((t) => t.description.toLowerCase().includes(frag));
eq("salary -> Income", byDesc("gehalt").category, "Income");
eq("rent -> Rent & Housing", byDesc("miete").category, "Rent & Housing");
eq("TK -> Health", byDesc("techniker").category, "Health");
eq("REWE -> Groceries", byDesc("rewe markt").category, "Groceries");
eq("Netflix via PayPal -> Subscriptions", all.find((t) => t.source === "paypal" && t.description.includes("Netflix")).category, "Subscriptions");
eq("Advanzia purchase sign flipped", byDesc("amazon").amount, -79.99);
eq("Revolut fee included", byDesc("cafe beispiel").amount, -8.60);
eq("PayPal fee included (Net)", byDesc("shop beispiel").amount, -41.50);
eq("PayPal refund nets positive", all.filter((t) => t.description.includes("Shop Beispiel"))[1].amount, 41.50);

console.log("Deduplication on re-import");
const existing = all.map((t) => t.fingerprint);
let reimported = [];
for (const path of Object.values(sampleFiles)) {
  const grid = parseCsv(readFileSync(join(root, path), "utf8"));
  reimported.push(...parseImport(grid, "auto").transactions);
}
const split = splitDuplicates(reimported, existing);
eq("re-import adds nothing new", split.fresh.length, 0);
eq("re-import all duplicates", split.duplicates.length, reimported.length);

console.log("German PayPal export");
const germanPaypal = parseCsv([
  "Datum;Name;Typ;Status;Währung;Brutto;Gebühr;Netto;Transaktionscode",
  "05.12.2026;Netflix;Vorgefertigte Zahlung;Abgeschlossen;EUR;-12,99;0,00;-12,99;DE-001",
  "06.12.2026;Bankkonto;Einzahlung von Bankkonto;Abgeschlossen;EUR;100,00;0,00;100,00;DE-002",
  "07.12.2026;Shop;Express-Checkout-Zahlung;Ausstehend;EUR;-20,00;0,00;-20,00;DE-003",
  "08.12.2026;;Währungsumrechnung;Abgeschlossen;EUR;-50,00;0,00;-50,00;DE-004",
].join("\n"));
const deResult = parseImport(germanPaypal, "paypal");
eq("German PayPal counted rows", deResult.transactions.length, 3);
eq("German PayPal skipped pending", deResult.skipped.length, 1);
eq("German PayPal internal (deposit + conversion)",
  deResult.transactions.filter((t) => t.internal).length, 2);
eq("German PayPal expense", summarize(deResult.transactions).expenses, 12.99);

console.log("PayPal Gross-only (no Net column)");
const grossOnly = parseCsv([
  "Date,Name,Type,Status,Currency,Gross,Fee,Transaction ID",
  "12/10/2026,Shop Beispiel,Express Checkout Payment,Completed,EUR,-40.00,-1.50,G-001",
].join("\n"));
eq("Gross - |Fee|", parseImport(grossOnly, "paypal").transactions[0].amount, -41.50);

console.log("German PayPal export without Typ/Status (type in Beschreibung, fee = Entgelt)");
// samples/sample-paypal-de.csv mimics the real 18-column German layout:
// no Typ/Status columns, the transaction type is in Beschreibung, the fee
// column is Entgelt, and Guthaben is the running balance (ignored).
// Hand-calculated: expenses 9.99 + 20.00 + 41.50 (Brutto -40.00 minus
// Entgelt 1.50, Netto empty) = 71.49; internal 3 (Einzahlung, Abbuchung
// auf Bankkonto, Währungsumrechnung); skipped 3 (Autorisierung,
// Vormerkung, Einbehaltung).
const deNoType = parseImport(
  parseCsv(readFileSync(join(root, "samples/sample-paypal-de.csv"), "utf8")), "auto");
eq("German no-Typ PayPal auto-detect", deNoType.source, "paypal");
eq("German no-Typ PayPal counted rows", deNoType.transactions.length, 6);
eq("German no-Typ PayPal skipped authorizations/holds", deNoType.skipped.length, 3);
eq("German no-Typ PayPal internal (Einzahlung/Abbuchung/Umrechnung)",
  deNoType.transactions.filter((t) => t.internal).length, 3);
eq("German no-Typ PayPal expenses (Guthaben ignored)",
  summarize(deNoType.transactions).expenses, 71.49);
eq("German no-Typ PayPal income", summarize(deNoType.transactions).income, 0);
check("German no-Typ PayPal description is Name-first",
  deNoType.transactions[0].description === "Handy Beispiel — Handyzahlung",
  `(got ${JSON.stringify(deNoType.transactions[0].description)})`);
eq("German no-Typ PayPal Brutto - |Entgelt| when Netto missing",
  deNoType.transactions.find((t) => t.externalId === "DE-SAMPLE-008").amount, -41.50);
const deNoTypeSplit = splitDuplicates(
  deNoType.transactions, deNoType.transactions.map((t) => t.fingerprint));
eq("German no-Typ PayPal re-import adds nothing new", deNoTypeSplit.fresh.length, 0);
eq("German no-Typ PayPal re-import all duplicates",
  deNoTypeSplit.duplicates.length, deNoType.transactions.length);

console.log("Interest categorization (sign-aware)");
eq("positive Interest -> Income", categorize("Interest", 0.42), "Income");
eq("positive Zinsen -> Income", categorize("Habenzinsen", 1.23), "Income");
eq("negative Zinsen -> Fees", categorize("Zinsen", -4.50), "Fees");
eq("negative interest charged -> Fees", categorize("Interest charged", -2.00), "Fees");

console.log("Excel (.xlsx) import");
const xlsxBuffer = readFileSync(join(root, "samples/sample-revolut.xlsx"));
const xlsxGrid = await parseXlsx(xlsxBuffer.buffer.slice(
  xlsxBuffer.byteOffset, xlsxBuffer.byteOffset + xlsxBuffer.byteLength));
const xlsxResult = parseImport(xlsxGrid, "auto");
eq("xlsx auto-detect revolut", xlsxResult.source, "revolut");
eq("xlsx rows parsed", xlsxResult.transactions.length, 2);
eq("xlsx top-up internal", xlsxResult.transactions[0].internal, true);
eq("xlsx Spotify amount", xlsxResult.transactions[1].amount, -11.99);
eq("xlsx date cell parsed", xlsxResult.transactions[1].date, "2026-12-12");

console.log("Taught merchant rules");
const taught = parseImport(
  parseCsv(readFileSync(join(root, sampleFiles.sparkasse), "utf8")),
  "sparkasse",
  { "hausverwaltung beispiel": "Other" }
);
eq("merchant rule wins", taught.transactions.find((t) => t.description.includes("Miete")).category, "Other");

console.log("Sparkasse CAMT CSV (transliterated headers, Windows-1252)");
// samples/sample-sparkasse-camt.csv mimics the real 18-column CAMT export:
// ASCII-transliterated headers (Beguenstigter/Waehrung/…), DD.MM.YY dates,
// signed German amounts, empty Kategorie, Windows-1252 bytes with real
// umlauts in descriptions. Hand-calculated: income 3200 + 20 = 3220.00,
// expenses 950 + 45.67 + 291.71 + 7.90 + 2.50 = 1297.78, internal 5
// (Advanzia bill, Revolut top-up, PayPal funding, Übertrag credit,
// Umbuchung debit).
eq("transliterated header folds to umlaut form",
  normalizeHeader("Beguenstigter/Zahlungspflichtiger"),
  normalizeHeader("Begünstigter/Zahlungspflichtiger"));
eq("Waehrung folds to Wahrung form", normalizeHeader("Waehrung"), normalizeHeader("Währung"));
const camtBytes = readFileSync(join(root, "samples/sample-sparkasse-camt.csv"));
const camtText = decodeCsvBytes(camtBytes);
check("windows-1252 umlauts survive decoding", camtText.includes("für die Küche"));
check("no replacement characters after decoding", !camtText.includes("\uFFFD"));
eq("utf-8 bytes still decode as utf-8",
  decodeCsvBytes(new TextEncoder().encode("Begünstigter;Betrag")), "Begünstigter;Betrag");
const camtGrid = parseCsv(camtText);
eq("camt auto-detect sparkasse", detectSource(camtGrid), "sparkasse");
const camt = parseImport(camtGrid, "auto");
eq("camt resolved source", camt.source, "sparkasse");
eq("camt rows", camt.transactions.length, 12);
const camtSummary = summarize(camt.transactions);
eq("camt income (Übertrag credit is NOT income)", camtSummary.income, 3220.00);
eq("camt expenses", camtSummary.expenses, 1297.78);
eq("camt internal (Advanzia/Revolut/PayPal/Übertrag/Umbuchung)",
  camtSummary.internalCount, 5);
eq("camt date range start (DD.MM.YY)", camtSummary.dateFrom, "2026-12-01");
eq("camt date range end", camtSummary.dateTo, "2026-12-13");
// Find a Sparkasse CAMT transaction by part of its description.
const camtTx = (frag) => camt.transactions.find((t) => t.description.includes(frag));
check("camt payee column is in the description",
  camt.transactions.every((t) => t.description.length > 0) &&
  camtTx("Hausverwaltung Beispiel").description.includes("Miete"));
eq("camt Advanzia payee-only row internal", camtTx("Advanzia Bank").internal, true);
eq("camt Revolut payee-only row internal", camtTx("Revolut").internal, true);
eq("camt PayPal funding row internal", camtTx("PayPal Europe").internal, true);
const uebertrag = camt.transactions.find((t) => t.amount === 1000);
eq("camt UEBERTRAG credit internal", uebertrag.internal, true);
check("camt UEBERTRAG Buchungstext visible in description",
  uebertrag.description.includes("UEBERTRAG"));
eq("camt Umbuchung debit internal",
  camt.transactions.find((t) => t.amount === -500).internal, true);
eq("camt ABSCHLUSS -> Fees",
  camt.transactions.find((t) => t.amount === -7.90).category, "Fees");
eq("camt ENTGELTABSCHLUSS -> Fees",
  camt.transactions.find((t) => t.amount === -2.50).category, "Fees");
eq("camt umlaut description intact, categorized via payee",
  camtTx("für die Küche").category, "Groceries");
eq("camt no uncategorized rows",
  camt.transactions.filter((t) => t.category === "Uncategorized").length, 0);
check("camt no replacement characters in descriptions",
  !camt.transactions.some((t) => t.description.includes("\uFFFD")));
const camtAgain = parseImport(parseCsv(decodeCsvBytes(camtBytes)), "auto");
const camtSplit = splitDuplicates(camtAgain.transactions,
  camt.transactions.map((t) => t.fingerprint));
eq("camt re-import adds nothing new", camtSplit.fresh.length, 0);
eq("camt re-import all duplicates", camtSplit.duplicates.length, 12);


console.log("PDF statement dates");
eq("Revolut EN date", parseStatementDate("1 Dec 2026"), "2026-12-01");
eq("Revolut US date", parseStatementDate("Dec 1, 2026"), "2026-12-01");
eq("German date", parseStatementDate("01.12.2026"), "2026-12-01");
eq("German month name", parseStatementDate("1. Dez 2026"), "2026-12-01");
eq("date without year uses fallback", parseStatementDate("01.12.", 2026), "2026-12-01");
eq("not a date", parseStatementDate("Spotify"), null);

// Read one of the sample PDF files.
async function parseSamplePdf(path) {
  const buf = readFileSync(join(root, path));
  const pages = await extractPdfPages(
    buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
  return { pages, result: parsePdfImport(pages, "auto") };
}

console.log("Revolut PDF sample");
const revolutPdf = await parseSamplePdf("samples/sample-revolut.pdf");
eq("revolut pdf auto-detect", detectPdfSource(revolutPdf.pages), "revolut");
eq("revolut pdf rows", revolutPdf.result.transactions.length, 8);
const revPdfSummary = summarize(revolutPdf.result.transactions);
eq("revolut pdf income", revPdfSummary.income, 50.00);
eq("revolut pdf expenses (balance column not counted)", revPdfSummary.expenses, 111.69);
eq("revolut pdf internal (top-up + exchange)", revPdfSummary.internalCount, 2);
check("revolut pdf no balance value became a transaction",
  !revolutPdf.result.transactions.some((t) =>
    [488.01, 479.41, 529.41, 429.41, 397.31, 396.31, 338.31].includes(Math.abs(t.amount))));
eq("revolut pdf top-up internal",
  revolutPdf.result.transactions.find((t) => t.description.includes("Top-up")).internal, true);
eq("revolut pdf summary lines skipped",
  revolutPdf.result.skipped.filter((x) => x.reason === "summary line").length, 3);
eq("revolut pdf second page row parsed",
  revolutPdf.result.transactions.find((t) => t.description.includes("BVG")).amount, -58.00);

console.log("Advanzia PDF sample");
const advanziaPdf = await parseSamplePdf("samples/sample-advanzia.pdf");
eq("advanzia pdf auto-detect", detectPdfSource(advanziaPdf.pages), "advanzia");
eq("advanzia pdf rows", advanziaPdf.result.transactions.length, 6);
const advPdfSummary = summarize(advanziaPdf.result.transactions);
eq("advanzia pdf income (refund)", advPdfSummary.income, 20.00);
eq("advanzia pdf expenses", advPdfSummary.expenses, 166.49);
eq("advanzia pdf internal (repayment)", advPdfSummary.internalCount, 1);
eq("advanzia pdf purchase is expense",
  advanziaPdf.result.transactions.find((t) => t.description === "AMAZON.DE").amount, -79.99);
eq("advanzia pdf Zinsen -> Fees",
  advanziaPdf.result.transactions.find((t) => t.description === "Zinsen").category, "Fees");
eq("advanzia pdf repayment internal, not income",
  advanziaPdf.result.transactions.find((t) => t.description.includes("Zahlungseingang")).internal, true);
eq("advanzia pdf summary lines skipped (Saldo/Kreditrahmen/Gesamt/Mindest)",
  advanziaPdf.result.skipped.filter((x) => x.reason === "summary line").length, 5);
eq("advanzia pdf second page without header parsed",
  advanziaPdf.result.transactions.find((t) => t.description.includes("DB BAHN")).amount, -49.90);

// Positioned-text fixture helpers (also used by the layout fixtures below).
// Make a fake piece of PDF text at a position.
const item = (str, x, y, width = str.length * 5.5) =>
  ({ str, x, y, width, height: 10 });
// Make fake PDF text that ends at a position.
const rightItem = (str, xEnd, y) => item(str, xEnd - str.length * 5.5, y);

console.log("Advanzia export PDF sample (English signed-amount layout)");
const advanziaExportPdf = await parseSamplePdf("samples/sample-advanzia-export.pdf");
eq("advanzia export pdf auto-detect (not revolut, despite Revolut funding row)",
  detectPdfSource(advanziaExportPdf.pages), "advanzia");
eq("advanzia export pdf resolved source", advanziaExportPdf.result.source, "advanzia");
eq("advanzia export pdf rows (incl. 3 identical + page 2)",
  advanziaExportPdf.result.transactions.length, 15);
const advExportSummary = summarize(advanziaExportPdf.result.transactions);
eq("advanzia export pdf income (refund, signs not flipped)", advExportSummary.income, 20.00);
eq("advanzia export pdf expenses", advExportSummary.expenses, 335.03);
eq("advanzia export pdf internal (Einzahlung + Revolut + PayPal funding)",
  advExportSummary.internalCount, 3);
eq("advanzia export pdf date range start", advExportSummary.dateFrom, "2026-12-02");
eq("advanzia export pdf date range end", advExportSummary.dateTo, "2026-12-14");
// Find a transaction in the Advanzia export sample.
const exportTx = (frag) =>
  advanziaExportPdf.result.transactions.find((t) => t.description.includes(frag));
eq("advanzia export purchase stays negative", exportTx("Markt Beispiel").amount, -45.67);
eq("advanzia export DD.MM.YY date parsed", exportTx("Markt Beispiel").date, "2026-12-02");
eq("advanzia export description has counterparty + description, no category word",
  exportTx("Markt Beispiel").description, "Markt Beispiel Purchase");
check("advanzia export no category word glued to any description",
  !advanziaExportPdf.result.transactions.some((t) =>
    /\b(grocery|healthcare|dining|travel|shopping|business|miscellaneous|payment)\b/i
      .test(t.description)));
eq("bank category grocery -> Groceries (hint)", exportTx("Markt Beispiel").category, "Groceries");
eq("bank category healthcare -> Health (hint)", exportTx("Praxis Beispiel").category, "Health");
eq("bank category dining -> Eating Out", exportTx("Cafe Beispiel").category, "Eating Out");
eq("bank category travel -> Travel", exportTx("Hotel Beispiel").category, "Travel");
eq("bank category shopping -> Shopping (hint)", exportTx("Laden Beispiel").category, "Shopping");
eq("bank category business -> Other", exportTx("Buero Beispiel").category, "Other");
eq("bank category miscellaneous -> Other", exportTx("Sonstiges Beispiel").category, "Other");
const exportRefund = advanziaExportPdf.result.transactions
  .find((t) => t.description.includes("Refund"));
eq("advanzia export refund positive", exportRefund.amount, 20.00);
eq("advanzia export refund category from bank hint", exportRefund.category, "Shopping");
eq("Einzahlung payment row internal, not income", exportTx("Einzahlung").internal, true);
eq("Einzahlung amount kept positive", exportTx("Einzahlung").amount, 300.00);
eq("Revolut funding row internal", exportTx("Revolut**").internal, true);
eq("PayPal funding row internal", exportTx("PayPal_").internal, true);
const identicalRows = advanziaExportPdf.result.transactions
  .filter((t) => t.description.includes("Kiosk Beispiel"));
eq("three identical rows all kept on first import", identicalRows.length, 3);
eq("identical rows get distinct fingerprints",
  new Set(identicalRows.map((t) => t.fingerprint)).size, 3);
eq("advanzia export page 2 row parsed after repeated header",
  advanziaExportPdf.result.transactions
    .filter((t) => t.description.includes("Markt Beispiel"))[1].amount, -10.00);

console.log("Advanzia export: keyword rule beats bank-category hint (fixture)");
const hintFixturePages = [{ page: 1, width: 595, height: 842, items: [
  item("Hello Beispiel,", 20, 790),
  item("Exported date range: December 1, 2026 - December 31, 2026", 20, 768),
  item("Date", 20, 730), item("Counterparty", 100, 730),
  item("Description", 200, 730), item("Category", 300, 730),
  item("Amount", 460, 730),
  item("02.12.26", 20, 705), item("AMAZON.DE", 100, 705),
  item("Purchase", 200, 705), item("grocery", 300, 705),
  item("€ -19,99", 460, 705),
]}];
const hintFixture = parsePdfImport(hintFixturePages, "auto");
eq("hint fixture auto-detect advanzia", hintFixture.source, "advanzia");
eq("keyword rule (amazon -> Shopping) wins over grocery hint",
  hintFixture.transactions[0].category, "Shopping");
eq("hint fixture signed amount kept", hintFixture.transactions[0].amount, -19.99);

console.log("PDF re-import deduplication");
for (const [name, parsed] of [["revolut", revolutPdf], ["advanzia", advanziaPdf],
                              ["advanzia export", advanziaExportPdf]]) {
  const again = parsePdfImport(parsed.pages, "auto");
  const splitPdf = splitDuplicates(again.transactions,
    parsed.result.transactions.map((t) => t.fingerprint));
  eq(`${name} pdf re-import adds nothing new`, splitPdf.fresh.length, 0);
  eq(`${name} pdf re-import all duplicates`,
    splitPdf.duplicates.length, again.transactions.length);
}

// Positioned-text fixtures for layouts the samples do not cover.
console.log("German Revolut PDF layout (fixture)");
const germanRevolutPages = [{ page: 1, width: 595, height: 842, items: [
  item("Datum", 40, 800), item("Beschreibung", 120, 800),
  rightItem("Geldausgang", 400, 800), rightItem("Geldeingang", 470, 800),
  rightItem("Saldo", 545, 800),
  item("01.12.2026", 40, 770), item("Aufladung von Sparkasse", 120, 770),
  rightItem("1.000,00", 470, 770), rightItem("1.000,00", 545, 770),
  item("02.12.2026", 40, 748), item("REWE Markt", 120, 748),
  rightItem("45,67", 400, 748), rightItem("954,33", 545, 748),
  item("03.12.2026", 40, 726), item("Transfer to Alex Beispiel", 120, 726),
  rightItem("20,00", 400, 726), rightItem("934,33", 545, 726),
  item("04.12.2026", 40, 704), item("Gehalt Beispiel GmbH", 120, 704),
  rightItem("2.500,00", 470, 704), rightItem("3.434,33", 545, 704),
]}];
const germanRevolut = parsePdfImport(germanRevolutPages, "revolut");
const germanSummary = summarize(germanRevolut.transactions);
eq("german revolut income", germanSummary.income, 2500.00);
eq("german revolut expenses (Saldo not counted)", germanSummary.expenses, 65.67);
eq("german revolut top-up internal", germanSummary.internalCount, 1);

console.log("Advanzia PDF variants (fixture: two dates, S/H, wrapped line)");
const advanziaVariantPages = [{ page: 1, width: 595, height: 842, items: [
  item("Transaktionsdatum", 40, 800), item("Buchungsdatum", 150, 800),
  item("Beschreibung", 250, 800), rightItem("Betrag", 545, 800),
  item("03.12.2026", 40, 770), item("04.12.2026", 150, 770),
  item("AMAZON.DE", 250, 770), rightItem("79,99 S", 545, 770),
  item("Berlin", 250, 756),
  item("10.12.2026", 40, 734), item("11.12.2026", 150, 734),
  item("Zahlungseingang", 250, 734), rightItem("300,00 H", 545, 734),
  item("12.12.2026", 40, 712), item("12.12.2026", 150, 712),
  item("Gutschrift Shop Beispiel", 250, 712), rightItem("15,00", 545, 712),
  item("Neuer Saldo", 250, 690), rightItem("123,45", 545, 690),
]}];
const advanziaVariant = parsePdfImport(advanziaVariantPages, "advanzia");
const variantSummary = summarize(advanziaVariant.transactions);
eq("advanzia variant expenses (S = purchase)", variantSummary.expenses, 79.99);
eq("advanzia variant income (positive Gutschrift = refund)", variantSummary.income, 15.00);
eq("advanzia variant internal (H repayment)", variantSummary.internalCount, 1);
check("advanzia variant wrapped description appended, 2nd date not in description",
  advanziaVariant.transactions[0].description === "AMAZON.DE Berlin",
  `(got ${JSON.stringify(advanziaVariant.transactions[0].description)})`);

console.log("PDF errors are clear, not silent");
let zeroError = "";
try {
  parsePdfImport([{ page: 1, width: 595, height: 842,
    items: [item("Hello", 40, 800)] }], "revolut");
} catch (err) { zeroError = err.message; }
check("zero-transaction PDF throws", /No transactions found/.test(zeroError), zeroError);
let sparkasseError = "";
try { parsePdfImport(revolutPdf.pages, "sparkasse"); }
catch (err) { sparkasseError = err.message; }
check("Sparkasse PDF explains CSV/XLSX instead",
  /PDF import is supported for Advanzia and Revolut/.test(sparkasseError), sparkasseError);

console.log("Security: backup checks and CSV export");
const goodTx = { source: "revolut", date: "2026-12-01", description: "Cafe", amount: -3.5,
  category: "Eating Out", internal: false, fingerprint: "a", importId: "i1" };
const goodImport = { id: "i1", source: "revolut", filename: "a.csv",
  importedAt: "2026-12-02T10:00:00.000Z", count: 1 };
// Check whether a backup holding this transaction and import is accepted.
const loads = (tx, imp) => {
  try {
    importBackup(exportBackup({ transactions: [tx], imports: [imp], merchantRules: {} }));
    return true;
  } catch { return false; }
};
check("valid backup loads", loads(goodTx, goodImport));
check("backup with HTML in count is rejected",
  !loads(goodTx, { ...goodImport, count: "<img src=x onerror=alert(1)>" }));
check("backup with bad date is rejected", !loads({ ...goodTx, date: "<b>" }, goodImport));
check("backup with text amount is rejected", !loads({ ...goodTx, amount: "5" }, goodImport));
eq("formula becomes plain text", csvText("=1+1"), "'=1+1");
eq("leading + is made plain text", csvText("+1+1"), "'+1+1");
eq("leading - is made plain text", csvText("-1+1"), "'-1+1");
eq("leading @ is made plain text", csvText("@SUM(1,1)"), "'@SUM(1,1)");
eq("normal text is unchanged", csvText("REWE Berlin"), "REWE Berlin");

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
