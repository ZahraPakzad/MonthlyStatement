# Monthly Expenses Dashboard (local project)

A small web app that combines your **Sparkasse, Advanzia, Revolut and
PayPal** exports into a categorized monthly overview of income and
expenses. Advanzia and Revolut are imported from their **PDF statements**
(Excel/CSV exports of theirs also still work); Sparkasse and PayPal use
Excel/CSV. It runs entirely on your own laptop: no account, no server,
no analytics, no network calls. Your financial data never leaves your
computer. The only bundled library is pdf.js (in `vendor/pdfjs/`,
Apache-2.0) for reading PDF text offline — no CDN, no npm install.

## How to run it

You need Python 3 (preinstalled on macOS and most Linux; on Windows get it
from python.org) — or any other static file server. From this folder:

```bash
cd monthly-expenses-dashboard-local
python3 -m http.server 8000 --bind 127.0.0.1
```

Then open <http://localhost:8000> in your browser. Stop the server with
`Ctrl+C` when you're done. (Opening `index.html` directly as a `file://`
page does **not** work reliably because browsers block ES modules there —
use the local server.)

The `127.0.0.1` part means only this computer can connect. Without it, other
devices on your network could download the files in this folder.

Alternatives if you have Node.js:

```bash
npx serve -l tcp://127.0.0.1:8000 .   # or: npm start  (uses python3, see package.json)
```

## Try it with sample data first

The `samples/` folder contains small **fake** exports for all four sources
(December 2026), including fake PDF statements for Advanzia and Revolut.
Import them one by one via the import panel to see the preview,
categorization and charts. Expected result after importing all four CSV
samples: income €3,364.50, expenses €1,582.45, net +€1,782.05, with 6
internal transfers excluded. The PDF samples are a separate set — try
them on their own (clear data first): `sample-revolut.pdf` gives income
€50.00, expenses €111.69, 2 internal transfers; `sample-advanzia.pdf`
(the German statement layout) gives income €20.00 (a refund), expenses
€166.49, 1 internal transfer (the card repayment);
`sample-advanzia-export.pdf` (the English transaction-export layout)
gives income €20.00, expenses €335.03, 3 internal transfers.
`sample-sparkasse-camt.csv` mimics the real 18-column CAMT export
(transliterated headers, Windows-1252 encoding) and gives income
€3,220.00, expenses €1,297.78, 5 internal transfers on its own. Use
“Clear all data” afterwards to start fresh with your real files.

## Importing your real exports

Download the statement/export from each provider, ideally covering the
same period, then import each file in the dashboard:

- **Advanzia** — the **PDF export** from online banking / the app (menu
  names may differ). Two layouts are understood:
  - The English **transaction export** (`Date | Counterparty |
    Description | Category | Amount`, with an “Exported date range”
    line): amounts are already signed (purchases negative, refunds
    positive), dates are `DD.MM.YY`, and the bank's category word
    (grocery, healthcare, dining, travel, shopping, business,
    miscellaneous) is used as a categorization hint when no keyword
    rule in `js/categories.js` matches. The `Einzahlung` / category
    `payment` repayment row and funding rows to your own Revolut
    (`Revolut**…`) or PayPal (`PayPal_…`) accounts are internal
    transfers, not income/expenses.
  - The German **monthly statement** (Kreditkartenabrechnung):
    purchases print positive and credits negative; the app flips the
    sign automatically. Repayments (Zahlungseingang/Lastschrift/
    Einzahlung) are internal transfers, not income; Zinsen/Gebühren
    count as expenses; summary lines (Saldo, Gesamtbetrag,
    Mindestbetrag, Kreditrahmen) are skipped.
  An Excel/CSV card export works too if you have one.
- **Revolut** — the **PDF account statement** from the app (account →
  statement/documents → generate a statement for the period; menu names
  may differ). English and German layouts both work
  (Date | Description | Money out | Money in | Balance, or
  Datum | Beschreibung | Geldausgang | Geldeingang | Saldo) — the
  Balance/Saldo column is read for orientation only and never counted
  as a transaction. Top-ups and exchanges between your own currency
  pockets are internal transfers. An Excel/CSV export also works; there
  only `COMPLETED` rows count and the separate Fee column is included.
- **Sparkasse** — account → Umsätze → export as **Excel (.xlsx) or CSV**
  (the 18-column “CAMT” CSV works, including its ASCII-transliterated
  headers like `Beguenstigter/Zahlungspflichtiger` and Windows-1252
  encoding — umlauts in descriptions are preserved). German dates
  (`01.12.2026` or `01.12.26`) and amounts (`1.234,56`) are understood.
  `UEBERTRAG`/`UMBUCHUNG` rows between your own accounts count as
  internal transfers, and `ABSCHLUSS`/`ENTGELTABSCHLUSS` rows as fees.
  PDF is not supported for Sparkasse.
- **PayPal** — Activity → download (**CSV**; Excel also works). English
  and German column names both work, including the German layout without
  Typ/Status columns where the transaction type is in `Beschreibung` and
  the fee column is `Entgelt` (the `Guthaben` balance column is ignored).
  Only completed rows count; pending/failed rows and
  authorizations/holds are skipped, refunds net against the purchase,
  and Einzahlung/Abbuchung rows are internal transfers. PDF is not
  supported for PayPal. `samples/sample-paypal-de.csv` mimics that
  German layout and gives expenses €71.49, 3 internal transfers,
  3 skipped authorizations/holds on its own.

