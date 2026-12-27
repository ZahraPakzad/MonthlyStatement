// ---------------------------------------------------------------------------
// Minimal .xlsx reader — no dependencies, works offline in the browser and
// in Node (for the tests). An .xlsx file is a zip of XML files; we unzip it
// with the browser's built-in DecompressionStream and pull the cell values
// out of the first worksheet.
//
// Returns a grid: an array of rows, each row an array of cell values
// (string | number | Date | null). Date-formatted cells come back as Date
// objects when the workbook marks them as dates; plain numbers stay numbers
// (parsers.js also understands Excel date serial numbers in date columns).
//
// Limitations: only the first worksheet is read; formulas return their last
// calculated value as stored in the file; merged cells keep the value in the
// top-left cell only. That covers bank/card exports, which are flat tables.
// ---------------------------------------------------------------------------

// Unpack one compressed file.
async function inflateRaw(bytes) {
  const stream = new DecompressionStream("deflate-raw");
  const decompressed = new Blob([bytes]).stream().pipeThrough(stream);
  return new Uint8Array(await new Response(decompressed).arrayBuffer());
}

// Parse the zip central directory and return { filename: Uint8Array }.
async function unzip(arrayBuffer) {
  const bytes = new Uint8Array(arrayBuffer);
  const view = new DataView(arrayBuffer);

  // Find the End Of Central Directory record (scan from the end).
  let eocd = -1;
  for (let i = bytes.length - 22; i >= 0 && i >= bytes.length - 22 - 65536; i--) {
    if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("Not a valid .xlsx file (zip directory not found).");

  const count = view.getUint16(eocd + 10, true);
  let offset = view.getUint32(eocd + 16, true);
  const files = {};
  const decoder = new TextDecoder();

  for (let n = 0; n < count; n++) {
    if (view.getUint32(offset, true) !== 0x02014b50) break;
    const method = view.getUint16(offset + 10, true);
    const compressedSize = view.getUint32(offset + 20, true);
    const nameLen = view.getUint16(offset + 28, true);
    const extraLen = view.getUint16(offset + 30, true);
    const commentLen = view.getUint16(offset + 32, true);
    const localOffset = view.getUint32(offset + 42, true);
    const name = decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLen));

    // The local header repeats name/extra lengths; data follows it.
    const localNameLen = view.getUint16(localOffset + 26, true);
    const localExtraLen = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const compressed = bytes.subarray(dataStart, dataStart + compressedSize);

    if (method === 0) files[name] = compressed.slice();
    else if (method === 8) files[name] = await inflateRaw(compressed);
    // Other compression methods are not used by Excel; skip those entries.

    offset += 46 + nameLen + extraLen + commentLen;
  }
  return files;
}

// Turn codes like &amp; back into normal characters.
function decodeXmlEntities(s) {
  return s
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&amp;/g, "&");
}

// All <t>…</t> text runs inside an XML fragment, concatenated.
function textRuns(fragment) {
  let out = "";
  const re = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g;
  let m;
  while ((m = re.exec(fragment)) !== null) out += decodeXmlEntities(m[1]);
  return out;
}

// Read the list of texts that spreadsheet cells point to.
function parseSharedStrings(xml) {
  if (!xml) return [];
  const strings = [];
  const re = /<si>([\s\S]*?)<\/si>/g;
  let m;
  while ((m = re.exec(xml)) !== null) strings.push(textRuns(m[1]));
  return strings;
}

