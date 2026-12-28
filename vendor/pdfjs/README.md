# Vendored pdf.js

`pdf.min.mjs` and `pdf.worker.min.mjs` are the **legacy build of
pdfjs-dist 4.10.38** (Mozilla pdf.js), vendored so PDF statement import
works fully offline with no CDN and no npm install. The legacy build is
used because it also runs in Node.js, which the tests in
`tests/run-tests.mjs` rely on.

Licensed under the Apache License 2.0 — see `LICENSE` in this folder.
Source: https://github.com/mozilla/pdf.js

To update: download a newer `pdfjs-dist` release, copy
`legacy/build/pdf.min.mjs`, `legacy/build/pdf.worker.min.mjs` and
`LICENSE` over these files, update the version note above, and re-run
`node tests/run-tests.mjs`.
