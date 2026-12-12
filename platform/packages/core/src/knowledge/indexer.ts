// Building the index of a project's documents for a run (task X04 PR 3a, design/ADR-M89 §2.3,
// QUESTIONS #538 a). Called in the run preparation after G4, with the run's own virtual key:
//
//   a ready index of the same base commit and model → reused (a new use)
//   else: the Markdown files at `base_sha` (Git host) → chunks → only new chunks embedded → the
//   index version written to `knowledge-db` → recorded in `knowledge_indexes` → a use
//
// A repository over a limit, a commit listed only in part, a file that cannot be read, a model
// call that fails: `KnowledgeError`, and no index (never a partial one). The texts and paths stay
// in memory and in `knowledge-db`; the platform's tables get IDs, hashes and counts only.
//
// X05 PR 2b (ADR-M114, QUESTIONS #766–#773): with `knowledge.converted.formats` listed, the Word,
// Excel, PowerPoint and PDF files of those formats are read as bytes, converted to Markdown by the
// document reader (or taken from the project's cache of converted text), then chunked like a
// Markdown file. The reader's version is asked first and is part of the ready index's key, even
// for a commit with no such file (#773). A document's hash is the SHA-256 of the file's bytes
// (#772). With no format listed the reader is never called: X04 as before.
import { createHash, randomUUID } from 'node:crypto';

import {
  charCount,
  convertedFormatOf,
  DocumentReaderError,
  GitHostError,
  KnowledgeError,
  type ConvertedFormat,
  type ConvertedText,
  type DocumentReader,
  type GitHostAdapter,
  type KnowledgeDocument,
  type KnowledgeStore,
  type ProjectConfig,
  type RedactedSecret,
  type RepoRef,
  type RunKeyEmbedder,
} from '@sdlc/contracts';

import { DbError } from '../db/errors.js';
import type { TenantScope } from '../db/tenant-scope.js';
import { chunkKey, chunkMarkdown, isMarkdownPath } from './chunk.js';

export interface KnowledgeDeps {
  readonly gitHost: Pick<GitHostAdapter, 'listPaths' | 'getFileAtCommit' | 'getFileBytesAtCommit'>;
  /** Undefined when `knowledge-db` is not set up: every index then fails (`store_unavailable`). */
  readonly store: KnowledgeStore | undefined;
  readonly embedder: RunKeyEmbedder;
  /**
   * X05 PR 2b: the document reader (`SDLC_WORKER_DOCREADER_URL`). Undefined: a project that lists
   * a converted format fails its index (`reader_unavailable`); other projects are not affected.
   */
  readonly reader?: DocumentReader;
}

export interface BuildIndexInput {
  readonly ref: RepoRef;
  readonly projectId: string;
  readonly baseSha: string;
  /** The tool's `model_ref`: one of the contract's `allowed_models` (the caller checks). */
  readonly model: string;
  /** The run's virtual key: the embeddings' cost counts for the run. */
  readonly key: RedactedSecret;
  readonly runId: string;
  readonly intentId: string;
  readonly limits: ProjectConfig['knowledge'];
  readonly now: Date;
}

export interface BuiltIndex {
  readonly indexId: string;
  readonly reused: boolean;
  readonly documents: number;
  readonly chunks: number;
}

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
const sha256Bytes = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

type ReadDocument = KnowledgeDocument & { texts: string[] };

/** What one index build has counted so far, against `knowledge.*`. */
interface Totals {
  bytes: number;
  chunks: number;
  convertedChars: number;
}

/** The reader's version when a converted format is on; empty otherwise (QUESTIONS #773). */
async function readerVersionFor(deps: KnowledgeDeps, input: BuildIndexInput): Promise<string> {
  if (input.limits.converted.formats.length === 0) return '';
  if (!deps.reader) throw new KnowledgeError('reader_unavailable');
  try {
    return await deps.reader.version();
  } catch {
    throw new KnowledgeError('reader_unavailable');
  }
}

function addChunks(
  input: BuildIndexInput,
  totals: Totals,
  path: string,
  content: string,
  hash: string,
) {
  const texts = chunkMarkdown(content, input.limits.chunk_chars);
  totals.chunks += texts.length;
  if (totals.chunks > input.limits.max_chunks) throw new KnowledgeError('too_many_chunks');
  return {
    path,
    contentSha256: hash,
    chunks: texts.map((text) => chunkKey(input.model, text)),
    texts,
  };
}

