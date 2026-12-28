#!/usr/bin/env python3
"""Generate the fake sample statement PDFs in samples/ (stdlib only).

These mimic the layout of real Revolut / Advanzia PDF statements —
positioned text in columns, compressed content streams, summary lines,
headers/footers, a second page — so the PDF import can be tried and
tested without any real bank data. All names and amounts are invented.

Usage:  python3 tools/make-sample-pdfs.py
"""

import zlib
from pathlib import Path

SAMPLES = Path(__file__).resolve().parent.parent / "samples"

# Rough Helvetica character width at 10pt, only used to right-align amounts
# approximately the way a bank statement would.
CHAR_W = 5.2


# Prepare text so it can go inside a PDF.
def esc(text: str) -> bytes:
    raw = text.encode("cp1252")  # WinAnsi: ä ö ü ß € all available
    return raw.replace(b"\\", b"\\\\").replace(b"(", b"\\(").replace(b")", b"\\)")


# Make the PDF command that writes text at a position.
def text_op(x: float, y: float, text: str, size: int = 10, bold: bool = False,
            right_align: bool = False) -> bytes:
    if right_align:
        x = x - len(text) * CHAR_W * size / 10
    font = "F2" if bold else "F1"
    return (b"BT /" + font.encode() + b" " + str(size).encode() +
            b" Tf 1 0 0 1 " + f"{x:.1f} {y:.1f}".encode() +
            b" Tm (" + esc(text) + b") Tj ET\n")


# Put the pages together into a PDF file.
def build_pdf(pages: list[bytes]) -> bytes:
    """Assemble a minimal multi-page PDF with FlateDecode content streams."""
    objects: list[bytes] = []

    # Add one object to the PDF and return its number.
    def add(body: bytes) -> int:
        objects.append(body)
        return len(objects)  # 1-based object number

    # Placeholder order: 1 catalog, 2 pages, 3/4 fonts, then per page
    # (page object, content object). Filled in below.
    page_obj_nums = [5 + 2 * i for i in range(len(pages))]
    kids = " ".join(f"{n} 0 R" for n in page_obj_nums)
    add(b"<< /Type /Catalog /Pages 2 0 R >>")
    add(f"<< /Type /Pages /Kids [{kids}] /Count {len(pages)} >>".encode())
    add(b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica "
        b"/Encoding /WinAnsiEncoding >>")
    add(b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold "
        b"/Encoding /WinAnsiEncoding >>")
    for i, content in enumerate(pages):
        content_num = page_obj_nums[i] + 1
        add(f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] "
            f"/Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> "
            f"/Contents {content_num} 0 R >>".encode())
        stream = zlib.compress(content)
        add(b"<< /Length " + str(len(stream)).encode() +
            b" /Filter /FlateDecode >>\nstream\n" + stream + b"\nendstream")

    out = bytearray(b"%PDF-1.4\n")
    offsets = []
    for num, body in enumerate(objects, start=1):
        offsets.append(len(out))
        out += f"{num} 0 obj\n".encode() + body + b"\nendobj\n"
    xref = len(out)
    out += f"xref\n0 {len(objects) + 1}\n".encode()
    out += b"0000000000 65535 f \n"
    for off in offsets:
        out += f"{off:010d} 00000 n \n".encode()
    out += (f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R >>\n"
            f"startxref\n{xref}\n%%EOF\n").encode()
    return bytes(out)