Every import shows a **preview first** (date range, income/expenses,
duplicates, skipped rows, internal transfers, and the parsed rows
themselves) and saves nothing until you confirm. For PDF statements,
glance over the preview rows to sanity-check the parsing before
confirming. If a PDF yields no transactions, the preview area shows a
clear error instead of saving nothing silently. Re-importing an overlapping period is safe: duplicates are
detected (PayPal Transaction ID when present, otherwise a fingerprint of
source + date + amount + description) and skipped. Each import can be
undone from the import history.

### Internal transfers (no double-counting)

Money moving between your own accounts is excluded from income/expenses so
each purchase counts once:

- Sparkasse paying the Advanzia card bill
- Übertrag/Umbuchung between your own Sparkasse accounts (either direction)
- Sparkasse/Revolut top-ups, PayPal top-ups and withdrawals
- PayPal funding debits and payouts on Sparkasse/Advanzia/Revolut
  (the purchase itself counts on PayPal)
- Currency conversions (Revolut `EXCHANGE`, PayPal conversions)

Because of this, import **all** sources you use — e.g. a Netflix payment
via PayPal is counted from the PayPal export, while the matching Sparkasse
debit is treated as internal.

## Where your data is stored

In your browser's **localStorage** for `http://localhost:8000`, on this
computer only. Nothing is uploaded anywhere. Two consequences:

- Use the same browser (and the same port) to see your data again.
- localStorage can be wiped by browser cleanup tools, so **export a JSON
  backup** (button at the top) after big imports and keep it somewhere
  safe. “Import backup” restores it; “Clear all data” deletes everything.

## Editing the project

No build step, no dependencies — just HTML/CSS/JS modules:

| File | What it does |
|---|---|
| `index.html` | Page structure |
| `css/styles.css` | Styling (light/dark via system setting) |
| `js/app.js` | Dashboard UI, import flow, charts |
| `js/parsers.js` | CSV/XLSX parsers per source + dedupe/summary logic |
| `js/pdf-statements.js` | Advanzia/Revolut PDF statement parsing (columns, signs, internal transfers) |
| `js/pdf.js` | PDF text extraction with positions (vendored pdf.js) |
| `vendor/pdfjs/` | Bundled pdf.js 4.10.38 (Apache-2.0, see its README/LICENSE) |
| `js/categories.js` | **Category keyword rules — edit these** |
| `js/xlsx.js` | Minimal dependency-free .xlsx reader |
| `tools/make-sample-pdfs.py` | Regenerates the fake sample statement PDFs |
| `js/store.js` | localStorage persistence + backup export/import |
| `samples/` | Fake sample exports |
| `tests/run-tests.mjs` | Automated parser tests |

### Change categorization

Add keywords or whole categories in `js/categories.js` (`CATEGORY_RULES`,
first match wins), then reload the page. Rules apply to **new** imports.
You can also recategorize any transaction in the table; with “Teach
merchant rule” checked, the app remembers that merchant for future
imports and applies it to matching existing transactions.

### Add another source

1. Write a `parseMyBank(grid, merchantRules)` function in `js/parsers.js`
   (copy an existing parser; return `{ transactions, skipped }` with the
   normalized shape documented at the top of the file).
2. Register it in `PARSERS` and `SOURCES`, add a detection rule in
   `detectSource()`, and add an `<option>` in `index.html`.
3. Add a sample file and a test.

### Run the tests

```bash
node tests/run-tests.mjs   # or: npm test
```

The tests import the sample files (CSV, XLSX and the Advanzia/Revolut
PDFs) and check the totals against hand calculation, that the Revolut
Balance column is never counted, internal-transfer exclusion (including
PDF top-ups/exchanges and the Advanzia repayment), deduplication on
re-import, German formats and layouts, PayPal pending/refund handling,
and that a PDF with no readable transactions fails with a clear error.

## Security

- **Local only:** start the server with `--bind 127.0.0.1` so that other
  devices on your network cannot reach the files in this folder.
- **Backups:** every value is checked on import, and a damaged or changed
  file is rejected. Still, only load backups you made yourself.
- **CSV export:** text that a spreadsheet could run as a formula gets a `'`
  in front, so it stays plain text.
- **Scripts:** a Content-Security-Policy in `index.html` only lets the app's
  own script files run.
- **Not encrypted:** data in the browser and in JSON backups is stored as
  plain text. Keep backups somewhere private, and never commit real bank
  statements or backups to git.

## Limitations

- Amounts are treated as EUR; there is no currency conversion. If an
  export contains other currencies, those rows are counted at face value.
- PDF import reads the statement's **text layer** and table columns. It
  needs a real text-based statement PDF: scanned/image PDFs and
  password-protected PDFs are not supported (you'll get a clear error).
  Parsing is layout-based (header row + column positions), so always
  sanity-check the preview rows the first time you import a new
  statement layout; if auto-detection picks the wrong source, select
  Advanzia/Revolut manually. PDF import is available for Advanzia and
  Revolut only — Sparkasse and PayPal use Excel/CSV.
- The .xlsx reader reads the **first worksheet** only and returns stored
  cell values (formulas are not recalculated). Bank exports are flat
  tables, so this is normally fine. Legacy `.xls` is not supported —
  export `.xlsx` or CSV instead.
- Auto-detection of the source is a heuristic based on column names; if it
  guesses wrong, pick the source manually in the import panel.
- Two truly identical purchases (same day, amount and description) in
  *different* overlapping exports can occasionally be deduplicated as one.
  Importing whole months at a time avoids this.
- Unknown money in is categorized as Income; unknown money out lands in
  Uncategorized for you to review.
