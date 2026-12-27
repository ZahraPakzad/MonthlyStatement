// ---------------------------------------------------------------------------
// PDF text extraction with positions, using the vendored pdf.js
// (vendor/pdfjs/, Apache-2.0 — see vendor/pdfjs/README.md).
//
// extractPdfPages(arrayBuffer) resolves to:
//   [ { page: 1, width, height,
//       items: [ { str, x, y, width, height }, … ] }, … ]
//
// Coordinates are PDF points with the origin at the bottom-left of the
// page: x grows to the right, y grows upwards (so a larger y is higher
// on the page). js/pdf-statements.js turns these positioned items into
// transactions; keeping extraction separate means the statement logic can
// be tested with plain item fixtures.
//
// Everything runs locally: pdf.js parses the file in a web worker served
// from this same folder. No network calls, no data leaves the computer.
// ---------------------------------------------------------------------------

import * as pdfjs from "../vendor/pdfjs/pdf.min.mjs";

pdfjs.GlobalWorkerOptions.workerSrc =
  new URL("../vendor/pdfjs/pdf.worker.min.mjs", import.meta.url).href;

// Get the text, and where it sits, from every page of a PDF.
export async function extractPdfPages(arrayBuffer) {
  let doc;
  try {
    doc = await pdfjs.getDocument({
      data: new Uint8Array(arrayBuffer),
      isEvalSupported: false, // never eval anything from the PDF
      disableFontFace: true,  // we only need text, not rendering
    }).promise;
  } catch (err) {
    if (err && err.name === "PasswordException") {
      throw new Error(
        "This PDF is password-protected. Please export an unprotected " +
        "statement PDF (or remove the password) and try again.");
    }
    throw new Error(`Could not read this PDF (${err.message || err}). ` +
      "Is it a valid, unencrypted statement PDF?");
  }

  try {
    const pages = [];
    for (let p = 1; p <= doc.numPages; p++) {
      const page = await doc.getPage(p);
      const viewport = page.getViewport({ scale: 1 });
      const textContent = await page.getTextContent();
      const items = [];
      for (const item of textContent.items) {
        // pdf.js inserts empty/space items to mark gaps; the statement
        // parser works from real text runs and their x positions only.
        if (!item.str || !item.str.trim()) continue;
        items.push({
          str: item.str,
          x: item.transform[4],
          y: item.transform[5],
          width: item.width || 0,
          height: item.height || 0,
        });
      }
      pages.push({ page: p, width: viewport.width, height: viewport.height, items });
    }
    return pages;
  } finally {
    await doc.destroy();
  }
}