# Make the fake Revolut statement.
def revolut_sample() -> bytes:
    # Columns: Date x=40, Description x=120, Money out right edge 400,
    # Money in right edge 470, Balance right edge 545.
    rows_p1 = [
        # (date, description, money out, money in, balance)
        ("01 Dec 2026", "Top-up by *1234", "", "€500.00", "€500.00"),
        ("02 Dec 2026", "Spotify", "€11.99", "", "€488.01"),
        ("03 Dec 2026", "Cafe Beispiel", "€8.60", "", "€479.41"),
        ("04 Dec 2026", "Transfer from Alex Beispiel", "", "€50.00", "€529.41"),
        ("05 Dec 2026", "Exchanged to USD", "€100.00", "", "€429.41"),
        ("06 Dec 2026", "REWE Markt", "€32.10", "", "€397.31"),
        ("07 Dec 2026", "FX fee", "€1.00", "", "€396.31"),
    ]
    rows_p2 = [
        ("08 Dec 2026", "BVG Monatskarte", "€58.00", "", "€338.31"),
    ]

    # Draw the table's column titles.
    def header(y: float) -> bytes:
        return b"".join([
            text_op(40, y, "Date", bold=True),
            text_op(120, y, "Description", bold=True),
            text_op(400, y, "Money out", bold=True, right_align=True),
            text_op(470, y, "Money in", bold=True, right_align=True),
            text_op(545, y, "Balance", bold=True, right_align=True),
        ])

    # Draw the table rows.
    def rows(rows, y):
        out = b""
        for date, desc, money_out, money_in, balance in rows:
            out += text_op(40, y, date)
            out += text_op(120, y, desc)
            if money_out:
                out += text_op(400, y, money_out, right_align=True)
            if money_in:
                out += text_op(470, y, money_in, right_align=True)
            out += text_op(545, y, balance, right_align=True)
            y -= 22
        return out

    page1 = b"".join([
        text_op(40, 790, "Revolut", size=16, bold=True),
        text_op(40, 765, "EUR Statement", size=12, bold=True),
        text_op(40, 745, "Generated on 31 Dec 2026"),
        text_op(40, 725, "Account holder: Max Beispiel (fake sample)"),
        text_op(40, 695, "Opening balance", bold=True),
        text_op(545, 695, "€0.00", right_align=True),
        text_op(40, 675, "Closing balance", bold=True),
        text_op(545, 675, "€338.31", right_align=True),
        header(630),
        rows(rows_p1, 605),
        text_op(40, 60, "Page 1 of 2"),
    ])
    page2 = b"".join([
        header(790),
        rows(rows_p2, 765),
        text_op(40, 720, "Total money out", bold=True),
        text_op(400, 720, "€211.69", bold=True, right_align=True),
        text_op(40, 60, "Page 2 of 2"),
    ])
    return build_pdf([page1, page2])


# Make the fake Advanzia statement.
def advanzia_sample() -> bytes:
    # Columns: Buchungsdatum x=40, Beschreibung x=140, Betrag right edge 545.
    rows_p1 = [
        # (date, description, amount as printed: purchases +, credits -)
        ("04.12.2026", "AMAZON.DE", "79,99"),
        ("09.12.2026", "REWE SAGT DANKE", "32,10"),
        ("10.12.2026", "Zinsen", "4,50"),
        ("11.12.2026", "Gutschrift AMAZON.DE", "-20,00"),
        ("15.12.2026", "Zahlungseingang Lastschrift", "-300,00"),
    ]
    rows_p2 = [
        ("16.12.2026", "DB BAHN", "49,90"),
    ]

    # Draw the table rows.
    def rows(rows, y):
        out = b""
        for date, desc, amount in rows:
            out += text_op(40, y, date)
            out += text_op(140, y, desc)
            out += text_op(545, y, amount, right_align=True)
            y -= 22
        return out

    page1 = b"".join([
        text_op(40, 790, "Advanzia Bank", size=16, bold=True),
        text_op(40, 765, "Kreditkartenabrechnung Dezember 2026", size=12, bold=True),
        text_op(40, 745, "Karteninhaber: Max Beispiel (fake sample)"),
        text_op(40, 715, "Alter Saldo"),
        text_op(545, 715, "400,00", right_align=True),
        text_op(40, 695, "Kreditrahmen"),
        text_op(545, 695, "5.000,00", right_align=True),
        text_op(40, 650, "Buchungsdatum", bold=True),
        text_op(140, 650, "Beschreibung", bold=True),
        text_op(545, 650, "Betrag", bold=True, right_align=True),
        rows(rows_p1, 625),
        text_op(40, 60, "Seite 1 von 2"),
    ])
    # Second page without a repeated header (column layout carries over).
    page2 = b"".join([
        rows(rows_p2, 790),
        text_op(40, 730, "Neuer Saldo", bold=True),
        text_op(545, 730, "246,49", bold=True, right_align=True),
        text_op(40, 708, "Gesamtbetrag", bold=True),
        text_op(545, 708, "246,49", bold=True, right_align=True),
        text_op(40, 686, "Mindestbetrag"),
        text_op(545, 686, "24,65", right_align=True),
        text_op(40, 60, "Seite 2 von 2"),
    ])
    return build_pdf([page1, page2])


