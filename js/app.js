// ---------------------------------------------------------------------------
// Dashboard UI. Plain DOM, no framework, no network calls.
// State lives in localStorage (see store.js). Import parsing lives in
// parsers.js (CSV/XLSX) and pdf-statements.js (Advanzia/Revolut PDF
// statements, text extracted by pdf.js), category rules in
// categories.js, .xlsx reading in xlsx.js.
// ---------------------------------------------------------------------------

import { CATEGORIES } from "./categories.js";
import { SOURCES, parseCsv, decodeCsvBytes, parseImport, splitDuplicates, summarize, round2, csvText } from "./parsers.js";
import { parseXlsx } from "./xlsx.js";
import { extractPdfPages } from "./pdf.js";
import { parsePdfImport } from "./pdf-statements.js";
import { loadState, saveState, clearState, exportBackup, importBackup } from "./store.js";

let state = loadState();
let selectedMonth = null; // "YYYY-MM"
let pendingImport = null; // { source, filename, fresh, duplicates, skipped }

// Find an element on the page by its id.
const $ = (id) => document.getElementById(id);
const eur = new Intl.NumberFormat("de-DE", { style: "currency", currency: "EUR" });
// Show a number as euros.
const fmt = (n) => eur.format(n);
// Make text safe to put on the page, so it can't run as code.
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// Save the current data in the browser.
function persist() { saveState(state); }

// --- derived data -----------------------------------------------------------

// List every month that has transactions, oldest first.
function months() {
  return [...new Set(state.transactions.map((t) => t.date.slice(0, 7)))].sort();
}
// Get the transactions for one month.
function monthTransactions(month) {
  return state.transactions.filter((t) => t.date.startsWith(month));
}
// Add up income, expenses and what's left, ignoring transfers between your own accounts.
function totals(txs) {
  const counted = txs.filter((t) => !t.internal);
  const income = round2(counted.filter((t) => t.amount > 0).reduce((s, t) => s + t.amount, 0));
  const expenses = round2(counted.filter((t) => t.amount < 0).reduce((s, t) => s - t.amount, 0));
  return { income, expenses, net: round2(income - expenses) };
}
// Get the shop or person's name from a description.
function merchantOf(tx) {
  // First chunk of the description, trimmed — good enough for grouping.
  return tx.description.split(" — ")[0].trim().slice(0, 48) || tx.description;
}

// --- rendering --------------------------------------------------------------

// Redraw the whole page.
function render() {
  const allMonths = months();
  if (!selectedMonth || !allMonths.includes(selectedMonth)) {
    selectedMonth = allMonths[allMonths.length - 1] || null;
  }

  const select = $("month-select");
  select.innerHTML = allMonths.map((m) =>
    `<option value="${esc(m)}" ${m === selectedMonth ? "selected" : ""}>${esc(monthLabel(m))}</option>`).join("");
  $("month-prev").disabled = !selectedMonth || allMonths.indexOf(selectedMonth) === 0;
  $("month-next").disabled = !selectedMonth || allMonths.indexOf(selectedMonth) === allMonths.length - 1;

  const hasData = state.transactions.length > 0;
  $("empty-state").hidden = hasData;
  $("overview").hidden = !hasData;

  if (hasData && selectedMonth) renderOverview(selectedMonth, allMonths);
  renderImportHistory();
  renderTransactions();
}

// Turn "2026-12" into "December 2026".
function monthLabel(yyyyMm) {
  const [y, m] = yyyyMm.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString("en-GB",
    { month: "long", year: "numeric", timeZone: "UTC" });
}

