# Spike X05: document readers for Office and PDF files

This is a **spike**, not product code. It may be thrown away. The result is
[`design/ADR-M114-document-reader-spike.md`](../../../design/ADR-M114-document-reader-spike.md).
Nothing in `platform/apps` or `platform/packages` may import it.

The repository holds the scripts, the text of the fictional documents, the question set and the numbers only.
The generated files, the readers' Markdown output, the embeddings cache and the full Trivy reports stay in
`$X05_STATE_DIR` (default `$TMPDIR/x05-docreader`), outside the repository. All documents are fictional
(QUESTIONS #761): no client data.

## What it contains

| File | Purpose |
|---|---|
| `corpus/content.py`, `corpus/make_corpus.py`, `corpus/Dockerfile` | The fictional documents (Japanese 要件定義書, 設計書, テーブル定義書, テスト仕様書, 議事録, slides; one English interface specification) written as Word, Excel, PowerPoint and PDF files, plus three large files for time and memory |
| `readers/docreader/` | WeKnora v0.9.1's parsers (pinned commit), trimmed: Word, Excel, PowerPoint and PDF only; `BASE` and `PILLOW` build arguments for the `docreader-trixie` variant |
| `readers/markitdown/`, `readers/docling/extract.py`, `readers/tika-extract.sh` | The other three readers |
| `build.sh` | Builds the throw-away images (never pushed) and writes the corpus |
| `extract.sh` | Runs each reader without a network (Tika on an internal network with its client only); peak memory by `docker stats` |
| `questions.json` | 34 questions (17 Japanese, 17 English) and 14 table rows, written by AI |
| `chunk.mjs` | The platform's chunker (`chunk.ts`), ported as is |
| `eval.mjs` | Facts and table rows found in each reader's text; retrieval with the platform's chunker, bge-m3 and cosine, top 5 |
| `embed-time.mjs` | Time to embed the large files after a reader |
| `scan.sh`, `summarise.mjs` | Trivy 0.74.0 (the CI's version) on the images; summaries into `results/` |
| `results/` | The numbers (JSON). No document text |

## Run it

Needs Docker, Node.js 24, and Ollama on the host with `bge-m3` (never a `:cloud` model).
Never on a machine where the platform's dev stack must keep running: Docling alone needs about 2.5 GB.

```bash
platform/spikes/docreader/build.sh
platform/spikes/docreader/extract.sh
node platform/spikes/docreader/eval.mjs
node platform/spikes/docreader/embed-time.mjs docreader-trixie
platform/spikes/docreader/scan.sh
node platform/spikes/docreader/summarise.mjs
```

To measure a real project's documents later (ADR-M114 §2 item 4): put the anonymised files in
`$X05_STATE_DIR/corpus`, write a new `questions.json` for them, and run the same steps.

Clean up: `docker rmi x05-spike-corpus x05-spike-docreader x05-spike-docreader-trixie x05-spike-markitdown`,
`docker volume rm x05-spike-trivy-cache`, and delete `$X05_STATE_DIR`.