/** A Markdown file at `base_sha` (X04). */
async function readMarkdown(
  deps: KnowledgeDeps,
  input: BuildIndexInput,
  totals: Totals,
  path: string,
): Promise<ReadDocument> {
  let content: string;
  try {
    content = await deps.gitHost.getFileAtCommit(input.ref, path, input.baseSha);
  } catch {
    throw new KnowledgeError('file_unreadable');
  }
  const size = Buffer.byteLength(content, 'utf8');
  if (size > input.limits.max_file_bytes) throw new KnowledgeError('file_too_large');
  totals.bytes += size;
  if (totals.bytes > input.limits.max_total_bytes) throw new KnowledgeError('too_many_bytes');
  return addChunks(input, totals, path, content, sha256(content));
}

/** The converted text of a file: from the project's cache, else from the reader (then cached). */
async function convertedText(
  deps: KnowledgeDeps & { readonly store: KnowledgeStore; readonly reader: DocumentReader },
  scope: TenantScope,
  input: BuildIndexInput,
  key: { fileSha256: string; format: ConvertedFormat; readerVersion: string },
  bytes: Uint8Array,
): Promise<ConvertedText> {
  const limits = input.limits.converted;
  const cacheKey = { projectId: input.projectId, ...key };
  const cached = await deps.store.getConvertedText(cacheKey);
  if (cached) return cached;
  let converted;
  try {
    converted = await deps.reader.convert(key.format, bytes, {
      maxChars: limits.max_chars,
      maxSheets: limits.max_sheets,
      maxRows: limits.max_rows,
      timeoutMs: limits.timeout_ms,
    });
  } catch (error) {
    if (error instanceof DocumentReaderError) throw new KnowledgeError(error.code);
    throw new KnowledgeError('reader_unavailable');
  }
  // A reader upgraded during the build: the index would mix two versions under one key.
  if (converted.reader !== key.readerVersion) throw new KnowledgeError('reader_unavailable');
  const text = { markdown: converted.markdown, sheets: converted.sheets, rows: converted.rows };
  await deps.store.putConvertedText({ ...cacheKey, ...text, tenantId: scope.tenantId });
  return text;
}

/** An Office or PDF file at `base_sha`, converted to Markdown (X05 PR 2b). */
async function readConverted(
  deps: KnowledgeDeps & { readonly store: KnowledgeStore; readonly reader: DocumentReader },
  scope: TenantScope,
  input: BuildIndexInput,
  totals: Totals,
  file: { path: string; format: ConvertedFormat; readerVersion: string },
): Promise<ReadDocument> {
  const limits = input.limits.converted;
  let bytes: Uint8Array;
  try {
    bytes = await deps.gitHost.getFileBytesAtCommit(input.ref, file.path, input.baseSha);
  } catch {
    throw new KnowledgeError('file_unreadable');
  }
  if (bytes.byteLength > limits.max_file_bytes) throw new KnowledgeError('document_too_large');
  const fileSha256 = sha256Bytes(bytes);
  const text = await convertedText(
    deps,
    scope,
    input,
    { fileSha256, format: file.format, readerVersion: file.readerVersion },
    bytes,
  );
  // Checked again, also for a cached text: the limits may have gone down since it was stored.
  // Characters are code points, as the reader counts them (`charCount`), never UTF-16 units.
  const chars = charCount(text.markdown);
  if (chars > limits.max_chars || text.sheets > limits.max_sheets || text.rows > limits.max_rows) {
    throw new KnowledgeError('document_too_large');
  }
  totals.convertedChars += chars;
  if (totals.convertedChars > limits.max_total_chars) {
    throw new KnowledgeError('document_too_large');
  }
  totals.bytes += Buffer.byteLength(text.markdown, 'utf8');
  return addChunks(input, totals, file.path, text.markdown, fileSha256);
}

async function readDocuments(
  scope: TenantScope,
  deps: KnowledgeDeps & { readonly store: KnowledgeStore },
  input: BuildIndexInput,
  readerVersion: string,
): Promise<{ documents: ReadDocument[]; bytes: number }> {
  let paths: string[];
  try {
    paths = await deps.gitHost.listPaths(input.ref, input.baseSha);
  } catch (error) {
    if (error instanceof GitHostError && error.code === 'tree_truncated') {
      throw new KnowledgeError('tree_truncated');
    }
    throw new KnowledgeError('file_unreadable');
  }
  const formats = new Set<string>(input.limits.converted.formats);
  const selected = paths
    .map((path) => ({ path, format: isMarkdownPath(path) ? undefined : convertedFormatOf(path) }))
    .filter(({ path, format }) => isMarkdownPath(path) || (format && formats.has(format)))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  if (selected.length > input.limits.max_files) throw new KnowledgeError('too_many_files');
  const { reader } = deps;
  if (selected.some(({ format }) => format) && !reader) {
    throw new KnowledgeError('reader_unavailable');
  }
  const documents: ReadDocument[] = [];
  const totals: Totals = { bytes: 0, chunks: 0, convertedChars: 0 };
  for (const { path, format } of selected) {
    documents.push(
      format
        ? await readConverted({ ...deps, reader: reader! }, scope, input, totals, {
            path,
            format,
            readerVersion,
          })
        : await readMarkdown(deps, input, totals, path),
    );
  }
  return { documents, bytes: totals.bytes };
}

