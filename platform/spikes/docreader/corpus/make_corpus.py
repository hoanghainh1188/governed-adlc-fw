"""X05 spike (design/ADR-M114): write the fictional documents as Office and PDF files.

Usage (inside the corpus image, see build.sh): python make_corpus.py /out
Writes D01–D08 (the question set) and D90–D92 (large files, for time and memory only).
"""

import sys
from pathlib import Path

from docx import Document
from docx.enum.text import WD_BREAK
from docx.oxml.ns import qn
from openpyxl import Workbook
from openpyxl.styles import Alignment, Font
from pptx import Presentation
from pptx.util import Pt
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import ParagraphStyle
from reportlab.lib.units import mm
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.platypus import PageBreak, Paragraph, SimpleDocTemplate, Spacer, Table, TableStyle

import content as c

FONT = "/usr/share/fonts/opentype/ipafont-gothic/ipag.ttf"
pdfmetrics.registerFont(TTFont("IPAGothic", FONT))
BODY = ParagraphStyle("body", fontName="IPAGothic", fontSize=10.5, leading=16, wordWrap="CJK")
H1 = ParagraphStyle("h1", parent=BODY, fontSize=16, leading=22, spaceAfter=8)
H2 = ParagraphStyle("h2", parent=BODY, fontSize=12.5, leading=18, spaceBefore=8, spaceAfter=4)


def docx_new():
    d = Document()
    style = d.styles["Normal"]
    style.font.name = "MS Mincho"
    style.element.rPr.rFonts.set(qn("w:eastAsia"), "MS Mincho")
    return d


def docx_table(d, rows, merge_rows=None):
    t = d.add_table(rows=len(rows), cols=len(rows[0]))
    t.style = "Table Grid"
    for i, row in enumerate(rows):
        for j, v in enumerate(row):
            t.cell(i, j).text = str(v)
    if merge_rows:
        # vertical merge of columns 1..n-1 over the given data rows (1-based after the header)
        a, b = merge_rows
        for j in (1, 2):
            t.cell(a + 1, j).merge(t.cell(b + 1, j))
            t.cell(a + 1, j).text = str(rows[a + 1][j])
    return t


def docx_meta(d, meta):
    docx_table(d, [("項目" if meta[0][0] != "Document" else "Item", "値" if meta[0][0] != "Document" else "Value"), *meta])


def write_d01(out):
    d = docx_new()
    d.add_heading(c.D01["title"], 0)
    docx_meta(d, c.D01["meta"])
    for heading, paras in c.D01["sections"]:
        d.add_heading(heading, 1)
        if paras:
            for p in paras:
                d.add_paragraph(p)
        elif heading.startswith("4."):
            docx_table(d, c.D01["fr_table"])
        else:
            a = c.D01["approval_table"]
            docx_table(d, [a["header"], *a["rows"]], merge_rows=a["merge_rows"])
            d.add_paragraph(a["note"])
    section = d.sections[0]
    section.header.paragraphs[0].text = "社外秘（架空）　OIS-RD-001"
    section.footer.paragraphs[0].text = "架空商事株式会社"
    d.save(out / "D01.docx")


def write_d02(out):
    d = docx_new()
    d.add_heading(c.D02["title"], 0)
    docx_meta(d, c.D02["meta"])
    tables = {"2.": c.D02["screens"], "3.": c.D02["apis"], "4.": c.D02["errors"]}
    for heading, paras in c.D02["sections"]:
        d.add_heading(heading, 1)
        if paras:
            for p in paras:
                d.add_paragraph(p)
        else:
            docx_table(d, tables[heading[:2]])
    d.save(out / "D02.docx")


def write_d08(out):
    d = Document()
    d.add_heading(c.D08["title"], 0)
    docx_meta(d, c.D08["meta"])
    for heading, paras in c.D08["sections"]:
        d.add_heading(heading, 1)
        for p in paras:
            d.add_paragraph(p)
    d.save(out / "D08.docx")


def write_d03(out):
    wb = Workbook()
    wb.remove(wb.active)
    for name, spec in c.D03["tables"].items():
        ws = wb.create_sheet(name)
        ws["A1"] = f"{c.D03['title']}　{spec['logical']}（{name}）"
        ws["A1"].font = Font(bold=True, size=14)
        ws.merge_cells("A1:G1")
        ws["A2"] = "テーブル名"
        ws["B2"] = name
        ws["C2"] = "論理名"
        ws["D2"] = spec["logical"]
        for i, row in enumerate(spec["columns"]):
            for j, v in enumerate(row):
                ws.cell(row=4 + i, column=1 + j, value=v).alignment = Alignment(wrap_text=True)
    wb.save(out / "D03.xlsx")