// Which style indexes (s="…") are date formats? Used to turn serial numbers
// into Date objects. Built-in date format ids are 14–22 and 45–47.
function parseDateStyles(xml) {
  const dateStyles = new Set();
  if (!xml) return dateStyles;

  const customFormats = {};
  const numFmtRe = /<numFmt[^>]*numFmtId="(\d+)"[^>]*formatCode="([^"]*)"/g;
  let m;
  while ((m = numFmtRe.exec(xml)) !== null) customFormats[m[1]] = decodeXmlEntities(m[2]);

  const cellXfs = xml.match(/<cellXfs[^>]*>([\s\S]*?)<\/cellXfs>/);
  if (!cellXfs) return dateStyles;
  const xfRe = /<xf[^>]*numFmtId="(\d+)"[^>]*>/g;
  let index = 0;
  while ((m = xfRe.exec(cellXfs[1])) !== null) {
    const fmtId = parseInt(m[1], 10);
    const code = (customFormats[m[1]] || "").toLowerCase();
    const looksLikeDate =
      (fmtId >= 14 && fmtId <= 22) || (fmtId >= 45 && fmtId <= 47) ||
      (/[ymd]/.test(code) && /[-/.]/.test(code) && !/[€$%]/.test(code));
    if (looksLikeDate) dateStyles.add(index);
    index++;
  }
  return dateStyles;
}

// Turn Excel's day number into a date.
export function excelSerialToDate(serial) {
  // Excel's epoch is 1899-12-30 (accounting for its fictional 1900 leap day).
  return new Date(Math.round((serial - 25569) * 86400 * 1000));
}

// Turn a cell name like "C5" into a column number.
function columnIndex(cellRef) {
  const letters = cellRef.match(/^[A-Z]+/)[0];
  let idx = 0;
  for (const ch of letters) idx = idx * 26 + (ch.charCodeAt(0) - 64);
  return idx - 1;
}

// Read the first sheet of an Excel file into rows of cells.
export async function parseXlsx(arrayBuffer) {
  const files = await unzip(arrayBuffer);
  const decoder = new TextDecoder();
  const read = (name) => (files[name] ? decoder.decode(files[name]) : null);

  const sharedStrings = parseSharedStrings(read("xl/sharedStrings.xml"));
  const dateStyles = parseDateStyles(read("xl/styles.xml"));

  // First worksheet: prefer xl/worksheets/sheet1.xml, else any sheet file.
  const sheetName =
    Object.keys(files).filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n)).sort()[0];
  if (!sheetName) throw new Error("No worksheet found in this .xlsx file.");
  const sheetXml = read(sheetName);

  const rows = [];
  const rowRe = /<row[^>]*>([\s\S]*?)<\/row>|<row[^>]*\/>/g;
  let rowMatch;
  while ((rowMatch = rowRe.exec(sheetXml)) !== null) {
    const rowXml = rowMatch[1] || "";
    const cells = [];
    const cellRe = /<c\s+([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
    let cellMatch;
    let nextCol = 0;
    while ((cellMatch = cellRe.exec(rowXml)) !== null) {
      const attrs = cellMatch[1];
      const inner = cellMatch[2] || "";
      const ref = (attrs.match(/r="([A-Z]+\d+)"/) || [])[1];
      const col = ref ? columnIndex(ref) : nextCol;
      nextCol = col + 1;
      const type = (attrs.match(/t="([^"]+)"/) || [])[1];
      const style = (attrs.match(/s="(\d+)"/) || [])[1];
      const valueMatch = inner.match(/<v>([\s\S]*?)<\/v>/);

      let value = null;
      if (type === "s" && valueMatch) {
        value = sharedStrings[parseInt(valueMatch[1], 10)] ?? null;
      } else if (type === "inlineStr") {
        value = textRuns(inner);
      } else if (type === "str" && valueMatch) {
        value = decodeXmlEntities(valueMatch[1]);
      } else if (type === "b" && valueMatch) {
        value = valueMatch[1] === "1";
      } else if (valueMatch) {
        const num = parseFloat(valueMatch[1]);
        value = Number.isNaN(num) ? null : num;
        if (value !== null && style !== undefined && dateStyles.has(parseInt(style, 10))) {
          value = excelSerialToDate(value);
        }
      }
      cells[col] = value;
    }
    // Densify sparse rows.
    for (let i = 0; i < cells.length; i++) if (cells[i] === undefined) cells[i] = null;
    rows.push(cells);
  }
  return rows;
}