/** The ready index of the run's commit, or a new one. Records the run's use either way. */
export async function buildProjectIndex(
  scope: TenantScope,
  deps: KnowledgeDeps,
  input: BuildIndexInput,
): Promise<BuiltIndex> {
  const { store } = deps;
  if (!store) throw new KnowledgeError('store_unavailable');
  const use = async (indexId: string) =>
    scope.knowledgeIndexes.recordUse({
      indexId,
      runId: input.runId,
      intentId: input.intentId,
      at: input.now,
    });
  // X04 PR 3b: also for a reused index, so a project indexed before the issuer role existed gets
  // the grants a run's login needs (idempotent).
  await store.ensureProject({ tenantId: scope.tenantId, projectId: input.projectId });
  const readerVersion = await readerVersionFor(deps, input);
  const findReady = () =>
    scope.knowledgeIndexes.findReady(
      input.projectId,
      input.baseSha,
      input.model,
      'docs',
      readerVersion,
    );
  const ready = await findReady();
  // A ready index the retention pass purges meanwhile is built again.
  if (ready && (await use(ready.id))) {
    return { indexId: ready.id, reused: true, documents: ready.documents, chunks: ready.chunks };
  }

  const { documents, bytes } = await readDocuments(scope, { ...deps, store }, input, readerVersion);
  const texts = new Map<string, string>();
  for (const document of documents) {
    document.chunks.forEach((key, i) => texts.set(key, document.texts[i]!));
  }
  const indexId = randomUUID();
  try {
    await storeVersion(scope, deps, store, input, texts, documents, indexId, readerVersion);
  } catch (error) {
    // Once more: the retention pass may have deleted a shared chunk between the check and the
    // version's write (the version then refers to a chunk that is gone). The check runs again.
    if (!(error instanceof KnowledgeError && error.code === 'store_unavailable')) throw error;
    await storeVersion(scope, deps, store, input, texts, documents, indexId, readerVersion);
  }
  try {
    await scope.knowledgeIndexes.create({
      id: indexId,
      projectId: input.projectId,
      baseSha: input.baseSha,
      model: input.model,
      readerVersion,
      documents: documents.length,
      chunks: texts.size,
      bytes,
    });
  } catch (error) {
    if (!(error instanceof DbError && error.code === 'conflict')) throw error;
    // Another run of the same commit recorded its index first: use that one, drop this copy.
    await store.deleteIndexVersion(input.projectId, indexId);
    const other = await findReady();
    if (!other || !(await use(other.id))) throw new KnowledgeError('store_unavailable');
    return { indexId: other.id, reused: true, documents: other.documents, chunks: other.chunks };
  }
  if (!(await use(indexId))) throw new KnowledgeError('store_unavailable');
  return { indexId, reused: false, documents: documents.length, chunks: texts.size };
}

/** Embeds the chunks the project does not hold yet, in batches, then writes the version. */
async function storeVersion(
  scope: TenantScope,
  deps: KnowledgeDeps,
  store: KnowledgeStore,
  input: BuildIndexInput,
  texts: ReadonlyMap<string, string>,
  documents: readonly KnowledgeDocument[],
  indexId: string,
  readerVersion: string,
): Promise<void> {
  const missing = await store.missingChunks(input.projectId, input.model, [...texts.keys()]);
  for (let i = 0; i < missing.length; i += input.limits.embed_batch) {
    const batch = missing.slice(i, i + input.limits.embed_batch);
    let vectors: number[][];
    try {
      vectors = await deps.embedder.embed(
        input.key,
        input.model,
        batch.map((key) => texts.get(key)!),
      );
    } catch {
      throw new KnowledgeError('embedding_failed');
    }
    await store.putChunks({
      tenantId: scope.tenantId,
      projectId: input.projectId,
      model: input.model,
      chunks: batch.map((key, j) => ({
        sha256: key,
        text: texts.get(key)!,
        embedding: vectors[j]!,
      })),
    });
  }

  await store.putIndexVersion({
    tenantId: scope.tenantId,
    projectId: input.projectId,
    indexId,
    baseSha: input.baseSha,
    model: input.model,
    readerVersion,
    documents: documents.map(({ path, contentSha256, chunks }) => ({
      path,
      contentSha256,
      chunks,
    })),
  });
}