def write_d04(out):
    wb = Workbook()
    ws = wb.active
    ws.title = "結合テスト"
    ws["A1"] = c.D04["title"]
    ws.merge_cells("A1:E1")
    for j, v in enumerate(c.D04["header"]):
        ws.cell(row=3, column=1 + j, value=v)
    for i, row in enumerate(c.D04["rows"]):
        for j, v in enumerate(row):
            ws.cell(row=4 + i, column=1 + j, value=v)
    wb.save(out / "D04.xlsx")


def pdf_table(rows):
    t = Table([[Paragraph(str(v), BODY) for v in r] for r in rows], repeatRows=1)
    t.setStyle(TableStyle([("GRID", (0, 0), (-1, -1), 0.5, "#444444"), ("VALIGN", (0, 0), (-1, -1), "TOP")]))
    return t


def write_pdf(path, title, sections, meta=None, table=None, repeat=1):
    story = []
    for n in range(repeat):
        story.append(Paragraph(title if repeat == 1 else f"{title}（第{n + 1}部）", H1))
        if meta:
            story.append(pdf_table([("項目", "値"), *meta]))
            story.append(Spacer(1, 4 * mm))
        for heading, paras in sections:
            story.append(Paragraph(heading, H2))
            for p in paras:
                story.append(Paragraph(p, BODY))
        if table:
            story.append(Spacer(1, 4 * mm))
            story.append(pdf_table(table))
        if repeat > 1:
            story.append(PageBreak())
    SimpleDocTemplate(str(path), pagesize=A4, title=title, author="X05 spike").build(story)


def write_d07(out):
    prs = Presentation()
    for i, (title, bullets) in enumerate(c.D07["slides"]):
        layout = prs.slide_layouts[0 if i == 0 else 1]
        s = prs.slides.add_slide(layout)
        s.shapes.title.text = title
        body = s.placeholders[1].text_frame
        body.text = bullets[0]
        for b in bullets[1:]:
            p = body.add_paragraph()
            p.text = b
            p.font.size = Pt(20)
    prs.save(out / "D07.pptx")


def write_large(out):
    # D90: a long Word document (1,740 paragraphs, 120 tables): D01 and D02 repeated in 60 numbered parts.
    d = docx_new()
    for n in range(60):
        d.add_heading(f"{c.D01['title']}（第{n + 1}部）", 1)
        for heading, paras in c.D01["sections"] + c.D02["sections"]:
            d.add_heading(heading, 2)
            for p in paras or []:
                d.add_paragraph(f"{p}（第{n + 1}部）")
        docx_table(d, c.D01["fr_table"])
        docx_table(d, c.D02["errors"])
        d.add_paragraph().add_run().add_break(WD_BREAK.PAGE)
    d.save(out / "D90.docx")
    # D91: a long PDF (60 pages).
    write_pdf(out / "D91.pdf", c.D05["title"], c.D05["sections"] + c.D06["sections"], table=c.D05["table"], repeat=60)
    # D92: a large workbook (20,000 rows).
    wb = Workbook()
    ws = wb.active
    ws.title = "在庫移動"
    ws.append(("移動ID", "倉庫コード", "移動種別", "商品コード", "数量", "理由コード"))
    kinds = ("allocate", "order_cancel", "ship", "stocktake_adjust")
    for i in range(20000):
        ws.append((i + 1, ("TKY", "OSK", "FKO")[i % 3], kinds[i % 4], f"ABC-{i % 1000:03d}", (i % 17) - 8, f"RSN-0{i % 9 + 1}" if i % 4 == 3 else ""))
    wb.save(out / "D92.xlsx")


def main():
    out = Path(sys.argv[1])
    out.mkdir(parents=True, exist_ok=True)
    write_d01(out)
    write_d02(out)
    write_d03(out)
    write_d04(out)
    write_pdf(out / "D05.pdf", c.D05["title"], c.D05["sections"], table=c.D05["table"])
    write_pdf(out / "D06.pdf", c.D06["title"], c.D06["sections"], meta=c.D06["meta"])
    write_d07(out)
    write_d08(out)
    write_large(out)
    for f in sorted(out.iterdir()):
        print(f.name, f.stat().st_size)


if __name__ == "__main__":
    main()
