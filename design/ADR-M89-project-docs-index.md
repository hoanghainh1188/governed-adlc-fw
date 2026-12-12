# ADR-M89. The first register tool: the index of a project's documents

| Item | Value |
|---|---|
| Status | **Accepted** (the repository owner, 2026-10-23, with D-05 1.58; task X04 PR 3a). Version 1.1 (§2.7, task X04 PR 3b) records the answers to QUESTIONS #540–#544 (the repository owner, 2026-10-24). Version 1.2 (§2.1–§2.4, task X05 PR 2b) adds Office and PDF files as built, with QUESTIONS #771–#773 (Harry, 2026-12-12). Version 1.3 (§2.3, task X15) splits a long paragraph at line ends, with QUESTIONS #776–#777 (Harry, 2026-12-12). Version 1.4 (§2.8, task X05 PR 3a) adds documents uploaded to a project, with QUESTIONS #781–#785 (Harry, 2026-12-12). Version 1.5 (§2.8 "The index", task X05 PR 3b) records the index of uploaded documents as built |
| Date | 2026-10-23 |
| Decided by | The repository owner (X04 PR 3 plan approved on 2026-10-23: QUESTIONS #533–#539) |
| Related | D-08 X04 AC1–AC5; D-02 FR-33, FR-44, NFR-03; D-05 §6.1, §6.4, §6.5, §6.6; D-07 §4–§5; ADR-M51 (retention), ADR-M59 §5 (K01 limits), ADR-M69 (tool register, accepted), ADR-M87 (MCP gateway, accepted); runbook T11 §5o; design/QUESTIONS.md #531–#544 |

## 1. Context

ADR-M69 and ADR-M87 give a run register tools behind one MCP gateway (X04 PR 1 and PR 2). The first tool searches the project's Markdown documents (D-08 X04 AC1). K01 (ADR-M59) found that bge-m3 embeddings and a plain vector search match WeKnora's retrieval on such documents, without WeKnora. This ADR records how the index is stored, built, used and deleted. PR 3a builds the index; PR 3b builds the tool, its credential and `knowledge_read` (QUESTIONS #539).

## 2. Decision

### 2.1. The store: `knowledge-db` (QUESTIONS #534)

- A PostgreSQL with the pgvector extension of its own, `knowledge-db` (image `pgvector/pgvector:0.8.1-pg17`, pinned by digest), in the Compose profile `knowledge`, on the `sdlc` network, with its own volume and its own admin password. Never the platform's PostgreSQL: a tool's service network reaches it (ADR-M69 §2.4), and it must never reach the platform's data.
- **One schema per project**, `kdocs_p<project ID without dashes>`, created by the worker. Its tables hold client content (document paths and text) and can be deleted:
  - `chunks` (`sha256`, `model`, `text`, `embedding`): one row per chunk text and model, reused by every index version of the project;
  - `index_versions` (`id`, `base_sha`, `model`, `created_at`): one per base commit and model;
  - `documents` (`index_id`, `doc_id`, `path`, `content_sha256`) and `document_chunks` (`index_id`, `doc_id`, `ord`, `chunk_sha256`);
  - version 1.2 (X05 PR 2b, QUESTIONS #771): `index_versions.reader_version`, and `converted_texts` (`file_sha256`, `format`, `reader_version`, `markdown`, `sheet_count`, `row_count`, `created_at`): the Markdown the document reader made of an Office or PDF file, so a later build of the same bytes with the same reader does not convert again. The project's read role cannot read `converted_texts`: a run's tool reads chunks only.
- One role per project, `kdocs_p<…>_read` (no login), may read that schema only. PR 3b gives a run's tool a login in that role (QUESTIONS #535, #537).
- Chunks are never shared across projects or tenants. The embedding column has no fixed size and no approximate index: a plain search, as K01 measured, is fast enough for a project's documents.
- The worker connects with the admin login from OpenBao (`kv/worker/knowledge-db`, field `password`; the URL without the password in `SDLC_WORKER_KNOWLEDGE_DB_URL`). Without them the index is off and a run with a `read_documents` tool fails (`tool_unavailable`).
- The store is behind the interface `KnowledgeStore` of `@sdlc/contracts`; the adapter `@sdlc/adapter-knowledge-pgvector` implements it (R033).

### 2.2. The platform's record (D-05 §6.1, migration 0039)

Codes, IDs, hashes, counts and dates only:
- `knowledge_indexes`: one row per index built, at most one ready (not purged) per tenant, project, base commit and model: the counts (documents, chunks, bytes), `created_at`, `last_used_at`, `purged_at`. Version 1.2 (migration `0063-knowledge-reader-version`, QUESTIONS #773): the ready key adds the document reader's version (`reader_version`, empty when no converted format is on), so a new reader builds a new index.
- `knowledge_index_uses` (append-only): which run and intent used which index version, so retention knows when an index is no longer needed.

### 2.3. Building the index (QUESTIONS #538)

- **When.** In the worker's run preparation, after G4, for each grant with the permission `read_documents`, once the run's key is issued and before the secrets are wrapped. A ready index of the same base commit and model is reused (`last_used_at`, a new use).
- **What.** The Markdown files (`*.md`, `*.markdown`) at the run's `base_sha`, read through the Git host adapter (`listPaths`, `getFileAtCommit`), outside the sandbox. A commit the host lists only in part fails (`tree_truncated`), as at G4.
- **Chunks.** Split at Markdown headings, then at paragraphs, to at most `knowledge.chunk_chars` characters. A chunk's key is the SHA-256 of the model and its text: only new chunks are embedded.
  - A paragraph longer than `knowledge.chunk_chars` is split at line ends: as many whole lines as fit go into one chunk, in order. Only a line that alone is longer than the limit is cut inside the line. So a table row, one line of a converted sheet or a Markdown table, is never split while it fits (version 1.3, task X15). A chunk that continues a table does not repeat the table's header line (QUESTIONS #776).
  - Characters are code points, as the reader and the converted limits count them; a cut never splits a surrogate pair (QUESTIONS #777).
  - Markdown files and converted files use the same rule.
- **Embeddings.** Through LiteLLM with the **run's own virtual key** (its labels: tenant, project, intent, run, gate G4, agent, data class), so the cost counts for the run (R027). The model is the tool's `model_ref` in the register; it must be one of the contract's `allowed_models`, which G4 already checked for the data class (D-07 §4: `client_restricted` only with a self-hosted model, `prohibited` never). The first model is a self-hosted `bge-m3`.
- **Limits** (configuration `knowledge.*`): files, bytes per file, total bytes, chunks, chunk size, embedding batch. A repository over a limit, a file the host cannot read, a model call that fails: the run is cancelled (`tool_unavailable`). A run never gets a partial index.
- The run preparation has 5 minutes (`prepareRun`): the limits keep a first index within it; later runs reuse their chunks.
- **Office and PDF files** (version 1.2, task X05 PR 2b, ADR-M114, QUESTIONS #766–#773). Off by default. When the project lists formats in `knowledge.converted.formats` (`docx`, `xlsx`, `pptx`, `pdf`), the files of those formats at `base_sha` are read byte for byte (`getFileBytesAtCommit`) and turned into Markdown by the document reader `sdlc-docreader` (`SDLC_WORKER_DOCREADER_URL`, Compose profile `knowledge`). The Markdown then goes through the same chunks, keys and embeddings as a Markdown file.
  - The reader's version is asked first, before a ready index is looked up: it is part of the index key. A project with no converted format uses an empty version and does not need the reader.
  - The content hash of a converted file is the SHA-256 of its original bytes (QUESTIONS #772), so the same file in another commit, or another project, is the same document.
  - The cache: the converted text, by the file's hash, its format and the reader version, in the project's schema (`converted_texts`, QUESTIONS #771). A cache hit does not call the reader. The limits are checked again on cached text.
  - Limits (`knowledge.converted.*`): bytes per file, characters per document and in total, sheets and rows per workbook, time per file; `max_files` counts Markdown and converted files together.
  - Errors, each with no index written (QUESTIONS #769) and the run cancelled (`tool_unavailable`): `reader_unavailable` (no reader set up, or the reader does not answer or answers with another version), `document_unreadable` (an encrypted, damaged or wrong-type file), `document_too_large` (over a converted limit), and `file_unreadable` (the Git host cannot read the bytes).
  - A change of `formats` alone, on the same commit and reader, reuses the ready index until the next commit (QUESTIONS #774, decided: the key stays as it is).

### 2.4. Retention (FR-44, ADR-M51)

A pass of the retention loop, after the evidence and the Langfuse passes, per project:
- An index version is deleted from `knowledge-db` when every intent that used it is finished and not held (`evidence_holds`), and its `last_used_at` is older than the project's evidence retention (configuration `retention.evidence_retention_days`, never under 180 days).
- When a project is archived, its whole schema is deleted after the archive grace (`archiveDueFor`), unless an intent of the project is held.
- Each deleted index version appends `knowledge.purged` (the project, the index ID, the counts, the cause `retention` or `archive`). The platform's row keeps its counts and hashes, with `purged_at`.
- Order: the row is marked `purged_at` and the audit event written in one transaction, under the row's lock and the intents' locks; only then is the version deleted from `knowledge-db`. So a run never reuses a version whose data is gone. A run that reuses a version moves `last_used_at` under the same row lock.
- The sweep (`purge` mode): store data that no ready row covers and that is older than one hour is deleted: a version whose delete failed, a version a failed build left without a row, and chunks no version uses. An archived project past its grace with no ready version loses its schema and read role. A version no run recorded a use of is decided only one day after its last use, also for an archive.
- A build that finds a shared chunk deleted under it (the retention pass ran between its check and its write) checks and writes once more.
- Version 1.2: deleting an index version also deletes the converted texts of its reader version that no other version holds; the sweep deletes converted texts no version holds once older than its cut-off; deleting the schema deletes them all.
- The pass follows the loop's mode: `report` only counts what it would delete.

### 2.5. What a run records (QUESTIONS #533, #536)

- `knowledge_read` (PR 3b): once per run and tool, the SHA-256 of the sorted list of document ID and content hash the tool returned, and the counts (documents, chunks). The list itself, IDs and hashes only, is an evidence item that the Evidence Pack references. The tool reports what it returned in its own log lines, from outside the sandbox. Never a query, a path or a text.

### 2.6. The run gateway, as found in X04 PR 2 (agentgateway 1.6.0)

- The agent sees a tool by its own name with one target, and as `<tool_key>_<tool>` with more.
- A refusal by the argument rule, the cap or the key is logged without a target: with more than one tool these refusals count for the run only.
- A call refused by the argument rule does not use the cap; over the cap the gateway answers 200 with a tool result marked as an error.

### 2.7. The tool, its login and `knowledge_read` (PR 3b, QUESTIONS #540–#544)

- **The image** (QUESTIONS #542). The repository builds the first tool: `platform/apps/tool-project-docs` (`@sdlc/tool-project-docs`), a small MCP server over Streamable HTTP with one tool, `search_project_docs` (the call rules of `read_documents`). It checks its arguments again, frames the passages as data, and answers with the paths and texts of the best chunks of the run's index version (a plain cosine search, `PgVectorKnowledgeReader`). Image `tool-project-docs`: `pnpm tool-image:build project-docs` locally, the release matrix, `images.sh` and the lock file for a release; CI scans it with the sandbox images. A tenant registers it by digest with the backing services `knowledge-db:5432,litellm:4000` and `--model bge-m3`.
- **The login** (QUESTIONS #535, #537, #540). OpenBao's database engine (mount `database/`, connection `knowledge-db`, `allowed_roles` `kdocs-*`) logs in as the role `kdocs_issuer`: it may create and drop roles and end their sessions, and holds each project's read role with the admin option only (`INHERIT FALSE, SET FALSE`), so it cannot read an index itself. Its password is rotated inside OpenBao (`rotate-root`); nobody knows it. For each run with a `read_documents` tool the worker writes **one OpenBao role per run**, `kdocs-<run_id>`, whose creation statement grants only the project's read role (`@sdlc/secrets` builds it from checked names), and reads one login with a time to live of the run's time cap plus the contract's validity (`VALID UNTIL` too). At the end of the run, at a kill and for an abandoned run, it revokes `sys/leases/revoke-prefix/database/creds/kdocs-<run_id>` and deletes the role: the run ID alone finds them, so no lease ID is kept or travels (R031). Run events `tool_credential_revoked` / `tool_credential_revoke_failed`, once per tool.
- **The tool's model key** (QUESTIONS #541). A second virtual key per tool grant, alias `tool-<run_id>-<tool_key>`, with the run's labels and `agent` = `tool:<tool_key>` (`cost_records.agent` takes the colon from migration 0040), the tool's `model_ref` only, and the cap `tools.model_budget_usd` (default 0.5, never above the run key's cap). It is revoked with the run's key, by alias.
- **The handoff.** The worker wraps `{ db_username, db_password, llm_key }` into one single-use wrapping token per tool; only the token and the index version's ID travel through Temporal (`ExecuteRunInput.toolSecrets`). The runner checks that the index is the one this run's preparation recorded in the run's project (`knowledge_index_uses`), unwraps the token, and writes `config.json` (the index ID, the project's schema, the model, the service host names) and `credentials.json` into the tool's own runtime volume (`sdlc-toolrt-<run_id>-<tool_key>`, at `/run/sdlc-tool`) with the archive upload, before the tool starts. Never an environment value. A token OpenBao refuses records `wrap_token_reused` (`tool_secrets`).
- **The service network** (QUESTIONS #531). `sdlc-toolsvc-<run_id>-<tool_key>`, internal like the run network, holds the tool and the backing services the runner was configured with (`SDLC_RUNNER_TOOL_SERVICES`, by alias and port); a grant that names another service is refused (`tool_not_enforceable`). The gateway, the sandbox and other tools are never on it. The teardown detaches the services and removes the network and the runtime volume.
- **`knowledge_read`** (QUESTIONS #533, #536, #543). The tool writes one log line per answer with the document IDs and content hashes it returned and a chunk count, nothing else. At the end of the run (also after a kill, a failure or a restart's clean-up) the runner reads the tool's log, keeps only lines of that exact shape, and records the sorted list of distinct `[doc_id, content_sha256]` as the evidence item `knowledge_read` (with the run's diff credential, under `diffs/`) and the run event `knowledge_read` with its SHA-256, the index ID and the counts.
- **Failures.** A login or key that cannot be issued (no database engine, OpenBao or LiteLLM down) ends the run `failed` with `tool_unavailable` (run event `knowledge_unavailable`, code `credentials_unavailable`) and revokes what was issued.

### 2.8. Documents uploaded to a project (X05 PR 3, QUESTIONS #781–#785)

Requirement documents often live outside the repository: a client's Excel or Word file, a PDF. A person uploads them to the project; runs index them with the repository's files. This is source (b) of ADR-M114 §4.

- **Who** (QUESTIONS #784). A person with a role on the project in `access.document_write_roles` (default `person_a`, `pm_brse`) uploads and removes. The viewer role never does (mandatory rule M38). Everybody in `access.intent_read_roles` lists. No role on the project: the project is not found. Only the CLI writes (`adlc docs upload|list|remove`); a dashboard session never does. An archived project takes no upload.
- **Formats and limits** (QUESTIONS #785). Markdown (`.md`, `.markdown`), Word, Excel, PowerPoint and PDF, whatever `knowledge.converted.formats` says (that list is for the repository's files). The extension gives the format; the bytes must match it: valid UTF-8 without a NUL for Markdown, a ZIP file for Word, Excel and PowerPoint, `%PDF-` for PDF. One file stays within `knowledge.max_file_bytes` (Markdown) or `knowledge.converted.max_file_bytes` (the others). A project holds at most `knowledge.uploads.max_documents` documents (default 100) and `knowledge.uploads.max_total_bytes` bytes (default 200 MiB), counted over the documents not removed. The same bytes again, with the same data class, give the existing document back and nothing is stored; with another data class they are refused (`data_class_differs`), so a class never changes silently. The api reads an upload's body only after it has checked the request: the upload route, `POST`, an active CLI token, no session cookie, and at most four uploads read at the same time (otherwise 415, 401 or 429). The team access proxy passes only `GET` and `POST` with a token on this path and does not spool the body. The objects are stored before the short transaction that locks the project, checks the limits again and writes the row; objects whose row was never written are deleted by the sweep of PR 3c.
- **The data class** (QUESTIONS #782). The uploader gives it. It is never `prohibited`, and it must be one the project's AI record allows (D-02 FR-19), as for an intent. A run reads only the documents whose class is allowed for its intent (PR 3b).
- **Storage** (QUESTIONS #781). The bucket `evidence`, prefix `documents/<tenant>/<project>/`: the bytes at `<document ID>.bin` and the file's name at `<document ID>.name`. Each document owns its two objects, so purging one never touches another. Objects are never overwritten. The api's SeaweedFS identity reads and writes `evidence/documents/*`; the worker's reads it. The name never goes into a table, a log or an audit event (R030, R031): it lives where it can be deleted.
- **The platform's record.** The table `project_documents` (D-05 §6.1, migration 0065): the document's ID, project, SHA-256, size, format, data class, the two object URIs, who uploaded it and when, who removed it and when, when a run last indexed it, and when and why its bytes were purged. Removed once, purged once, the use date only grows (trigger `SDA34`); rows are never deleted. Audit actions `knowledge.document_uploaded` (the ID, hash, size, format and data class) and `knowledge.document_removed` (the ID and hash).
- **Removing** (QUESTIONS #783) is a mark: later runs no longer index the document. Its bytes stay until one of the purges below; a person cannot delete them at once.
- **Retention** (QUESTIONS #783, PR 3c). The bytes and the name are deleted when the document was removed and neither its removal nor its last use is younger than the project's evidence retention (at least 180 days), and no evidence hold is active in the project; with the project's archive purge; and with a client-data deletion (H03). The row stays with its hash (R032).
- **The index** (PR 3b, as built). The run's preparation reads the project's documents once: those not removed, not purged, and of the intent's data class or a lower one (`public` < `internal` < `client_confidential` < `client_restricted`; QUESTIONS #782). A document of a higher class is never read for the run. The SHA-256 of their sorted list (`<document ID> <sha256> <format>`, one line each, each ending with a line feed) joins the ready index's key as `knowledge_indexes.uploads_sha256` (empty when the list is empty; migration 0066), so a new upload, a removal or another data class makes the next run build a new version. The reader's version joins the key when `knowledge.converted.formats` lists a format **or** an uploaded document is Word, Excel, PowerPoint or PDF (QUESTIONS #785); such a document needs the reader whatever that list says (`reader_unavailable` otherwise). The worker reads the bytes and the name with its own evidence identity, checks the size and the SHA-256 of the bytes against the row, and fails the index closed with `document_unreadable` when an object is missing, the bytes differ, the name is not UTF-8, or the worker has no evidence store. The index path of an uploaded document is `uploads/<name>` (QUESTIONS #781); its hash is the SHA-256 of its bytes, as for a repository file. Uploaded documents count against the same limits as the repository's files (`knowledge.max_files`, `max_file_bytes`, `max_total_bytes`, `max_chunks` and `knowledge.converted.*`), and their converted text uses the same cache. Each run that uses the index (built or reused) moves `project_documents.last_used_at` of its documents. `knowledge_read` does not change.

## 3. Alternatives not chosen

- **pgvector in the platform's PostgreSQL** (ADR-M59 §6): a tool's service network would reach the platform's database (QUESTIONS #534).
- **One table for all projects with row-level security**: one shared login role and SQL on every query (QUESTIONS #537 b).
- **A background job per default-branch head**: faster run starts, but a second moving part and indexes nobody uses (QUESTIONS #538 b).
- **WeKnora** (K02, ADR-M59): no quality gain for the platform's documents.

## 4. Consequences

- One more service and image to pin, scan and back up: `knowledge-db` is optional (profile `knowledge`); A10 measures bge-m3 on CPU (about 1.2 GB) and the store.
- The OpenBao database secrets engine came with PR 3b (§2.7), with runbook T11 §5o; it needs `pnpm openbao:bootstrap knowledge-issuer-credentials` once per server.
- A large documentation set may not fit the limits of a first run: the operator raises them, or the run fails with a clear code.

## Version history

| Version | Date | Author | Notes |
|---|---|---|---|
| 0.1 | 2026-10-23 | Claude (task X04 PR 3a) | First version: the store, the platform's record, the indexer, retention, `knowledge_read`, the gateway facts of PR 2 (QUESTIONS #533–#539) |
| 1.0 | 2026-10-23 | Harry | Accepted, with D-05 1.58 |
| 1.1 | 2026-10-24 | Claude (task X04 PR 3b) | §2.7: the tool, its per-run login (one OpenBao role per run), its model key, the handoff, the service network and `knowledge_read`, as answered in QUESTIONS #540–#544 (the repository owner, 2026-10-24); with D-05 1.59 |
| 1.2 | 2026-12-12 | Claude (task X05 PR 2b) | §2.1–§2.4: Office and PDF files converted by the document reader, the cache `converted_texts`, the reader version in the ready key, the content hash of the bytes, the new error codes and their limits (QUESTIONS #771–#774, Harry, 2026-12-12); with D-05 1.78 |
| 1.3 | 2026-12-12 | Claude (task X15) | §2.3: a paragraph longer than `knowledge.chunk_chars` is split at line ends, so a table row stays whole while it fits; chunk sizes are code points; no header line is repeated (QUESTIONS #776–#777, Harry, 2026-12-12) |
| 1.4 | 2026-12-12 | Claude (task X05 PR 3a) | §2.8 (new): documents uploaded to a project: who, formats and limits, data class, storage, the table `project_documents`, removal, retention and the index key (QUESTIONS #781–#785, Harry, 2026-12-12); with D-05 1.80 |
| 1.5 | 2026-12-12 | Claude (task X05 PR 3b) | §2.8 "The index" as built: the data class filter, `uploads_sha256` in the ready key, the reader rule for uploads, the checks that fail closed (`document_unreadable`), the path `uploads/<name>`, the limits and the use date (QUESTIONS #781, #782, #785); with D-05 1.81 |