// Draw the totals and charts for one month.
function renderOverview(month, allMonths) {
  const txs = monthTransactions(month);
  const { income, expenses, net } = totals(txs);
  const internal = txs.filter((t) => t.internal);
  $("stat-income").textContent = fmt(income);
  $("stat-expenses").textContent = fmt(expenses);
  const netEl = $("stat-net");
  netEl.textContent = (net >= 0 ? "+" : "") + fmt(net);
  netEl.className = "stat-value " + (net >= 0 ? "income" : "expense");
  $("stat-internal").textContent = `${internal.length} transfer${internal.length === 1 ? "" : "s"}`;

  // Spending by category (expenses only, refunds net inside their category).
  const byCategory = new Map();
  for (const t of txs) {
    if (t.internal || t.category === "Income") continue;
    byCategory.set(t.category, round2((byCategory.get(t.category) || 0) - t.amount));
  }
  const catRows = [...byCategory.entries()].filter(([, v]) => v !== 0)
    .sort((a, b) => b[1] - a[1]);
  const maxCat = Math.max(1, ...catRows.map(([, v]) => Math.abs(v)));
  $("category-chart").innerHTML = catRows.length ? catRows.map(([cat, value]) => `
    <div class="bar-row ${cat === "Uncategorized" ? "uncategorized" : ""}">
      <span>${esc(cat)}</span>
      <div class="bar-track"><div class="bar-fill" style="width:${Math.abs(value) / maxCat * 100}%"></div></div>
      <span class="bar-amount">${fmt(value)}</span>
    </div>`).join("") : `<p class="hint">No spending this month.</p>`;

  // Per-account totals.
  const bySource = new Map();
  for (const t of txs) {
    if (t.internal) continue;
    const cur = bySource.get(t.source) || { income: 0, expenses: 0 };
    if (t.amount > 0) cur.income += t.amount; else cur.expenses -= t.amount;
    bySource.set(t.source, cur);
  }
  $("account-totals").innerHTML = `<div class="mini-list">${[...bySource.entries()].map(([src, v]) => `
    <div class="row"><span>${esc(SOURCES[src] || src)}</span>
    <span class="amount"><span class="positive">+${fmt(round2(v.income))}</span> ·
    <span class="negative">−${fmt(round2(v.expenses))}</span></span></div>`).join("")}</div>`;

  // Top merchants by spending.
  const byMerchant = new Map();
  for (const t of txs) {
    if (t.internal || t.amount >= 0) continue;
    const m = merchantOf(t);
    byMerchant.set(m, round2((byMerchant.get(m) || 0) - t.amount));
  }
  const merchants = [...byMerchant.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);
  $("top-merchants").innerHTML = `<div class="mini-list">${merchants.map(([m, v]) => `
    <div class="row"><span>${esc(m)}</span><span class="amount">${fmt(v)}</span></div>`).join("") ||
    `<p class="hint">—</p>`}</div>`;

  // Biggest single expenses.
  const biggest = txs.filter((t) => !t.internal && t.amount < 0)
    .sort((a, b) => a.amount - b.amount).slice(0, 8);
  $("biggest-expenses").innerHTML = `<div class="mini-list">${biggest.map((t) => `
    <div class="row"><span>${esc(t.date)} · ${esc(merchantOf(t))}</span>
    <span class="amount">${fmt(-t.amount)}</span></div>`).join("") || `<p class="hint">—</p>`}</div>`;

  // Trend across all months.
  const trend = allMonths.map((m) => ({ month: m, ...totals(monthTransactions(m)) }));
  const maxTrend = Math.max(1, ...trend.flatMap((t) => [t.income, t.expenses]));
  $("trend-chart").innerHTML = `<div class="trend">${trend.map((t) => `
    <div class="trend-month" title="${esc(monthLabel(t.month))}: in ${fmt(t.income)}, out ${fmt(t.expenses)}">
      <div class="trend-bars">
        <div class="trend-bar income" style="height:${t.income / maxTrend * 120}px"></div>
        <div class="trend-bar expense" style="height:${t.expenses / maxTrend * 120}px"></div>
      </div>
      <span class="trend-label">${esc(t.month)}</span>
      <span class="trend-net ${t.net >= 0 ? "positive" : "negative"}">${t.net >= 0 ? "+" : ""}${fmt(t.net)}</span>
    </div>`).join("")}</div>
    <p class="hint">Green = income, red = expenses, label = net for the month.</p>`;
}

