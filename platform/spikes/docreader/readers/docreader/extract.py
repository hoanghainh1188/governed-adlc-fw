"""X05 spike: read every file of /in with WeKnora's builtin parsers; write /out/<name>.md and /out/timings.json."""
import json
import time
from pathlib import Path

from docreader.parser.docx2_parser import Docx2Parser
from docreader.parser.excel_parser import ExcelParser
from docreader.parser.markitdown_parser import MarkitdownParser
from docreader.parser.pdf_parser import PDFParser

PARSERS = {"docx": Docx2Parser, "pdf": PDFParser, "xlsx": ExcelParser, "pptx": MarkitdownParser}
out, timings = Path("/out"), {}
for f in sorted(Path("/in").iterdir()):
    t0 = time.perf_counter()
    try:
        doc = PARSERS[f.suffix[1:]](file_name=f.name).parse(f.read_bytes())
        (out / f"{f.stem}.md").write_text(doc.content, encoding="utf-8")
        timings[f.name] = {"seconds": round(time.perf_counter() - t0, 3), "chars": len(doc.content)}
    except Exception as e:  # recorded, never the document text
        timings[f.name] = {"seconds": round(time.perf_counter() - t0, 3), "error": type(e).__name__}
(out / "timings.json").write_text(json.dumps(timings, indent=2), encoding="utf-8")
