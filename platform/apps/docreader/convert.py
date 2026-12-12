"""Checks and converts one document (task X05 PR 2, design/ADR-M114 §2). Runs in a child process.

Every refusal is a code with a kind: `unreadable` (corrupt, encrypted, wrong type) or `too_large`
(over a limit). Codes only: never a text, a file name or an exception message.
"""

import io
import logging
import os
import zipfile

FORMATS = ("docx", "xlsx", "pptx", "pdf")

# The member every Office file of that kind has; anything else is not that format.
OOXML_MAIN = {
    "docx": "word/document.xml",
    "xlsx": "xl/workbook.xml",
    "pptx": "ppt/presentation.xml",
}
# An encrypted Office file is an OLE compound file, not a ZIP archive.
OLE_MAGIC = bytes.fromhex("d0cf11e0a1b11ae1")
MIB = 1024 * 1024

_PARSERS: dict = {}


def load_parsers() -> None:
    """Imports WeKnora's four parsers once, in the server, before any request (fork copies them)."""
    # Images, OCR and figure rendering stay off (ADR-M114 §2.2): text only.
    os.environ.setdefault("DOCREADER_PDF_EXTRACT_EMBEDDED_IMAGES", "false")
    os.environ.setdefault("DOCREADER_PDF_RENDER_VECTOR_FIGURES", "false")
    # WeKnora logs file names and sizes at INFO: nothing of a document reaches the log.
    logging.disable(logging.CRITICAL)
    from docreader.parser.docx2_parser import Docx2Parser
    from docreader.parser.excel_parser import ExcelParser
    from docreader.parser.markitdown_parser import MarkitdownParser
    from docreader.parser.pdf_parser import PDFParser

    _PARSERS.update(docx=Docx2Parser, xlsx=ExcelParser, pptx=MarkitdownParser, pdf=PDFParser)


def _refuse(code: str, kind: str) -> dict:
    return {"error": code, "kind": kind}


def check_zip(fmt: str, data: bytes, zip_limits: dict) -> dict | None:
    """The ZIP directory of an Office file, before any parser reads it."""
    if data.startswith(OLE_MAGIC):
        return _refuse("encrypted", "unreadable")
    try:
        archive = zipfile.ZipFile(io.BytesIO(data))
    except (zipfile.BadZipFile, ValueError):
        return _refuse("not_" + fmt, "unreadable")
    with archive:
        entries = archive.infolist()
        if len(entries) > zip_limits["max_entries"]:
            return _refuse("zip_too_many_entries", "too_large")
        total = 0
        for entry in entries:
            if entry.flag_bits & 0x1:
                return _refuse("encrypted", "unreadable")
            total += entry.file_size
            ratio = entry.file_size / max(entry.compress_size, 1)
            if entry.file_size > MIB and ratio > zip_limits["max_ratio"]:
                return _refuse("zip_ratio", "too_large")
        if total > zip_limits["max_unzipped_bytes"]:
            return _refuse("zip_too_large", "too_large")
        if OOXML_MAIN[fmt] not in archive.namelist():
            return _refuse("not_" + fmt, "unreadable")
    return None


def count_workbook(data: bytes) -> tuple[int, int]:
    """Sheets and non-empty rows of a workbook (read-only mode: one row in memory at a time)."""
    from openpyxl import load_workbook

    workbook = load_workbook(io.BytesIO(data), read_only=True, data_only=True)
    try:
        rows = 0
        for sheet in workbook.worksheets:
            for row in sheet.iter_rows(values_only=True):
                if any(cell is not None and cell != "" for cell in row):
                    rows += 1
        return len(workbook.worksheets), rows
    finally:
        workbook.close()


def convert(fmt: str, data: bytes, limits: dict, zip_limits: dict) -> dict:
    """One file → Markdown, or a refusal code."""
    if fmt not in FORMATS:
        return _refuse("unsupported_format", "unreadable")
    if fmt == "pdf":
        if not data.startswith(b"%PDF-"):
            return _refuse("not_pdf", "unreadable")
    else:
        refused = check_zip(fmt, data, zip_limits)
        if refused:
            return refused
    sheets, rows = 0, 0
    if fmt == "xlsx":
        try:
            sheets, rows = count_workbook(data)
        except Exception:  # noqa: BLE001 - a code only
            return _refuse("parse_failed", "unreadable")
        if sheets > limits["max_sheets"]:
            return _refuse("too_many_sheets", "too_large")
        if rows > limits["max_rows"]:
            return _refuse("too_many_rows", "too_large")
    try:
        document = _PARSERS[fmt](file_name="document." + fmt).parse(data)
    except Exception:  # noqa: BLE001 - a code only
        return _refuse("parse_failed", "unreadable")
    markdown = document.content or ""
    if not markdown.strip():
        # A scanned PDF has no text layer; OCR stays off (ADR-M114 §5).
        return _refuse("no_text", "unreadable")
    if len(markdown) > limits["max_chars"]:
        return _refuse("too_many_chars", "too_large")
    return {"markdown": markdown, "chars": len(markdown), "sheets": sheets, "rows": rows}