// Show the list of imported files, each with an undo button.
function renderImportHistory() {
  const el = $("import-history");
  if (!state.imports.length) { el.innerHTML = ""; return; }
  el.innerHTML = `<h3>Imports</h3>` + [...state.imports].reverse().map((imp) => `
    <div class="import-history-item">
      <span><span class="badge">${esc(SOURCES[imp.source] || imp.source)}</span>
        ${esc(imp.filename)} · ${esc(imp.count)} transactions ·
        ${esc(new Date(imp.importedAt).toLocaleString("de-DE"))}</span>
      <button type="button" class="danger" data-undo-import="${esc(imp.id)}">Undo import</button>
    </div>`).join("");
  el.querySelectorAll("[data-undo-import]").forEach((btn) =>
    btn.addEventListener("click", () => undoImport(btn.dataset.undoImport)));
}

// Get the transactions that match the search and filters.
function filteredTransactions() {
  const query = $("tx-search").value.trim().toLowerCase();
  const source = $("tx-source-filter").value;
  const category = $("tx-category-filter").value;
  const showInternal = $("tx-show-internal").checked;
  return state.transactions
    .filter((t) => !selectedMonth || t.date.startsWith(selectedMonth))
    .filter((t) => showInternal || !t.internal)
    .filter((t) => !source || t.source === source)
    .filter((t) => !category || t.category === category)
    .filter((t) => !query || t.description.toLowerCase().includes(query))
    .sort((a, b) => b.date.localeCompare(a.date) || a.description.localeCompare(b.description));
}

// Draw the transactions table.
function renderTransactions() {
  const txs = filteredTransactions();
  $("tx-count").textContent = selectedMonth
    ? `${txs.length} transaction${txs.length === 1 ? "" : "s"} in ${monthLabel(selectedMonth)}`
    : "";
  const categoryOptions = [...CATEGORIES, "Internal Transfer"];
  $("tx-body").innerHTML = txs.map((t) => `
    <tr class="${t.internal ? "internal" : ""}">
      <td>${esc(t.date)}</td>
      <td><span class="badge">${esc(SOURCES[t.source] || t.source)}</span></td>
      <td>${esc(t.description)}</td>
      <td><select data-recategorize="${esc(t.fingerprint)}" aria-label="Category">
        ${categoryOptions.map((c) =>
          `<option value="${esc(c)}" ${c === t.category ? "selected" : ""}>${esc(c)}</option>`).join("")}
      </select></td>
      <td class="num ${t.internal ? "" : t.amount >= 0 ? "positive" : "negative"}">
        ${t.amount >= 0 ? "+" : "−"}${fmt(Math.abs(t.amount))}</td>
    </tr>`).join("");
  $("tx-body").querySelectorAll("[data-recategorize]").forEach((sel) =>
    sel.addEventListener("change", () => recategorize(sel.dataset.recategorize, sel.value)));
}

// --- actions ----------------------------------------------------------------

// Change a transaction's category, and remember the shop if that box is ticked.
function recategorize(fingerprint, category) {
  const tx = state.transactions.find((t) => t.fingerprint === fingerprint);
  if (!tx) return;
  tx.category = category;
  tx.internal = category === "Internal Transfer";

  if ($("tx-teach-rule").checked && !tx.internal) {
    // Remember this merchant for future imports and apply to existing rows
    // from the same merchant that are still Uncategorized or in the old flow.
    const merchant = merchantOf(tx).toLowerCase();
    if (merchant.length >= 3) {
      state.merchantRules[merchant] = category;
      for (const other of state.transactions) {
        if (!other.internal && other.description.toLowerCase().includes(merchant)) {
          other.category = category;
        }
      }
    }
  }
  persist();
  render();
}

// Remove everything that came from one imported file.
function undoImport(importId) {
  const imp = state.imports.find((i) => i.id === importId);
  if (!imp) return;
  if (!confirm(`Remove the ${SOURCES[imp.source] || imp.source} import "${imp.filename}" (${imp.count} transactions)?`)) return;
  state.transactions = state.transactions.filter((t) => t.importId !== importId);
  state.imports = state.imports.filter((i) => i.id !== importId);
  persist();
  render();
}

