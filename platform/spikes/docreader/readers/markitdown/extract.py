"""X05 spike: read every file of /in with MarkItDown; write /out/<name>.md and /out/timings.json."""
import json
import time
from pathlib import Path

from markitdown import MarkItDown

md, out, timings = MarkItDown(enable_plugins=False), Path("/out"), {}
for f in sorted(Path("/in").iterdir()):
    t0 = time.perf_counter()
    try:
        text = md.convert(str(f)).text_content
        (out / f"{f.stem}.md").write_text(text, encoding="utf-8")
        timings[f.name] = {"seconds": round(time.perf_counter() - t0, 3), "chars": len(text)}
    except Exception as e:  # recorded, never the document text
        timings[f.name] = {"seconds": round(time.perf_counter() - t0, 3), "error": type(e).__name__}
(out / "timings.json").write_text(json.dumps(timings, indent=2), encoding="utf-8")