# Make the fake Advanzia export.
def advanzia_export_sample() -> bytes:
    # Advanzia's English transaction export layout:
    # Date x=20, Counterparty x=100, Description x=200, Category x=300,
    # Amount x=460. Signed amounts ("€ -45,67"), DD.MM.YY dates, a bank
    # category word per row, greeting + "Exported date range" + header
    # repeated on every page.
    rows_p1 = [
        # (date, counterparty, description, category, signed amount)
        ("02.12.26", "Markt Beispiel", "Purchase", "grocery", "€ -45,67"),
        ("03.12.26", "Cafe Beispiel", "Purchase", "dining", "€ -8,60"),
        ("04.12.26", "Praxis Beispiel", "Purchase", "healthcare", "€ -25,00"),
        ("05.12.26", "Hotel Beispiel", "Purchase", "travel", "€ -120,00"),
        ("06.12.26", "Laden Beispiel", "Purchase", "shopping", "€ -79,99"),
        ("07.12.26", "Buero Beispiel", "Purchase", "business", "€ -30,00"),
        ("08.12.26", "Sonstiges Beispiel", "Purchase", "miscellaneous", "€ -5,00"),
        ("09.12.26", "Laden Beispiel", "Refund", "shopping", "€ 20,00"),
        ("10.12.26", "Einzahlung", "Repayment", "payment", "€ 300,00"),
        ("11.12.26", "Revolut**1234", "Transfer", "miscellaneous", "€ -100,00"),
        ("12.12.26", "PayPal_Beispiel", "Purchase", "shopping", "€ -12,99"),
        # Three truly identical rows: all must be kept on first import.
        ("13.12.26", "Kiosk Beispiel", "Purchase", "miscellaneous", "€ -3,59"),
        ("13.12.26", "Kiosk Beispiel", "Purchase", "miscellaneous", "€ -3,59"),
        ("13.12.26", "Kiosk Beispiel", "Purchase", "miscellaneous", "€ -3,59"),
    ]
    rows_p2 = [
        ("14.12.26", "Markt Beispiel", "Purchase", "grocery", "€ -10,00"),
    ]

    # Draw one page of the export.
    def page(rows, page_num):
        out = b"".join([
            text_op(20, 790, "Hello Max Beispiel,"),
            text_op(20, 768, "Exported date range: December 1, 2026 - December 31, 2026"),
            text_op(20, 730, "Date", bold=True),
            text_op(100, 730, "Counterparty", bold=True),
            text_op(200, 730, "Description", bold=True),
            text_op(300, 730, "Category", bold=True),
            text_op(460, 730, "Amount", bold=True),
        ])
        y = 705
        for date, counterparty, description, category, amount in rows:
            out += text_op(20, y, date)
            out += text_op(100, y, counterparty)
            out += text_op(200, y, description)
            out += text_op(300, y, category)
            out += text_op(460, y, amount)
            y -= 22
        out += text_op(20, 60, f"Page {page_num} of 2")
        return out

    return build_pdf([page(rows_p1, 1), page(rows_p2, 2)])


if __name__ == "__main__":
    SAMPLES.mkdir(exist_ok=True)
    (SAMPLES / "sample-revolut.pdf").write_bytes(revolut_sample())
    (SAMPLES / "sample-advanzia.pdf").write_bytes(advanzia_sample())
    (SAMPLES / "sample-advanzia-export.pdf").write_bytes(advanzia_export_sample())
    print("Wrote samples/sample-revolut.pdf, samples/sample-advanzia.pdf "
          "and samples/sample-advanzia-export.pdf")