// Read the chosen file and prepare a preview. Nothing is saved yet.
async function handleImportFile(file) {
  const status = $("import-status");
  status.textContent = `Reading ${file.name}…`;
  try {
    const wantedSource = $("import-source").value;
    let result;
    if (/\.pdf$/i.test(file.name)) {
      // Advanzia and Revolut export PDF statements; they are parsed from
      // positioned text (column layout) entirely on this computer.
      const pages = await extractPdfPages(await file.arrayBuffer());
      result = parsePdfImport(pages, wantedSource, state.merchantRules);
    } else if (/\.xlsx$/i.test(file.name)) {
      const grid = await parseXlsx(await file.arrayBuffer());
      result = parseImport(grid, wantedSource, state.merchantRules);
    } else {
      // Decode bytes ourselves: Sparkasse CSVs are often Windows-1252,
      // which file.text() (UTF-8) would mangle. decodeCsvBytes falls back
      // to Windows-1252 when the bytes aren't valid UTF-8.
      const grid = parseCsv(decodeCsvBytes(await file.arrayBuffer()));
      result = parseImport(grid, wantedSource, state.merchantRules);
    }
    const { source, transactions, skipped } = result;
    if (!transactions.length) {
      throw new Error(
        `No transactions found in ${file.name}. Check that you picked the ` +
        "right source and exported the transaction statement. Nothing was saved.");
    }
    const existing = state.transactions.map((t) => t.fingerprint);
    const { fresh, duplicates } = splitDuplicates(transactions, existing);
    pendingImport = { source, filename: file.name, fresh, duplicates, skipped };
    status.textContent = "";
    renderPreview();
  } catch (err) {
    pendingImport = null;
    status.textContent = "";
    renderPreviewError(file.name, err.message);
  }
}

// Import problems (including a PDF with zero readable transactions) are
// shown in the preview area, so it is obvious nothing was saved.
// Show why a file couldn't be imported.
function renderPreviewError(filename, message) {
  const el = $("import-preview");
  el.hidden = false;
  el.innerHTML = `
    <h3>⚠️ Could not import ${esc(filename)}</h3>
    <p>${esc(message)}</p>
    <div class="preview-actions">
      <button type="button" id="preview-error-close">Close</button>
    </div>`;
  $("preview-error-close").addEventListener("click", () => {
    el.hidden = true;
    el.innerHTML = "";
  });
}

// Show what will be imported, with confirm and cancel buttons.
function renderPreview() {
  const el = $("import-preview");
  if (!pendingImport) { el.hidden = true; el.innerHTML = ""; return; }
  const { source, filename, fresh, duplicates, skipped } = pendingImport;
  const s = summarize(fresh);
  const uncategorized = fresh.filter((t) => t.category === "Uncategorized").length;
  const skippedReasons = [...new Set(skipped.map((x) => x.reason))].join(", ");

  el.hidden = false;
  el.innerHTML = `
    <h3>Preview — ${esc(SOURCES[source] || source)} · ${esc(filename)}</h3>
    <p>
      ${fresh.length} new transactions${s.dateFrom ? ` from ${s.dateFrom} to ${s.dateTo}` : ""} ·
      income <strong class="positive">+${fmt(s.income)}</strong> ·
      expenses <strong class="negative">−${fmt(s.expenses)}</strong><br>
      ${s.internalCount} internal transfer${s.internalCount === 1 ? "" : "s"} excluded from totals ·
      ${duplicates.length} duplicate${duplicates.length === 1 ? "" : "s"} already imported ·
      ${skipped.length} row${skipped.length === 1 ? "" : "s"} skipped${skippedReasons ? ` (${esc(skippedReasons)})` : ""} ·
      ${uncategorized} uncategorized
    </p>
    <p class="hint">Nothing is saved yet. Check the parsed rows below
      (especially for PDF statements), then confirm or cancel.</p>
    ${fresh.length ? `<div class="preview-table-wrap"><table>
      <thead><tr><th>Date</th><th>Description</th><th>Category</th><th class="num">Amount</th></tr></thead>
      <tbody>${fresh.map((t) => `
        <tr class="${t.internal ? "internal" : ""}">
          <td>${esc(t.date)}</td>
          <td>${esc(t.description)}${t.internal ? ' <span class="badge">internal</span>' : ""}</td>
          <td>${esc(t.category)}</td>
          <td class="num ${t.internal ? "" : t.amount >= 0 ? "positive" : "negative"}">
            ${t.amount >= 0 ? "+" : "−"}${fmt(Math.abs(t.amount))}</td>
        </tr>`).join("")}
      </tbody></table></div>` : ""}
    <div class="preview-actions">
      <button type="button" class="primary" id="preview-confirm" ${fresh.length ? "" : "disabled"}>
        Import ${fresh.length} transactions</button>
      <button type="button" id="preview-cancel">Cancel</button>
    </div>`;

  $("preview-confirm").addEventListener("click", confirmImport);
  $("preview-cancel").addEventListener("click", () => {
    pendingImport = null;
    renderPreview();
    $("import-status").textContent = "Import cancelled — nothing was saved.";
  });
}

