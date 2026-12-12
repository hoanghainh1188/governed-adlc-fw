"""X05 spike: read every file of /in with Docling (the library inside the docling-serve CPU image), offline:
models from the image's artifacts path, OCR off. Writes /out/<name>.md and /out/timings.json."""
import json
import os
import time
from pathlib import Path

from docling.datamodel.base_models import InputFormat
from docling.datamodel.pipeline_options import PdfPipelineOptions
from docling.document_converter import DocumentConverter, PdfFormatOption

opts = PdfPipelineOptions(artifacts_path=os.environ.get("DOCLING_SERVE_ARTIFACTS_PATH"), do_ocr=False)
conv = DocumentConverter(format_options={InputFormat.PDF: PdfFormatOption(pipeline_options=opts)})
out, timings = Path("/out"), {}
for f in sorted(Path("/in").iterdir()):
    t0 = time.perf_counter()
    try:
        text = conv.convert(str(f)).document.export_to_markdown()
        (out / f"{f.stem}.md").write_text(text, encoding="utf-8")
        timings[f.name] = {"seconds": round(time.perf_counter() - t0, 3), "chars": len(text)}
    except Exception as e:  # recorded, never the document text
        timings[f.name] = {"seconds": round(time.perf_counter() - t0, 3), "error": type(e).__name__}
(out / "timings.json").write_text(json.dumps(timings, indent=2), encoding="utf-8")
