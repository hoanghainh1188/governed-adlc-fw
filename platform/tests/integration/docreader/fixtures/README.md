# docreader test fixtures

Fictional documents written by the X05 spike's generator (`platform/spikes/docreader/corpus/`, task X05 PR 1, design/ADR-M114 §3.1). No client data.

| File | Spike name | What the test checks |
|---|---|---|
| `requirements-ja.docx` | D01 要件定義書 | A vertically merged approver cell is filled on both rows |
| `tables-ja.xlsx` | D03 テーブル定義書 | Three sheets; each table row stays on one line |
| `minutes-ja.pdf` | D06 議事録 | The text layer of a PDF with an embedded Japanese font (IPA font) |
| `slides-ja.pptx` | D07 project slides | The text of slides |
