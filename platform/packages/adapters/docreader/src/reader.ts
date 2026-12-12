// The HTTP client of the `docreader` service (task X05 PR 2, design/ADR-M114 §2, QUESTIONS #770).
// The worker reaches the service on the internal network `docreader` only (Compose profile
// `knowledge`). The answer is untrusted: it is checked against a strict shape and its size and
// character count are bounded by the request's limits. Nothing of a document is logged here.
import {
  DOCUMENT_READER_REASONS,
  charCount,
  DocumentReaderError,
  type ConvertedDocument,
  type ConvertedFormat,
  type ConvertLimits,
  type DocumentReader,
  type DocumentReaderReason,
} from '@sdlc/contracts';

export interface HttpDocumentReaderOptions {
  /** Base URL of the service, for example `http://docreader:8080` (`SDLC_WORKER_DOCREADER_URL`). */
  readonly url: string;
  /** Time over the conversion's own limit for the transfer of the file and the answer. */
  readonly marginMs?: number;
  /** For tests. */
  readonly fetch?: typeof fetch;
}

/** At most 4 bytes of UTF-8 per character, plus the JSON around the text and its escapes. */
const responseBytesFor = (maxChars: number): number => maxChars * 6 + 64 * 1024;
const VERSION = /^[A-Za-z0-9._/-]{1,100}$/;

function checkUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new DocumentReaderError('reader_unavailable');
  }
  if (
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new DocumentReaderError('reader_unavailable');
  }
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  return url;
}

function count(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new DocumentReaderError('reader_unavailable');
  }
  return value;
}

function reasonOf(value: unknown): DocumentReaderReason {
  return typeof value === 'string' && (DOCUMENT_READER_REASONS as readonly string[]).includes(value)
    ? (value as DocumentReaderReason)
    : 'other';
}

/**
 * The body, at most `maxBytes`, decoded as UTF-8 JSON. The service always sends a length; an
 * answer without one, or over the limit, is refused before it is read.
 */
async function readJson(res: Response, maxBytes: number): Promise<unknown> {
  const declared = Number(res.headers.get('content-length') ?? 'NaN');
  if (!Number.isSafeInteger(declared) || declared < 0 || declared > maxBytes) {
    await res.body?.cancel();
    throw new DocumentReaderError('reader_unavailable');
  }
  let bytes: ArrayBuffer;
  try {
    bytes = await res.arrayBuffer();
  } catch {
    throw new DocumentReaderError('reader_unavailable');
  }
  if (bytes.byteLength > maxBytes) throw new DocumentReaderError('reader_unavailable');
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new DocumentReaderError('reader_unavailable');
  }
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new DocumentReaderError('reader_unavailable');
  }
  return value as Record<string, unknown>;
}

/** A limit of the caller: a positive whole number, or the call is refused before it is sent. */
function positive(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new RangeError('document reader limit');
  return value;
}

export class HttpDocumentReader implements DocumentReader {
  readonly #url: URL;
  readonly #marginMs: number;
  readonly #fetch: typeof fetch;

  constructor(options: HttpDocumentReaderOptions) {
    this.#url = checkUrl(options.url);
    this.#marginMs = options.marginMs ?? 30_000;
    this.#fetch = options.fetch ?? fetch;
  }

  async convert(
    format: ConvertedFormat,
    bytes: Uint8Array,
    limits: ConvertLimits,
  ): Promise<ConvertedDocument> {
    const query = new URLSearchParams({
      format,
      max_chars: String(positive(limits.maxChars)),
      max_sheets: String(positive(limits.maxSheets)),
      max_rows: String(positive(limits.maxRows)),
      timeout_ms: String(positive(limits.timeoutMs)),
    });
    let res: Response;
    try {
      res = await this.#fetch(new URL(`convert?${query.toString()}`, this.#url), {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream' },
        body: bytes,
        signal: AbortSignal.timeout(limits.timeoutMs + this.#marginMs),
        redirect: 'error',
      });
    } catch {
      throw new DocumentReaderError('reader_unavailable');
    }
    if (res.status === 413 || res.status === 422) {
      const body = record(await readJson(res, 64 * 1024));
      const reason = reasonOf(body.error);
      if (body.kind === 'too_large') throw new DocumentReaderError('document_too_large', reason);
      if (body.kind === 'unreadable') throw new DocumentReaderError('document_unreadable', reason);
      throw new DocumentReaderError('reader_unavailable');
    }
    if (res.status !== 200) {
      await res.body?.cancel();
      throw new DocumentReaderError('reader_unavailable');
    }
    const body = record(await readJson(res, responseBytesFor(limits.maxChars)));
    const { markdown, reader } = body;
    if (typeof markdown !== 'string' || typeof reader !== 'string' || !VERSION.test(reader)) {
      throw new DocumentReaderError('reader_unavailable');
    }
    const chars = count(body.chars);
    const sheets = count(body.sheets);
    const rows = count(body.rows);
    // The reader's own limits are checked again: a reader that ignores them is not trusted.
    // Code points, as the reader counts them (Python `len`), never UTF-16 units.
    if (chars !== charCount(markdown)) throw new DocumentReaderError('reader_unavailable');
    if (chars > limits.maxChars)
      throw new DocumentReaderError('document_too_large', 'too_many_chars');
    if (sheets > limits.maxSheets) {
      throw new DocumentReaderError('document_too_large', 'too_many_sheets');
    }
    if (rows > limits.maxRows) throw new DocumentReaderError('document_too_large', 'too_many_rows');
    return { markdown, chars, sheets, rows, reader };
  }

  async version(): Promise<string> {
    let res: Response;
    try {
      res = await this.#fetch(new URL('health', this.#url), {
        signal: AbortSignal.timeout(10_000),
        redirect: 'error',
      });
    } catch {
      throw new DocumentReaderError('reader_unavailable');
    }
    if (res.status !== 200) {
      await res.body?.cancel();
      throw new DocumentReaderError('reader_unavailable');
    }
    const body = record(await readJson(res, 4096));
    if (body.status !== 'ok' || typeof body.reader !== 'string' || !VERSION.test(body.reader)) {
      throw new DocumentReaderError('reader_unavailable');
    }
    return body.reader;
  }
}
