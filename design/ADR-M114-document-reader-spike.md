# ADR-M114. Reading Office and PDF documents for the document index: result of the X05 spike

| Item | Value |
|---|---|
| Status | **Accepted** (Harry, 2026-12-12, review of PR 1: the proposals of §2 and §4 as written; QUESTIONS #762–#765) |
| Date | 2026-12-12 |
| Decided by | Harry (QUESTIONS #761, 2026-12-12: run the spike now on fictional documents; do not wait for a real project) |
| Related | D-08 tasks X05, X04, K01; D-02 FR-33, FR-44, NFR-04; D-07 §4; ADR-M59 §5 (the limits for this spike); ADR-M69 (tool register); ADR-M89 (the index of a project's documents); ADR-M113 (uploaded plans); design/QUESTIONS.md #761–#765 |
| Spike code | `platform/spikes/docreader/` (may be thrown away; numbers in `results/`) |

## 1. Context

Task X05 extends the document search of X04 to requirement documents that are not Markdown files in the repository: Office and PDF files, and later wiki pages (Confluence, Google Drive, Backlog). Japanese client projects keep their 要件定義書 (requirements definition) and 設計書 (design documents) in these formats.

K01 (ADR-M59) tested WeKnora on Markdown only. Its §5 says: before X05, run the spike again on documents of this kind, and keep the limits listed there. The D-08 note on X05 asks for a real project's documents. No real project has started yet (X10). Harry decided to run the spike now on **fictional** documents and to measure again when a real project brings its own (QUESTIONS #761).

The question of this spike is narrow: **which document reader turns Office and PDF files into Markdown text for the existing X04 index**, and what that costs. X04 already decided the rest: the store (`knowledge-db`), the chunker, the bge-m3 embeddings through LiteLLM, the tool `search_project_docs`, `knowledge_read` and retention (ADR-M89). WeKnora's own search was already found no better than X04's plain search (ADR-M59 §3.1), so only its document reader is compared here.

## 2. Decision

1. **The reader: WeKnora's document parsers (v0.9.1) in our own trimmed image** on a current Debian base (`docreader-trixie` in the spike). It found every fact, kept every table row, filled merged table cells, used about 175 MiB of memory, read a 60-page PDF in under half a second, and its image had **no CRITICAL vulnerability** with a current base and Pillow, so it passes the CI's Trivy rule. Licence: MIT (WeKnora) over Apache-2.0, MIT and BSD libraries; no AGPL library once EbookLib is left out (QUESTIONS #763).
2. **How it runs** (for X05 PR 2; ADR-M59 §5 adapted): a service `docreader` in the Compose profile `knowledge`; only the worker calls it; never on a run network, a tool's service network or the sandbox's; no egress, no host port; non-root, read-only root file system, memory and CPU limits, a time limit and a size limit per file (documents are untrusted input: an Office file is a ZIP archive). The image is built by the repository from a pinned WeKnora commit, with only the four parsers (Word, Excel, PowerPoint, PDF), and goes through the image rules of R089. It returns Markdown text only; images, OCR and model calls stay off.
3. **Where the text goes**: into the X04 chunker and index unchanged (ADR-M89 §2.1–§2.4). A converted document is one more document of the index version, with a document ID and a content hash; `knowledge_read`, the data class rules for the embedding model, retention and purge apply unchanged.
4. **Measure again** on a real project's anonymised documents before X05 is closed, with the same scripts (`platform/spikes/docreader/`). Fictional documents written by a script are cleaner than real ones (§5).

Harry accepted the proposals of §4 for the sources (#762), when the conversion runs (#764) and the credentials of wiki connectors (#765).

## 3. Results

### 3.1. Method

- **Corpus** (`corpus/content.py`, written by a script, no client data): a fictional order and inventory system of a fictional company. D01 要件定義書 and D02 基本設計書 (Word, with tables, a header and footer, and vertically merged cells), D03 テーブル定義書 and D04 結合テスト仕様書 (Excel, several sheets, merged title cells), D05 非機能要件定義書 and D06 議事録 (PDF with an embedded Japanese font, text layer, tables), D07 project slides (PowerPoint), D08 an interface specification in English (Word). Large files for time and memory only: D90 (Word, 1,740 paragraphs, 120 tables), D91 (PDF, 60 pages), D92 (Excel, 20,000 rows).
- **Readers** (each in its own container with no network; Tika as a server on an internal network with one client): WeKnora docreader v0.9.1 (commit `71c32af`), trimmed: only the Word, Excel, PowerPoint and PDF parsers, no gRPC server, no EbookLib, no OCR, no browser, no textract; as WeKnora ships it (Debian bookworm, Pillow 12.3.0) and on Debian trixie with Pillow 13.0.0. MarkItDown 0.1.10. Docling 2.x inside the `docling-serve-cpu` v1.42.0 image, OCR off, models from the image. Apache Tika 4.3.0.
- **Questions** (`questions.json`): 34 (17 Japanese, 17 English; 17 cross-lingual, because D08 is the only English document), written by AI (Claude) from the documents, so the numbers may be biased. A retrieved chunk is a hit when it comes from a gold document and holds an evidence string (whitespace and Markdown escapes ignored). 14 table rows whose two cells must stay on one line.
- **Search**: X04's own method: the platform's chunker (`chunk.ts`, ported), bge-m3 embeddings (host Ollama), cosine similarity, top 5; chunk size 2000 (the platform's default) and 500.
- **Machine**: developer Mac (Apple M4 Pro, 24 GB RAM, Docker VM 8 GB). Times are indications, not the target server's.

### 3.2. Text and retrieval quality (`results/eval-*.json`)

| Reader | Facts found | Table rows kept | hit@1 / hit@5 / MRR (2000) | hit@1 / hit@5 / MRR (500) | Cross-lingual hit@5 (2000) |
|---|---|---|---|---|---|
| WeKnora docreader (both images: same output) | 34 / 34 | **14 / 14** | 25 / 32 / 0.829 | 24 / 31 / 0.785 | 15 / 17 |
| MarkItDown | 34 / 34 | 12 / 14 | 26 / 33 / 0.847 | 22 / 31 / 0.749 | 16 / 17 |
| Docling | 34 / 34 | **14 / 14** | 26 / 33 / 0.853 | 25 / 31 / 0.805 | 16 / 17 |
| Apache Tika | 34 / 34 | 13 / 14 | 26 / 31 / 0.833 | 26 / 31 / 0.833 | 14 / 17 |

- Every reader keeps every fact. With 34 AI-written questions the retrieval differences (one or two questions) are not significant.
- The real difference is **table structure**. A vertically merged cell (D01: the approver of orders of three million yen or more) is filled by docreader and Docling, and left empty by MarkItDown and Tika: an agent reading that row does not learn who approves. MarkItDown also loses the row structure of PDF tables (D06). docreader writes Excel rows as `A: value, B: value` lines, which keeps each row whole.
- Japanese and English questions score alike; cross-lingual search works with bge-m3, as in K01.
- The question missed by every reader at chunk size 2000 (Q08, "in which order is stock allocated") is a retrieval miss, not a reading miss: the fact is in the text of every reader.

### 3.3. Time and memory (`results/resources.json`)

| Reader | Peak memory | The 8 documents | D90 Word | D91 PDF, 60 pages | D92 Excel, 20,000 rows | Image size |
|---|---|---|---|---|---|---|
| docreader (trixie) | 176 MiB | 0.4 s | 0.8 s | 0.5 s | 1.6 s | about 660 MB |
| MarkItDown | 322 MiB | 0.5 s | 0.8 s | 1.3 s | 4.0 s | about 650 MB |
| Docling | 2,524 MiB | 7.4 s | 0.5 s | **41.6 s** | 2.4 s | **6.3 GB** |
| Tika (server, JVM) | 1,050 MiB | 0.4 s | 0.05 s | 0.1 s | 0.3 s | about 670 MB |

- Docling reads PDF with layout models (about 0.7 s per page on this machine, CPU only); its image and memory are far over the target server's budget (ADR-M59 §5.8: about 1.5 GB RAM for the whole knowledge stack).
- **The embeddings cost more than the reading** (`results/embed-time-docreader-trixie.json`, bge-m3, batches of 32): D90 780 chunks in 17 s, D91 30 chunks in 4 s, D92 485 chunks in **126 s**, on an Apple GPU. On the server's CPU it will be slower. One large workbook can use most of the run preparation's 5 minutes (ADR-M89 §2.3). This drives QUESTIONS #764.

### 3.4. Vulnerabilities and licences (Trivy 0.74.0, the CI's version; `results/trivy.json`)

| Image | CRITICAL | HIGH | Passes the CI rule (no CRITICAL) | Copyleft outside the OS packages |
|---|---|---|---|---|
| docreader, as WeKnora ships it (bookworm, Pillow 12.3.0) | 7 (5 Pillow, zlib, SQLite) | 109 | no | none (MPL-2.0 `certifi` only) |
| **docreader-trixie** (Pillow 13.0.0) | **0** | 56 | **yes** | none (MPL-2.0 `certifi` only) |
| MarkItDown (bookworm) | 2 (zlib `will_not_fix`, SQLite) | 85 | no (not rebuilt on trixie; its two criticals are base packages) | none |
| Docling (docling-serve-cpu, CentOS Stream) | 0 | 18 | yes | LGPL `paramiko`, `python-bidi`, `autocommand`; GPL-2.0 `ray-haproxy` (Ray, a cluster scheduler the reader does not need) |
| Tika 4.3.0 | 0 | 5 | yes | EPL-2.0 and GPL-2.0 with the classpath exception (Jakarta, Jetty), LGPL `jhighlight` |

- K01's docreader image had 202 critical vulnerabilities and the AGPL-3.0 library EbookLib. The trimmed image has neither. All criticals of the WeKnora-shipped versions have fixes in a newer base or Pillow.
- The GPL and LGPL packages of the Debian base are the operating system's, as in every platform image.

### 3.5. Isolation

- docreader, MarkItDown and Docling ran with `--network none` and read every file: no reader needs the network. Docling needed its models in the image (`HF_HUB_OFFLINE=1`).
- docreader and MarkItDown ran as a non-root user with a read-only root file system.

## 4. Sources, timing and credentials (accepted)

- **#762 Sources, in this order:** (a) X05 PR 2: Office and PDF files **in the repository** at the run's `base_sha`, read through the Git host adapter like the Markdown files (the adapter needs a binary read; no new credential, no new egress, the same `base_sha` rule); (b) X05 PR 3: files **uploaded to the platform** per project, stored like uploaded plans (ADR-M113: SeaweedFS, hash-bound) and purged by the evidence rules; (c) one **wiki connector** (Confluence, Google Drive or Backlog) only when a real project needs it, because each needs the client's token and egress to the client's service.
- **#763 Reader:** WeKnora's parsers in our own image (§2). MarkItDown is the fallback: same libraries, simpler, but merged cells and PDF table rows are lost. Docling only if a real project needs layout from scanned or complex PDFs and a larger server is accepted. Not Tika (a JVM server for no gain in quality, and lost merged cells).
- **#764 When the conversion runs:** reading is fast (§3.3), embedding is not. Proposal: keep the build in the run preparation as X04 does, add limits for converted documents (bytes per file, characters after conversion, sheets and rows per workbook) and a per-project cache of converted text keyed by the file's content hash, so a later run re-embeds nothing that did not change. A separate ingest job that indexes ahead of the runs is the alternative if real projects exceed the 5 minutes; it changes ADR-M89 §2.3.
- **#765 Wiki credentials (only with source (c)):** a read-only token per project in OpenBao, entered by the owner in the macOS Terminal (R035); used only by the worker, which alone gets egress to that one host; never the sandbox or a tool. Decide when a real project chooses its wiki.

## 5. Limits of this spike

- The documents are fictional and written by a script: clean styles, an embedded font, a text layer in every PDF, no scanned pages, no hand-made tables, no shapes or text boxes, no 方眼紙 (grid-paper) Excel layouts. Real Japanese documents often use these. **Measure again on a real project's anonymised documents** before X05 is closed; scanned PDFs need OCR, which no reader had on here.
- The questions were written by AI from the documents. Differences of one or two questions are not significant.
- Times and memory come from a developer Mac, not the target server; the embedding time on a CPU server is not measured.
- The docreader image of the spike loads WeKnora's parser modules directly (the package's `__init__` is emptied); X05 PR 2 builds the service around them and checks the next WeKnora versions before an upgrade.

## 6. Alternatives

| Option | Why not (now) |
|---|---|
| WeKnora as a whole (K02) | Already rejected for search (ADR-M59, QUESTIONS #300); X04 replaced it. Only its reader is useful. |
| MarkItDown alone | Good and small, but loses merged cells and PDF table rows (§3.2). Kept as the fallback. |
| Docling | Best structure on PDFs, but 6.3 GB image, 2.5 GB memory, 0.7 s per page on CPU, and Ray (GPL-2.0 part) inside the serving image. |
| Apache Tika | A JVM server of about 1 GB memory; merged cells lost; EPL and GPL-with-exception libraries. |
| A reader of our own | Office and PDF parsing is a large surface; D-01 prefers reuse. |

## 7. Consequences

- X05 PR 2 adds one built image (`docreader`) with the image rules of R089 (both workflow matrices, the overlay, the lock job, `images.sh`), a service in the profile `knowledge`, limits in `knowledge.*` for converted documents, and the binary read in the Git host adapter. D-03 §9 and D-05 changes are proposed in that pull request.
- The target server gains about 200 MiB of memory and 700 MB of disk for the reader.
- The spike leaves no platform code.

## Version history

| Version | Date | Author | Notes |
|---|---|---|---|
| 0.1 | 2026-12-12 | Claude (task X05 PR 1) | First version: four readers on fictional Japanese and English Office and PDF documents; proposal: WeKnora's parsers in our own trimmed image; QUESTIONS #761 (decided), #762–#765 (open) |
| 1.0 | 2026-12-12 | Harry | Accepted: §2 and §4 as proposed (QUESTIONS #762–#765) |
| 1.1 | 2026-12-12 | Claude (task X05 PR 2a) | §7: the service is built as `sdlc-docreader` (QUESTIONS #770: our own stdlib HTTP server; one child process per file; onnxruntime telemetry off, so the server starts single-threaded); the decisions of PR 2 are QUESTIONS #766–#770 |
| 1.2 | 2026-12-12 | Claude (task X05 PR 2b) | The indexer uses the reader as ADR-M89 1.2 §2.3 records: the cache in `knowledge-db`, the reader version in the index key, the content hash of the bytes (QUESTIONS #771–#773); AC1 tested from end to end (`docreader/index-ac1.test.ts`) |
