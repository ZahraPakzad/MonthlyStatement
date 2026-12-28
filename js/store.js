// ---------------------------------------------------------------------------
// Persistence: everything lives in your browser's localStorage on this
// computer. Nothing is sent anywhere. Because localStorage can be cleared
// (browser cleanup, switching browsers), the app offers a JSON backup
// export/import — use it after big imports.
// ---------------------------------------------------------------------------

const STORAGE_KEY = "monthly-expenses-dashboard-v1";

const EMPTY_STATE = {
  transactions: [],   // normalized transactions, each with importId
  imports: [],        // { id, source, filename, importedAt, count }
  merchantRules: {},  // merchant keyword (lowercase) -> category, taught in UI
};

// Read the saved data from the browser, or start empty.
export function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return structuredClone(EMPTY_STATE);
    const parsed = JSON.parse(raw);
    return {
      transactions: Array.isArray(parsed.transactions) ? parsed.transactions : [],
      imports: Array.isArray(parsed.imports) ? parsed.imports : [],
      merchantRules: parsed.merchantRules && typeof parsed.merchantRules === "object"
        ? parsed.merchantRules : {},
    };
  } catch {
    return structuredClone(EMPTY_STATE);
  }
}

// Save the data in the browser.
export function saveState(state) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
}

// Delete all saved data.
export function clearState() {
  localStorage.removeItem(STORAGE_KEY);
  return structuredClone(EMPTY_STATE);
}

// Turn the data into backup file text.
export function exportBackup(state) {
  return JSON.stringify(
    { app: "monthly-expenses-dashboard-local", version: 1, exportedAt: new Date().toISOString(), ...state },
    null, 2
  );
}

// A backup file can be edited by anyone who handles it, so every value is
// checked before the app trusts it.

// Check that a value is a plain object (not a list or empty).
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
// Check that a value is text.
const isText = (v) => typeof v === "string";

// Check that a saved transaction has the right kind of value in each field.
function isValidTransaction(t) {
  return isObject(t) &&
    isText(t.date) && /^\d{3,6}-\d{2}-\d{2}$/.test(t.date) &&
    Number.isFinite(t.amount) &&
    typeof t.internal === "boolean" &&
    [t.source, t.description, t.category, t.fingerprint].every(isText);
}

// Check that a saved import record has the right kind of value in each field.
function isValidImport(i) {
  return isObject(i) &&
    Number.isInteger(i.count) && i.count >= 0 &&
    [i.id, i.source, i.filename, i.importedAt].every(isText);
}

// Read backup file text back into data.
export function importBackup(text) {
  const parsed = JSON.parse(text);
  if (!Array.isArray(parsed?.transactions) || !Array.isArray(parsed.imports)) {
    throw new Error("This does not look like a dashboard backup file.");
  }
  const merchantRules = isObject(parsed.merchantRules) ? parsed.merchantRules : {};
  if (!parsed.transactions.every(isValidTransaction) ||
      !parsed.imports.every(isValidImport) ||
      !Object.values(merchantRules).every(isText)) {
    throw new Error("This backup file is damaged or has been changed. Nothing was loaded.");
  }
  return { transactions: parsed.transactions, imports: parsed.imports, merchantRules };
}