// Save the previewed transactions.
function confirmImport() {
  if (!pendingImport || !pendingImport.fresh.length) return;
  const importId = `imp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  for (const tx of pendingImport.fresh) tx.importId = importId;
  state.transactions.push(...pendingImport.fresh);
  state.imports.push({
    id: importId,
    source: pendingImport.source,
    filename: pendingImport.filename,
    importedAt: new Date().toISOString(),
    count: pendingImport.fresh.length,
  });
  const importedMonth = pendingImport.fresh.map((t) => t.date.slice(0, 7)).sort().pop();
  pendingImport = null;
  persist();
  selectedMonth = importedMonth || selectedMonth;
  renderPreview();
  render();
  $("import-status").textContent = "✅ Import saved. Tip: export a JSON backup now.";
}

// Make the browser save some text as a file.
function download(filename, text, type = "application/json") {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

// Save the transactions shown on screen as a spreadsheet file.
function exportCsv() {
  const rows = [["date", "source", "description", "category", "amount_eur", "internal"]];
  for (const t of filteredTransactions()) {
    rows.push([t.date, csvText(t.source), csvText(t.description), csvText(t.category),
      t.amount.toFixed(2), t.internal]);
  }
  const csv = rows.map((r) => r.map((v) => `"${String(v).replace(/"/g, '""')}"`).join(",")).join("\n");
  download(`transactions-${selectedMonth || "all"}.csv`, csv, "text/csv");
}

// --- wiring -----------------------------------------------------------------

// Set up buttons and menus when the page opens.
function init() {
  const catFilter = $("tx-category-filter");
  catFilter.innerHTML = `<option value="">All categories</option>` +
    [...CATEGORIES, "Internal Transfer"].map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join("");

  $("input-import-file").addEventListener("change", (e) => {
    const file = e.target.files[0];
    if (file) handleImportFile(file);
    e.target.value = ""; // allow re-selecting the same file
  });
  $("month-select").addEventListener("change", (e) => { selectedMonth = e.target.value; render(); });
  $("month-prev").addEventListener("click", () => stepMonth(-1));
  $("month-next").addEventListener("click", () => stepMonth(1));
  for (const id of ["tx-search", "tx-source-filter", "tx-category-filter", "tx-show-internal"]) {
    $(id).addEventListener("input", renderTransactions);
    $(id).addEventListener("change", renderTransactions);
  }
  $("btn-csv-export").addEventListener("click", exportCsv);
  $("btn-backup-export").addEventListener("click", () =>
    download(`expenses-dashboard-backup-${new Date().toISOString().slice(0, 10)}.json`, exportBackup(state)));
  $("input-backup-import").addEventListener("change", async (e) => {
    const file = e.target.files[0];
    e.target.value = "";
    if (!file) return;
    try {
      const restored = importBackup(await file.text());
      if (!confirm(`Replace current data with the backup (${restored.transactions.length} transactions)?`)) return;
      state = restored;
      selectedMonth = null;
      persist();
      render();
    } catch (err) {
      alert(`Could not import backup: ${err.message}`);
    }
  });
  $("btn-clear").addEventListener("click", () => {
    if (!confirm("Delete ALL transactions, imports and taught rules from this browser? Export a backup first if unsure.")) return;
    state = clearState();
    selectedMonth = null;
    pendingImport = null;
    renderPreview();
    render();
  });

  render();
}

// Go to the previous or next month.
function stepMonth(delta) {
  const all = months();
  const idx = all.indexOf(selectedMonth) + delta;
  if (idx >= 0 && idx < all.length) { selectedMonth = all[idx]; render(); }
}

init();
