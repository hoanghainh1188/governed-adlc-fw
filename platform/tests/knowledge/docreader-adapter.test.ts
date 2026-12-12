// X05 PR 2 (ADR-M114 §2, QUESTIONS #769, #770): the worker's client of the `docreader` service.
// Against a fake `fetch`: the request it sends, and the checks on the answer, which is untrusted.
// Characters are code points, as the reader counts them (Python `len`): a character outside the
// Basic Multilingual Plane (𠮷, an emoji) is one character, never two UTF-16 units.
import { HttpDocumentReader } from '@sdlc/adapter-docreader';
import {
  charCount,
  convertedFormatOf,
  DocumentReaderError,
  type ConvertLimits,
  type DocumentReaderErrorCode,
} from '@sdlc/contracts';
import { describe, expect, it } from 'vitest';

const LIMITS: ConvertLimits = { maxChars: 1000, maxSheets: 20, maxRows: 100, timeoutMs: 30_000 };
const READER = 'weknora-0.9.1-71c32af/1';
const FILE = new Uint8Array([0x50, 0x4b, 0x03, 0x04]);

interface Sent {
  url: URL;
  init: RequestInit | undefined;
}

function fake(status: number, body: unknown, sent: Sent[] = []): typeof fetch {
  const f: typeof fetch = (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    sent.push({ url: new URL(input instanceof Request ? input.url : input), init });
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    const headers = {
      'content-type': 'application/json',
      'content-length': String(Buffer.byteLength(text)),
    };
    return Promise.resolve(new Response(text, { status, headers }));
  };
  return f;
}

const reader = (f: typeof fetch) =>
  new HttpDocumentReader({ url: 'http://docreader:8080', fetch: f });

async function refusal(promise: Promise<unknown>): Promise<[DocumentReaderErrorCode, string]> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(DocumentReaderError);
  const e = error as DocumentReaderError;
  return [e.code, e.reason];
}

describe('convertedFormatOf', () => {
  it.each([
    ['docs/要件定義書.docx', 'docx'],
    ['Specs/TABLES.XLSX', 'xlsx'],
    ['slides.pptx', 'pptx'],
    ['a/b/minutes.pdf', 'pdf'],
    ['README.md', undefined],
    ['old.doc', undefined],
    ['old.xls', undefined],
    ['docx', undefined],
    ['dir.pdf/file', undefined],
  ])('%s → %s', (path, format) => {
    expect(convertedFormatOf(path)).toBe(format);
  });
});

describe('charCount', () => {
  it.each([
    ['', 0],
    ['abc', 3],
    ['要件定義書', 5],
    ['𠮷野家', 3],
    ['a😀b', 3],
    ['👨‍👩‍👧', 5],
  ])('%s → %i code points', (text, count) => {
    expect(charCount(text)).toBe(count);
  });
});

describe('HttpDocumentReader.convert', () => {
  it('counts characters outside the BMP as the reader does (code points, not UTF-16 units)', async () => {
    const markdown = '# 𠮷野家の要件 😀';
    expect(markdown.length).toBe(12);
    const ok = await reader(
      fake(200, { markdown, chars: 10, sheets: 0, rows: 0, reader: READER }),
    ).convert('docx', FILE, LIMITS);
    expect(ok.chars).toBe(10);
    // A count in UTF-16 units does not match what the reader promises: refused.
    expect(
      await refusal(
        reader(fake(200, { markdown, chars: 12, sheets: 0, rows: 0, reader: READER })).convert(
          'docx',
          FILE,
          LIMITS,
        ),
      ),
    ).toEqual(['reader_unavailable', 'other']);
  });

  it('applies max_chars in code points: 1000 characters of 𠮷 fit a limit of 1000', async () => {
    const markdown = '𠮷'.repeat(1000);
    const ok = await reader(
      fake(200, { markdown, chars: 1000, sheets: 0, rows: 0, reader: READER }),
    ).convert('docx', FILE, LIMITS);
    expect(ok.chars).toBe(1000);
    const over = '𠮷'.repeat(1001);
    expect(
      await refusal(
        reader(
          fake(200, { markdown: over, chars: 1001, sheets: 0, rows: 0, reader: READER }),
        ).convert('docx', FILE, LIMITS),
      ),
    ).toEqual(['document_too_large', 'too_many_chars']);
  });

  it('posts the bytes with the limits and returns the checked text', async () => {
    const sent: Sent[] = [];
    const markdown = '# 要件定義書\n| 300万円以上 | 課長と部長 |';
    const result = await reader(
      fake(200, { markdown, chars: markdown.length, sheets: 0, rows: 0, reader: READER }, sent),
    ).convert('docx', FILE, LIMITS);
    expect(result).toEqual({
      markdown,
      chars: markdown.length,
      sheets: 0,
      rows: 0,
      reader: READER,
    });
    const [{ url, init }] = sent as [Sent];
    expect(url.origin + url.pathname).toBe('http://docreader:8080/convert');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      format: 'docx',
      max_chars: '1000',
      max_sheets: '20',
      max_rows: '100',
      timeout_ms: '30000',
    });
    expect(init?.method).toBe('POST');
    expect(init?.body).toBe(FILE);
    expect(init?.redirect).toBe('error');
  });

  it.each([
    [422, { error: 'encrypted', kind: 'unreadable' }, 'document_unreadable', 'encrypted'],
    [422, { error: 'no_text', kind: 'unreadable' }, 'document_unreadable', 'no_text'],
    [422, { error: 'too_many_rows', kind: 'too_large' }, 'document_too_large', 'too_many_rows'],
    [422, { error: 'timeout', kind: 'too_large' }, 'document_too_large', 'timeout'],
    [413, { error: 'file_too_large', kind: 'too_large' }, 'document_too_large', 'file_too_large'],
    [422, { error: 'something new', kind: 'unreadable' }, 'document_unreadable', 'other'],
    [422, { error: 'encrypted', kind: 'strange' }, 'reader_unavailable', 'other'],
    [400, { error: 'bad_request' }, 'reader_unavailable', 'other'],
    [500, 'Internal Server Error', 'reader_unavailable', 'other'],
    [200, 'not json', 'reader_unavailable', 'other'],
    [
      200,
      { markdown: 'x', chars: 2, sheets: 0, rows: 0, reader: READER },
      'reader_unavailable',
      'other',
    ],
    [
      200,
      { markdown: 'x', chars: 1, sheets: -1, rows: 0, reader: READER },
      'reader_unavailable',
      'other',
    ],
    [
      200,
      { markdown: 'x', chars: 1, sheets: 0, rows: 0, reader: 'a b' },
      'reader_unavailable',
      'other',
    ],
  ])('maps a %i answer %j to %s', async (status, body, code, reason) => {
    expect(await refusal(reader(fake(status, body)).convert('docx', FILE, LIMITS))).toEqual([
      code,
      reason,
    ]);
  });

  it('checks the limits again on the answer: a reader that ignores them is not trusted', async () => {
    const long = 'x'.repeat(1001);
    const answer = (extra: object) =>
      fake(200, { markdown: 'x', chars: 1, sheets: 0, rows: 0, reader: READER, ...extra });
    expect(
      await refusal(
        reader(answer({ markdown: long, chars: long.length })).convert('docx', FILE, LIMITS),
      ),
    ).toEqual(['document_too_large', 'too_many_chars']);
    expect(await refusal(reader(answer({ sheets: 21 })).convert('xlsx', FILE, LIMITS))).toEqual([
      'document_too_large',
      'too_many_sheets',
    ]);
    expect(await refusal(reader(answer({ rows: 101 })).convert('xlsx', FILE, LIMITS))).toEqual([
      'document_too_large',
      'too_many_rows',
    ]);
  });

  it('refuses an answer larger than the limits allow, without reading it all', async () => {
    const huge = { markdown: 'x'.repeat(LIMITS.maxChars * 7), chars: 1, sheets: 0, rows: 0 };
    expect(await refusal(reader(fake(200, huge)).convert('docx', FILE, LIMITS))).toEqual([
      'reader_unavailable',
      'other',
    ]);
  });

  it('refuses an answer without a length', async () => {
    const f: typeof fetch = () =>
      Promise.resolve(new Response('{"markdown":"x"}', { status: 200 }));
    expect(await refusal(reader(f).convert('docx', FILE, LIMITS))).toEqual([
      'reader_unavailable',
      'other',
    ]);
  });

  it('maps a network failure to reader_unavailable', async () => {
    const failing = (() => Promise.reject(new TypeError('fetch failed'))) as typeof fetch;
    expect(await refusal(reader(failing).convert('pdf', FILE, LIMITS))).toEqual([
      'reader_unavailable',
      'other',
    ]);
  });

  it('refuses a limit that is not a positive whole number before sending', async () => {
    const sent: Sent[] = [];
    await expect(
      reader(fake(200, {}, sent)).convert('docx', FILE, { ...LIMITS, maxRows: 0 }),
    ).rejects.toThrow(RangeError);
    expect(sent).toHaveLength(0);
  });
});

describe('HttpDocumentReader options and version', () => {
  it.each(['ftp://docreader', 'http://u:p@docreader:8080', 'http://docreader:8080/?x=1', 'nope'])(
    'refuses the URL %s',
    (url) => {
      expect(() => new HttpDocumentReader({ url })).toThrow(DocumentReaderError);
    },
  );

  it('reads the version from the health check', async () => {
    const sent: Sent[] = [];
    await expect(reader(fake(200, { status: 'ok', reader: READER }, sent)).version()).resolves.toBe(
      READER,
    );
    expect(sent[0]!.url.href).toBe('http://docreader:8080/health');
  });

  it.each([
    [503, { status: 'ok', reader: READER }],
    [200, { status: 'starting', reader: READER }],
    [200, { status: 'ok', reader: 7 }],
  ])('refuses a health answer %i %j', async (status, body) => {
    expect(await refusal(reader(fake(status, body)).version())).toEqual([
      'reader_unavailable',
      'other',
    ]);
  });
});
