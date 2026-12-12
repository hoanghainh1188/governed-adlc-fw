// D-08 X04 PR 3a (design/ADR-M89 §2.3): the index of a project's documents, without a database.
// - `chunkMarkdown`: headings, then paragraphs, at most `chunk_chars`; keys by model and text.
// - `LiteLLMEmbedder`: `POST /v1/embeddings` with the run's key; rows checked (order, holes,
//   duplicates, sizes); no key or text in an error.
// - `buildProjectIndex` with fakes: reuse of a ready index, only missing chunks embedded in
//   batches, every limit, a truncated tree, an unreadable file, a failed model call (never a
//   partial index), the race with another run of the same commit, an index purged meanwhile.
// - X05 PR 2b (ADR-M114, QUESTIONS #766–#773): Office and PDF files with a fake reader: off by
//   default, converted and hashed by their bytes, the cache, the reader version in the key, each
//   error code with no index written.
// - X15 (ADR-M89 §2.3, QUESTIONS #776–#777): a paragraph longer than `chunk_chars` splits at line
//   ends, so a table row stays whole while it fits; only a longer line is cut, by code points.
// - X05 PR 3b (ADR-M89 §2.8, QUESTIONS #781–#785): uploaded documents join the index as
//   `uploads/<name>`; only those of the intent's class or lower; their list's hash is part of the
//   ready index's key; bytes re-checked (size, SHA-256) and any doubt fails closed
//   (`document_unreadable`); Office and PDF uploads need the reader with no format listed; their
//   use date moves; the limits count them.
// The tables and the store: tests/integration/db/knowledge-index.test.ts and
// tests/integration/knowledge/pgvector-store.test.ts.
import { GatewayError, LiteLLMEmbedder } from '@sdlc/adapter-model-litellm';
import { createHash } from 'node:crypto';

import {
  DocumentReaderError,
  EvidenceError,
  GitHostError,
  KnowledgeError,
  type ConvertedFormat,
  type ConvertedText,
  type ConvertLimits,
  type DataClass,
  type DocumentReader,
  type KnowledgeIndexInput,
  type KnowledgeStore,
  type ProjectConfig,
} from '@sdlc/contracts';
import { Redacted } from '@sdlc/secrets';
import { describe, expect, it } from 'vitest';

import { DbError } from '../../packages/core/src/db/errors.js';
import type { TenantScope } from '../../packages/core/src/db/tenant-scope.js';
import {
  chunkKey,
  chunkMarkdown,
  isMarkdownPath,
} from '../../packages/core/src/knowledge/chunk.js';
import {
  buildProjectIndex,
  classesUpTo,
  uploadPath,
  uploadsSha256,
  type BuildIndexInput,
  type KnowledgeDeps,
} from '../../packages/core/src/knowledge/indexer.js';

const KEY = new Redacted('sk-run-key-canary');
const PROJECT = '22222222-2222-4222-8222-222222222222';
const SHA = 'a'.repeat(40);
const LIMITS: ProjectConfig['knowledge'] = {
  max_files: 10,
  max_file_bytes: 10_000,
  max_total_bytes: 20_000,
  max_chunks: 50,
  chunk_chars: 200,
  embed_batch: 2,
  converted: {
    formats: [],
    max_file_bytes: 1000,
    max_chars: 1000,
    max_total_chars: 2000,
    max_sheets: 3,
    max_rows: 50,
    timeout_ms: 5000,
  },
  uploads: { max_documents: 100, max_total_bytes: 209_715_200 },
};

describe('chunkMarkdown', () => {
  it('splits at headings, then paragraphs, to at most the size', () => {
    const text = '# One\n\nfirst para\n\nsecond para\n## Two\nthird\r\n\r\nfourth';
    expect(chunkMarkdown(text, 200)).toEqual([
      '# One\n\nfirst para\n\nsecond para',
      '## Two\nthird\n\nfourth',
    ]);
    expect(chunkMarkdown(text, 15)).toEqual([
      '# One',
      'first para',
      'second para',
      '## Two\nthird',
      'fourth',
    ]);
  });

  it('cuts a paragraph longer than the size, and drops empty text', () => {
    expect(chunkMarkdown('x'.repeat(25), 10)).toEqual([
      'x'.repeat(10),
      'x'.repeat(10),
      'x'.repeat(5),
    ]);
    expect(chunkMarkdown('\n\n  \n', 10)).toEqual([]);
    for (const chunk of chunkMarkdown('a b c\n\n'.repeat(100), 30)) {
      expect(chunk.length).toBeLessThanOrEqual(30);
    }
  });

  it('splits a long paragraph at line ends: a row is never cut while it fits (X15 AC1)', () => {
    const rows = Array.from(
      { length: 12 },
      (_, i) => `A: ${i + 1},B: 倉庫コード${i},G: TKY, OSK, FKO`,
    );
    const sheet = rows.join('\n');
    const chunks = chunkMarkdown(sheet, 100);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect([...chunk].length).toBeLessThanOrEqual(100);
      for (const line of chunk.split('\n')) expect(rows).toContain(line);
    }
    expect(chunks.join('\n')).toBe(sheet);
    // Lines are packed as many as fit, in order.
    expect(chunkMarkdown('aaa\nbbb\nccc\nddd', 8)).toEqual(['aaa\nbbb', 'ccc\nddd']);
  });

  it('cuts only a line longer than the size, by code points (X15 AC1)', () => {
    expect(chunkMarkdown(`ab\n${'x'.repeat(12)}\ncd\nef`, 5)).toEqual([
      'ab',
      'xxxxx',
      'xxxxx',
      'xx',
      'cd\nef',
    ]);
    // A surrogate pair counts as one character and is never split.
    const astral = '𠮷'.repeat(7);
    expect(chunkMarkdown(astral, 3)).toEqual(['𠮷𠮷𠮷', '𠮷𠮷𠮷', '𠮷']);
    expect(chunkMarkdown('𠮷𠮷\n\nab', 6)).toEqual(['𠮷𠮷\n\nab']);
  });

  it('keeps headings and CRLF rules for long paragraphs (X15 AC4)', () => {
    const text = '# Sheet\r\nrow 1\r\nrow 2\r\nrow 3\r\n## Next\r\nrow 4\r\nrow 5';
    expect(chunkMarkdown(text, 13)).toEqual([
      '# Sheet\nrow 1',
      'row 2\nrow 3',
      '## Next\nrow 4',
      'row 5',
    ]);
    // A paragraph that fits is unchanged, so its chunk key stays the same (X15 AC3).
    expect(chunkMarkdown('# A\n\none\ntwo', 200)).toEqual(['# A\n\none\ntwo']);
  });

  it('keys a chunk by model and text; reads Markdown files only', () => {
    expect(chunkKey('bge-m3', 'a')).toMatch(/^[0-9a-f]{64}$/);
    expect(chunkKey('bge-m3', 'a')).not.toBe(chunkKey('other', 'a'));
    expect(chunkKey('bge-m3', 'a')).not.toBe(chunkKey('bge-m3', 'b'));
    expect(['a.md', 'docs/B.MARKDOWN'].every(isMarkdownPath)).toBe(true);
    expect(['a.mdx', 'md', 'a.md.txt'].some(isMarkdownPath)).toBe(false);
  });
});

function fakeFetch(answer: (body: { model: string; input: string[] }) => Response) {
  const calls: { url: string; auth: string; body: { model: string; input: string[] } }[] = [];
  const fn = ((url: URL, init: RequestInit) => {
    const body = JSON.parse(init.body as string) as { model: string; input: string[] };
    calls.push({
      url: String(url),
      auth: (init.headers as Record<string, string>).authorization ?? '',
      body,
    });
    return Promise.resolve(answer(body));
  }) as unknown as typeof fetch;
  return { fn, calls };
}

const rows = (data: unknown) => new Response(JSON.stringify({ data }), { status: 200 });

describe('LiteLLMEmbedder', () => {
  it('sends the texts with the run key and returns the vectors in input order', async () => {
    const { fn, calls } = fakeFetch(() =>
      rows([
        { index: 1, embedding: [0, 1] },
        { index: 0, embedding: [1, 0] },
      ]),
    );
    const embedder = new LiteLLMEmbedder({ baseUrl: 'http://litellm:4000', fetch: fn });
    expect(await embedder.embed(KEY, 'bge-m3', ['a', 'b'])).toEqual([
      [1, 0],
      [0, 1],
    ]);
    expect(calls).toEqual([
      {
        url: 'http://litellm:4000/v1/embeddings',
        auth: 'Bearer sk-run-key-canary',
        body: { model: 'bge-m3', input: ['a', 'b'] },
      },
    ]);
    expect(await embedder.embed(KEY, 'bge-m3', [])).toEqual([]);
    expect(calls).toHaveLength(1);
  });

  it.each([
    ['a missing row', [{ index: 0, embedding: [1] }]],
    [
      'a duplicate index',
      [
        { index: 0, embedding: [1] },
        { index: 0, embedding: [1] },
      ],
    ],
    [
      'an index out of range',
      [
        { index: 0, embedding: [1] },
        { index: 2, embedding: [1] },
      ],
    ],
    [
      'a value that is not a number',
      [
        { index: 0, embedding: [1] },
        { index: 1, embedding: ['x'] },
      ],
    ],
    [
      'vectors of mixed sizes',
      [
        { index: 0, embedding: [1] },
        { index: 1, embedding: [1, 2] },
      ],
    ],
    ['no data', undefined],
  ])('refuses %s', async (_name, data) => {
    const { fn } = fakeFetch(() => rows(data));
    const embedder = new LiteLLMEmbedder({ baseUrl: 'http://litellm:4000', fetch: fn });
    await expect(embedder.embed(KEY, 'bge-m3', ['a', 'b'])).rejects.toMatchObject({
      code: 'unexpected_response',
    });
  });

  it('never puts the key or a text into an error', async () => {
    const statuses = [
      () => new Response('sk-run-key-canary TEXTCANARY', { status: 401 }),
      () => new Response('not json TEXTCANARY', { status: 200 }),
    ];
    for (const answer of statuses) {
      const { fn } = fakeFetch(answer);
      const embedder = new LiteLLMEmbedder({ baseUrl: 'http://litellm:4000', fetch: fn });
      const error = await embedder.embed(KEY, 'bge-m3', ['TEXTCANARY']).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(GatewayError);
      expect(JSON.stringify(error) + String(error)).not.toMatch(/sk-run-key-canary|TEXTCANARY/);
    }
    const unreachable = new LiteLLMEmbedder({
      baseUrl: 'http://litellm:4000',
      fetch: () => Promise.reject(new Error('sk-run-key-canary')),
    });
    const error = await unreachable.embed(KEY, 'bge-m3', ['a']).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'unreachable' });
    expect(String(error)).not.toContain('sk-run-key-canary');
    await expect(unreachable.embed(KEY, 'bad model', ['a'])).rejects.toMatchObject({
      code: 'invalid_input',
    });
  });
});

interface Row {
  id: string;
  documents: number;
  chunks: number;
  purged: boolean;
}

/** An uploaded document's row (X05 PR 3b), with its objects in `uploadObjects`. */
interface FakeUpload {
  id: string;
  sha256: string;
  bytes: string;
  format: 'md' | ConvertedFormat;
  data_class: DataClass;
  storage_uri: string;
  name_uri: string;
}

/** A fake `knowledgeIndexes` repository and store, enough for `buildProjectIndex`. */
function fakes(
  files: Record<string, string>,
  options: {
    paths?: () => string[];
    binary?: Record<string, Uint8Array>;
    uploads?: FakeUpload[];
  } = {},
) {
  const binary = options.binary ?? {};
  const uploads = options.uploads ?? [];
  const rowsById = new Map<
    string,
    Row & { readerVersion: string; baseSha?: string; uploadsSha256?: string }
  >();
  const uploadKeys: string[] = [];
  const classesAsked: DataClass[][] = [];
  const limitsAsked: number[] = [];
  const markedUsed: string[][] = [];
  const created: { readerVersion: string | undefined }[] = [];
  const converted = new Map<string, ConvertedText>();
  const bytesRead: string[] = [];
  const uses: { indexId: string; runId: string }[] = [];
  const stored = new Map<string, string>();
  const versions: KnowledgeIndexInput[] = [];
  const deleted: string[] = [];
  const embedded: string[][] = [];
  let conflictWith: Row | undefined;
  const repo = {
    findReady: (
      _p: string,
      baseSha: string,
      _m: string,
      _k: string,
      readerVersion = '',
      uploadsKey = '',
    ) =>
      Promise.resolve(
        [...rowsById.values()].find(
          (r) =>
            !r.purged &&
            r.readerVersion === readerVersion &&
            (r.uploadsSha256 ?? '') === uploadsKey &&
            (r.baseSha === undefined || r.baseSha === baseSha),
        ),
      ),
    create: (input: {
      id: string;
      baseSha: string;
      documents: number;
      chunks: number;
      readerVersion?: string;
      uploadsSha256?: string;
    }) => {
      created.push({ readerVersion: input.readerVersion });
      uploadKeys.push(input.uploadsSha256 ?? '');
      if (conflictWith) {
        rowsById.set(conflictWith.id, { readerVersion: '', ...conflictWith });
        conflictWith = undefined;
        return Promise.reject(new DbError('conflict', 'duplicate'));
      }
      const row = {
        id: input.id,
        documents: input.documents,
        chunks: input.chunks,
        purged: false,
        readerVersion: input.readerVersion ?? '',
        baseSha: input.baseSha,
        uploadsSha256: input.uploadsSha256 ?? '',
      };
      rowsById.set(row.id, row);
      return Promise.resolve(row);
    },
    recordUse: (input: { indexId: string; runId: string }) => {
      if (rowsById.get(input.indexId)?.purged !== false) return Promise.resolve(false);
      uses.push({ indexId: input.indexId, runId: input.runId });
      return Promise.resolve(true);
    },
  };
  const projectDocuments = {
    forIndex: (_p: string, classes: readonly DataClass[], limit: number) => {
      classesAsked.push([...classes]);
      limitsAsked.push(limit);
      return Promise.resolve(uploads.filter((u) => classes.includes(u.data_class)).slice(0, limit));
    },
    markUsed: (_p: string, ids: readonly string[]) => {
      markedUsed.push([...ids]);
      return Promise.resolve();
    },
  };
  const scope = {
    tenantId: '11111111-1111-4111-8111-111111111111',
    knowledgeIndexes: repo,
    projectDocuments,
  };
  const store: KnowledgeStore = {
    ensureProject: () => Promise.resolve(),
    missingChunks: (_p, _m, keys) => Promise.resolve(keys.filter((k) => !stored.has(k))),
    putChunks: ({ chunks }) => {
      for (const c of chunks) stored.set(c.sha256, c.text);
      return Promise.resolve();
    },
    putIndexVersion: (input) => {
      versions.push(input);
      return Promise.resolve();
    },
    deleteIndexVersion: (_p, id) => {
      deleted.push(id);
      return Promise.resolve({ chunks: 0 });
    },
    listIndexVersions: () => Promise.resolve([]),
    deleteOrphanChunks: () => Promise.resolve(0),
    dropProject: () => Promise.resolve(),
    getConvertedText: (key) =>
      Promise.resolve(converted.get(`${key.fileSha256}/${key.format}/${key.readerVersion}`)),
    putConvertedText: (input) => {
      const k = `${input.fileSha256}/${input.format}/${input.readerVersion}`;
      if (!converted.has(k)) {
        converted.set(k, { markdown: input.markdown, sheets: input.sheets, rows: input.rows });
      }
      return Promise.resolve();
    },
    close: () => Promise.resolve(),
  };
  const deps: KnowledgeDeps & { gitHost: { getFileBytesAtCommit: unknown } } = {
    gitHost: {
      listPaths: () =>
        Promise.resolve(
          options.paths ? options.paths() : [...Object.keys(files), ...Object.keys(binary)],
        ),
      getFileAtCommit: (_ref: unknown, path: string) =>
        path in files
          ? Promise.resolve(files[path]!)
          : Promise.reject(new GitHostError('not_found')),
      getFileBytesAtCommit: (_ref: unknown, path: string) => {
        bytesRead.push(path);
        return path in binary
          ? Promise.resolve(binary[path]!)
          : Promise.reject(new GitHostError('not_found'));
      },
    },
    store,
    embedder: {
      embed: (_key: unknown, _model: string, inputs: readonly string[]) => {
        embedded.push([...inputs]);
        return Promise.resolve(inputs.map(() => [0.5, 0.5]));
      },
    },
  };
  return {
    scope: scope as unknown as TenantScope,
    deps,
    rowsById,
    uses,
    stored,
    versions,
    deleted,
    embedded,
    created,
    converted,
    bytesRead,
    uploadKeys,
    classesAsked,
    limitsAsked,
    markedUsed,
    conflictOnce: (row: Row) => {
      conflictWith = row;
    },
  };
}

const input = (over: Partial<BuildIndexInput> = {}): BuildIndexInput => ({
  ref: { owner: 'o', name: 'r' },
  projectId: PROJECT,
  baseSha: SHA,
  model: 'bge-m3',
  key: KEY,
  runId: '33333333-3333-4333-8333-333333333333',
  intentId: '44444444-4444-4444-8444-444444444444',
  limits: LIMITS,
  now: new Date('2026-10-23T00:00:00Z'),
  ...over,
});

const DOCS = {
  'README.md': '# Shop\n\nOrders and stock.',
  'docs/a.md': '# A\n\nalpha\n\n## B\n\nbeta',
  'src/main.ts': 'not read',
};

describe('buildProjectIndex', () => {
  it('reads the Markdown files only, embeds each chunk once in batches, records the use', async () => {
    const f = fakes({ ...DOCS, 'docs/copy.md': '# Shop\n\nOrders and stock.' });
    const built = await buildProjectIndex(f.scope, f.deps, input());
    expect(built).toMatchObject({ reused: false, documents: 3, chunks: 3 });
    expect(f.versions).toHaveLength(1);
    expect(f.versions[0]!.documents.map((d) => d.path)).toEqual([
      'README.md',
      'docs/a.md',
      'docs/copy.md',
    ]);
    // The copy's chunk equals README's: three distinct chunks, two batches of at most 2.
    expect(f.embedded.map((b) => b.length)).toEqual([2, 1]);
    expect(f.uses).toEqual([{ indexId: built.indexId, runId: input().runId }]);
  });

  it('reuses a ready index of the same commit, and embeds only new chunks of a new commit', async () => {
    const f = fakes(DOCS);
    const first = await buildProjectIndex(f.scope, f.deps, input());
    const again = await buildProjectIndex(f.scope, f.deps, input({ runId: 'r2' }));
    expect(again).toEqual({ ...first, reused: true });
    expect(f.embedded.flat()).toHaveLength(3);
    // A new commit with one changed document: one new chunk only.
    const changed = fakes({ ...DOCS, 'docs/a.md': '# A\n\nalpha\n\n## B\n\ngamma' });
    for (const [k, v] of f.stored) changed.stored.set(k, v);
    await buildProjectIndex(changed.scope, changed.deps, input({ baseSha: 'b'.repeat(40) }));
    expect(changed.embedded).toEqual([['## B\n\ngamma']]);
  });

  it('builds again when the ready index is purged before the use is recorded', async () => {
    const f = fakes(DOCS);
    const first = await buildProjectIndex(f.scope, f.deps, input());
    const repo = (f.scope as unknown as { knowledgeIndexes: { recordUse: unknown } })
      .knowledgeIndexes as { recordUse: (i: { indexId: string }) => Promise<boolean> };
    const original = repo.recordUse;
    repo.recordUse = (i) => {
      if (i.indexId === first.indexId) {
        f.rowsById.get(first.indexId)!.purged = true;
        return Promise.resolve(false);
      }
      return original(i);
    };
    const second = await buildProjectIndex(f.scope, f.deps, input({ runId: 'r2' }));
    expect(second.reused).toBe(false);
    expect(second.indexId).not.toBe(first.indexId);
  });

  it('uses the other run’s index when it recorded the same commit first, and drops its own copy', async () => {
    const f = fakes(DOCS);
    const other = {
      id: '55555555-5555-4555-8555-555555555555',
      documents: 2,
      chunks: 3,
      purged: false,
    };
    f.conflictOnce(other);
    const built = await buildProjectIndex(f.scope, f.deps, input());
    expect(built).toEqual({ indexId: other.id, reused: true, documents: 2, chunks: 3 });
    expect(f.deleted).toEqual([f.versions[0]!.indexId]);
  });

  it.each<[string, Partial<ProjectConfig['knowledge']>, Record<string, string>, string]>([
    ['too_many_files', { max_files: 1 }, DOCS, 'too_many_files'],
    ['file_too_large', { max_file_bytes: 10 }, DOCS, 'file_too_large'],
    ['too_many_bytes', { max_total_bytes: 30 }, DOCS, 'too_many_bytes'],
    ['too_many_chunks', { max_chunks: 1 }, DOCS, 'too_many_chunks'],
  ])('refuses a repository over a limit: %s, with no index', async (_n, limits, files, code) => {
    const f = fakes(files);
    await expect(
      buildProjectIndex(f.scope, f.deps, input({ limits: { ...LIMITS, ...limits } })),
    ).rejects.toMatchObject({ code });
    expect(f.versions).toEqual([]);
    expect(f.embedded).toEqual([]);
    expect(f.uses).toEqual([]);
  });

  it('refuses a truncated tree, an unreadable file, a failed model call and a missing store', async () => {
    const truncated = fakes(DOCS, {
      paths: () => {
        throw new GitHostError('tree_truncated');
      },
    });
    await expect(buildProjectIndex(truncated.scope, truncated.deps, input())).rejects.toMatchObject(
      { code: 'tree_truncated' },
    );
    const unreadable = fakes(DOCS, { paths: () => ['README.md', 'gone.md'] });
    await expect(
      buildProjectIndex(unreadable.scope, unreadable.deps, input()),
    ).rejects.toMatchObject({ code: 'file_unreadable' });
    const failing = fakes(DOCS);
    failing.deps.embedder.embed = () => Promise.reject(new Error('sk-run-key-canary'));
    const error = await buildProjectIndex(failing.scope, failing.deps, input()).catch(
      (e: unknown) => e,
    );
    expect(error).toEqual(new KnowledgeError('embedding_failed'));
    expect(failing.versions).toEqual([]);
    const off = fakes(DOCS);
    await expect(
      buildProjectIndex(off.scope, { ...off.deps, store: undefined }, input()),
    ).rejects.toMatchObject({ code: 'store_unavailable' });
  });
});

/** A fake document reader: `<format>:` + the file's text, as Markdown; counts its calls. */
function fakeReader(
  options: {
    version?: string;
    answerVersion?: string;
    fail?: Error;
    versionFails?: boolean;
    sheets?: number;
    rows?: number;
  } = {},
) {
  const calls: { format: ConvertedFormat; limits: ConvertLimits }[] = [];
  let versionCalls = 0;
  const reader: DocumentReader = {
    version: () => {
      versionCalls += 1;
      return options.versionFails
        ? Promise.reject(new DocumentReaderError('reader_unavailable'))
        : Promise.resolve(options.version ?? 'weknora-0.9.1-sdlc.1');
    },
    convert: (format, bytes, limits) => {
      calls.push({ format, limits });
      if (options.fail) return Promise.reject(options.fail);
      const markdown = `# ${format}\n\n${Buffer.from(bytes).toString('utf8')}`;
      return Promise.resolve({
        markdown,
        chars: markdown.length,
        sheets: options.sheets ?? 0,
        rows: options.rows ?? 0,
        reader: options.answerVersion ?? options.version ?? 'weknora-0.9.1-sdlc.1',
      });
    },
  };
  return { reader, calls, versionCalls: () => versionCalls };
}

const bytes = (text: string) => new Uint8Array(Buffer.from(text, 'utf8'));
const OFFICE = {
  'spec/要件定義書.docx': bytes('承認者: 部長'),
  'minutes.PDF': bytes('在庫は先入れ先出し'),
  'deck.pptx': bytes('not listed'),
};
const ON = (
  formats: ConvertedFormat[],
  over: Partial<ProjectConfig['knowledge']['converted']> = {},
) => ({ ...LIMITS, converted: { ...LIMITS.converted, formats, ...over } });

describe('buildProjectIndex with Office and PDF files (X05 PR 2b)', () => {
  it('off by default: the reader is never asked and no Office file is read (X04 unchanged)', async () => {
    const f = fakes(DOCS, { binary: OFFICE });
    const r = fakeReader();
    const built = await buildProjectIndex(f.scope, { ...f.deps, reader: r.reader }, input());
    expect(built).toMatchObject({ reused: false, documents: 2 });
    expect(r.versionCalls()).toBe(0);
    expect(r.calls).toEqual([]);
    expect(f.bytesRead).toEqual([]);
    expect(f.created).toEqual([{ readerVersion: '' }]);
    // Without a reader at all, a project with no format listed is not affected.
    const g = fakes(DOCS, { binary: OFFICE });
    await expect(buildProjectIndex(g.scope, g.deps, input())).resolves.toMatchObject({
      documents: 2,
    });
  });

  it('converts the listed formats, chunks them like Markdown, hashes the file bytes (#772)', async () => {
    const f = fakes(DOCS, { binary: OFFICE });
    const r = fakeReader();
    const built = await buildProjectIndex(
      f.scope,
      { ...f.deps, reader: r.reader },
      input({ limits: ON(['docx', 'pdf']) }),
    );
    expect(built).toMatchObject({ reused: false, documents: 4 });
    const docs = f.versions[0]!.documents;
    expect(docs.map((d) => d.path)).toEqual([
      'README.md',
      'docs/a.md',
      'minutes.PDF',
      'spec/要件定義書.docx',
    ]);
    const docx = docs.find((d) => d.path.endsWith('.docx'))!;
    expect(docx.contentSha256).toBe(
      createHash('sha256').update(OFFICE['spec/要件定義書.docx']).digest('hex'),
    );
    expect(f.versions[0]!.readerVersion).toBe('weknora-0.9.1-sdlc.1');
    expect(f.created).toEqual([{ readerVersion: 'weknora-0.9.1-sdlc.1' }]);
    expect(f.embedded.flat()).toContain('# docx\n\n承認者: 部長');
    expect(f.bytesRead.sort()).toEqual(['minutes.PDF', 'spec/要件定義書.docx']);
    expect(r.calls.map((c) => c.format).sort()).toEqual(['docx', 'pdf']);
    expect(r.calls[0]!.limits).toEqual({
      maxChars: 1000,
      maxSheets: 3,
      maxRows: 50,
      timeoutMs: 5000,
    });
    // Each converted text is cached by file hash, format and reader version (#771).
    expect([...f.converted.keys()].every((k) => k.endsWith('/weknora-0.9.1-sdlc.1'))).toBe(true);
    expect(f.converted.size).toBe(2);
  });

  it('a cached text is not converted again; a new reader version builds a new index', async () => {
    const f = fakes(DOCS, { binary: OFFICE });
    const r = fakeReader();
    const deps = { ...f.deps, reader: r.reader };
    const first = await buildProjectIndex(f.scope, deps, input({ limits: ON(['docx']) }));
    expect(r.calls).toHaveLength(1);
    // Same commit, same reader: the ready index is reused.
    const again = await buildProjectIndex(
      f.scope,
      deps,
      input({ runId: 'r2', limits: ON(['docx']) }),
    );
    expect(again).toEqual({ ...first, reused: true });
    // A new commit with the same file: the cache answers, the reader converts nothing.
    const next = await buildProjectIndex(
      f.scope,
      deps,
      input({ baseSha: 'c'.repeat(40), runId: 'r3', limits: ON(['docx']) }),
    );
    expect(next.reused).toBe(false);
    expect(r.calls).toHaveLength(1);
    // A new reader version on the same commit: another key (#766), converted again.
    const upgraded = fakeReader({ version: 'weknora-0.9.2-sdlc.1' });
    const rebuilt = await buildProjectIndex(
      f.scope,
      { ...f.deps, reader: upgraded.reader },
      input({ runId: 'r4', limits: ON(['docx']) }),
    );
    expect(rebuilt.reused).toBe(false);
    expect(rebuilt.indexId).not.toBe(first.indexId);
    expect(upgraded.calls).toHaveLength(1);
    expect(f.created.at(-1)).toEqual({ readerVersion: 'weknora-0.9.2-sdlc.1' });
  });

  it('a listed format with no such file still puts the reader version in the key (#773)', async () => {
    const f = fakes(DOCS);
    const r = fakeReader();
    await buildProjectIndex(
      f.scope,
      { ...f.deps, reader: r.reader },
      input({ limits: ON(['xlsx']) }),
    );
    expect(r.versionCalls()).toBe(1);
    expect(r.calls).toEqual([]);
    expect(f.created).toEqual([{ readerVersion: 'weknora-0.9.1-sdlc.1' }]);
  });

  const refused = async (
    code: string,
    setup: {
      reader?: DocumentReader;
      limits?: ProjectConfig['knowledge'];
      binary?: Record<string, Uint8Array>;
    },
  ) => {
    const f = fakes(DOCS, { binary: setup.binary ?? OFFICE });
    const deps = setup.reader ? { ...f.deps, reader: setup.reader } : f.deps;
    const error = await buildProjectIndex(
      f.scope,
      deps,
      input({ limits: setup.limits ?? ON(['docx', 'pdf']) }),
    ).catch((e: unknown) => e);
    expect(error).toEqual(new KnowledgeError(code as never));
    // Never a partial index (#769): nothing embedded, no version, no row, no use.
    expect(f.embedded).toEqual([]);
    expect(f.versions).toEqual([]);
    expect(f.created).toEqual([]);
    expect(f.uses).toEqual([]);
    return f;
  };

  it('fails with reader_unavailable: no reader, no answer, another version, a broken reader', async () => {
    await refused('reader_unavailable', {});
    await refused('reader_unavailable', { reader: fakeReader({ versionFails: true }).reader });
    await refused('reader_unavailable', {
      reader: fakeReader({ answerVersion: 'weknora-0.9.2-sdlc.1' }).reader,
    });
    await refused('reader_unavailable', {
      reader: fakeReader({ fail: new Error('socket hang up') }).reader,
    });
    await refused('reader_unavailable', {
      reader: fakeReader({ fail: new DocumentReaderError('reader_unavailable') }).reader,
    });
  });

  it('fails with document_unreadable when the reader cannot read a file (#769)', async () => {
    await refused('document_unreadable', {
      reader: fakeReader({ fail: new DocumentReaderError('document_unreadable', 'encrypted') })
        .reader,
    });
  });

  it('fails with document_too_large over each limit of knowledge.converted', async () => {
    // The reader's own refusal.
    await refused('document_too_large', {
      reader: fakeReader({ fail: new DocumentReaderError('document_too_large', 'too_many_rows') })
        .reader,
    });
    // Bytes of a file: refused before the reader is called.
    const r = fakeReader();
    await refused('document_too_large', {
      reader: r.reader,
      binary: { 'big.docx': new Uint8Array(1001) },
    });
    expect(r.calls).toEqual([]);
    // Characters in total, sheets and rows checked again on the reader's answer.
    await refused('document_too_large', {
      reader: fakeReader().reader,
      limits: ON(['docx', 'pdf'], { max_total_chars: 20 }),
    });
    await refused('document_too_large', {
      reader: fakeReader({ sheets: 4 }).reader,
    });
    await refused('document_too_large', {
      reader: fakeReader({ rows: 51 }).reader,
    });
  });

  it('counts converted characters in code points, as the reader does (𠮷 is one character)', async () => {
    // '# docx\n\n' + 10 × 𠮷: 18 code points, 28 UTF-16 units.
    const kanji = { 'kanji.docx': new Uint8Array(Buffer.from('𠮷'.repeat(10), 'utf8')) };
    const f = fakes(DOCS, { binary: kanji });
    const limits = ON(['docx'], { max_chars: 20, max_total_chars: 20 });
    const built = await buildProjectIndex(
      f.scope,
      { ...f.deps, reader: fakeReader().reader },
      input({ limits }),
    );
    expect(built.reused).toBe(false);
    await refused('document_too_large', {
      reader: fakeReader().reader,
      binary: kanji,
      limits: ON(['docx'], { max_chars: 17 }),
    });
  });

  it('checks a cached text against the limits of today', async () => {
    const f = fakes(DOCS, { binary: OFFICE });
    const r = fakeReader();
    const deps = { ...f.deps, reader: r.reader };
    await buildProjectIndex(f.scope, deps, input({ limits: ON(['docx']) }));
    const lower = ON(['docx'], { max_chars: 5 });
    await expect(
      buildProjectIndex(f.scope, deps, input({ baseSha: 'd'.repeat(40), limits: lower })),
    ).rejects.toEqual(new KnowledgeError('document_too_large'));
    expect(r.calls).toHaveLength(1);
  });

  it('fails with file_unreadable when the host cannot give the bytes', async () => {
    const f = fakes(DOCS, { paths: () => ['README.md', 'gone.docx'] });
    await expect(
      buildProjectIndex(
        f.scope,
        { ...f.deps, reader: fakeReader().reader },
        input({ limits: ON(['docx']) }),
      ),
    ).rejects.toEqual(new KnowledgeError('file_unreadable'));
    expect(f.versions).toEqual([]);
  });

  it('counts converted files against max_files', async () => {
    await refused('too_many_files', {
      reader: fakeReader().reader,
      limits: { ...ON(['docx', 'pdf']), max_files: 3 },
    });
  });
});

/** Uploaded documents and an evidence store that holds their bytes and names (X05 PR 3b). */
function uploaded(files: { name: string; content: string; dataClass?: DataClass; id?: string }[]) {
  const objects = new Map<string, Buffer>();
  const reads: string[] = [];
  const rows: FakeUpload[] = files.map((file, i) => {
    const id = file.id ?? `55555555-5555-4555-8555-${String(i).padStart(12, '0')}`;
    const content = Buffer.from(file.content, 'utf8');
    const base = `s3://evidence/documents/t/${PROJECT}/${id}`;
    objects.set(`${base}.bin`, content);
    objects.set(`${base}.name`, Buffer.from(file.name, 'utf8'));
    return {
      id,
      sha256: createHash('sha256').update(content).digest('hex'),
      bytes: String(content.length),
      format: file.name.slice(file.name.lastIndexOf('.') + 1) as FakeUpload['format'],
      data_class: file.dataClass ?? 'internal',
      storage_uri: `${base}.bin`,
      name_uri: `${base}.name`,
    };
  });
  const evidence = {
    get: (uri: string, options?: { maxBytes?: number }) => {
      reads.push(uri);
      const found = objects.get(uri);
      if (!found) return Promise.reject(new EvidenceError('not_found'));
      if (options?.maxBytes !== undefined && found.length > options.maxBytes) {
        return Promise.reject(new EvidenceError('too_large'));
      }
      return Promise.resolve(found);
    },
  };
  return { rows, objects, evidence, reads };
}

const UPLOADS = [
  { name: '要件定義書.docx', content: '承認者: 部長', dataClass: 'client_confidential' as const },
  { name: 'notes.md', content: '# Notes\n\nstock rules', dataClass: 'public' as const },
  { name: '計画.pdf', content: 'secret plan', dataClass: 'client_restricted' as const },
];

describe('buildProjectIndex with uploaded documents (X05 PR 3b)', () => {
  it('indexes the uploads of the intent class or lower as uploads/<name>, reader on (#785)', async () => {
    const u = uploaded(UPLOADS);
    const f = fakes(DOCS, { uploads: u.rows });
    const r = fakeReader();
    const built = await buildProjectIndex(
      f.scope,
      { ...f.deps, reader: r.reader, evidence: u.evidence },
      input({ dataClass: 'client_confidential' }),
    );
    expect(built).toMatchObject({ reused: false, documents: 4 });
    expect(f.classesAsked).toEqual([['public', 'internal', 'client_confidential']]);
    const docs = f.versions[0]!.documents;
    expect(docs.map((d) => d.path)).toEqual([
      'README.md',
      'docs/a.md',
      'uploads/要件定義書.docx',
      'uploads/notes.md',
    ]);
    // The hash of the bytes, as for a repository file (#772).
    expect(docs[2]!.contentSha256).toBe(u.rows[0]!.sha256);
    expect(docs[3]!.contentSha256).toBe(u.rows[1]!.sha256);
    expect(f.embedded.flat()).toContain('# docx\n\n承認者: 部長');
    expect(f.embedded.flat()).toContain('# Notes\n\nstock rules');
    // No converted format is listed: an Office upload still needs the reader, and its version.
    expect(r.calls.map((c) => c.format)).toEqual(['docx']);
    expect(f.created).toEqual([{ readerVersion: 'weknora-0.9.1-sdlc.1' }]);
    expect(f.uploadKeys).toEqual([uploadsSha256(u.rows.slice(0, 2))]);
    expect(f.markedUsed).toEqual([[u.rows[0]!.id, u.rows[1]!.id]]);
    // The restricted document is never read.
    expect(u.reads.some((uri) => uri.includes(u.rows[2]!.id))).toBe(false);
  });

  it('a Markdown-only set needs no reader; no data class means no upload at all', async () => {
    const u = uploaded([UPLOADS[1]!]);
    const f = fakes(DOCS, { uploads: u.rows });
    const built = await buildProjectIndex(
      f.scope,
      { ...f.deps, evidence: u.evidence },
      input({ dataClass: 'public' }),
    );
    expect(built.documents).toBe(3);
    expect(f.created).toEqual([{ readerVersion: '' }]);

    const g = fakes(DOCS, { uploads: u.rows });
    await buildProjectIndex(g.scope, { ...g.deps, evidence: u.evidence }, input());
    expect(g.classesAsked).toEqual([]);
    expect(g.uploadKeys).toEqual(['']);
    expect(u.reads).toHaveLength(2);
  });

  it('drops the byte order mark of an uploaded Markdown file before chunking', async () => {
    const u = uploaded([
      { name: 'bom.md', content: '\uFEFF# Title\n\nstock rules', dataClass: 'public' },
    ]);
    const f = fakes(DOCS, { uploads: u.rows });
    await buildProjectIndex(
      f.scope,
      { ...f.deps, evidence: u.evidence },
      input({ dataClass: 'public' }),
    );
    const texts = f.embedded.flat();
    expect(texts.some((t) => t.includes('stock rules'))).toBe(true);
    expect(texts.some((t) => t.includes('\uFEFF'))).toBe(false);
  });

  it('the uploads hash is in the ready key: same set reused, a new or other set builds again', async () => {
    const u = uploaded(UPLOADS.slice(0, 2));
    const f = fakes(DOCS, { uploads: u.rows });
    const deps = { ...f.deps, reader: fakeReader().reader, evidence: u.evidence };
    const first = await buildProjectIndex(f.scope, deps, input({ dataClass: 'internal' }));
    const again = await buildProjectIndex(
      f.scope,
      deps,
      input({ runId: 'r2', dataClass: 'internal' }),
    );
    expect(again).toMatchObject({ indexId: first.indexId, reused: true });
    // A reused index moves the use date too.
    expect(f.markedUsed).toEqual([[u.rows[1]!.id], [u.rows[1]!.id]]);
    // A higher class sees one more document: another key, a new index.
    const wider = await buildProjectIndex(
      f.scope,
      deps,
      input({ runId: 'r3', dataClass: 'client_confidential' }),
    );
    expect(wider.reused).toBe(false);
    expect(wider.indexId).not.toBe(first.indexId);
    // A removed document (not listed any more): back to the first set's key, reused.
    const narrower = await buildProjectIndex(
      f.scope,
      deps,
      input({ runId: 'r4', dataClass: 'internal' }),
    );
    expect(narrower.indexId).toBe(first.indexId);
  });

  it('hashes the sorted list of ID, hash and format; empty for none', () => {
    const u = uploaded(UPLOADS);
    expect(uploadsSha256([])).toBe('');
    expect(uploadsSha256(u.rows)).toBe(uploadsSha256([...u.rows].reverse()));
    const lines = u.rows.map((r) => `${r.id} ${r.sha256} ${r.format}\n`).sort();
    expect(uploadsSha256(u.rows)).toBe(
      createHash('sha256').update(lines.join(''), 'utf8').digest('hex'),
    );
    expect(uploadsSha256(u.rows.slice(1))).not.toBe(uploadsSha256(u.rows));
    expect(classesUpTo('public')).toEqual(['public']);
    expect(classesUpTo('client_restricted')).toEqual([
      'public',
      'internal',
      'client_confidential',
      'client_restricted',
    ]);
    expect(classesUpTo('prohibited')).not.toContain('prohibited');
  });

  it('fails closed with document_unreadable: other bytes, other size, gone, no store, bad name', async () => {
    const attempt = async (change: (u: ReturnType<typeof uploaded>) => void, noStore = false) => {
      const u = uploaded([UPLOADS[1]!]);
      change(u);
      const f = fakes(DOCS, { uploads: u.rows });
      await expect(
        buildProjectIndex(
          f.scope,
          { ...f.deps, ...(noStore ? {} : { evidence: u.evidence }) },
          input({ dataClass: 'public' }),
        ),
      ).rejects.toEqual(new KnowledgeError('document_unreadable'));
      expect(f.versions).toEqual([]);
      expect(f.created).toEqual([]);
      expect(f.markedUsed).toEqual([]);
    };
    const bin = (u: ReturnType<typeof uploaded>) => u.rows[0]!.storage_uri;
    const nameOf = (u: ReturnType<typeof uploaded>) => u.rows[0]!.name_uri;
    // Same size, other bytes.
    await attempt((u) => {
      u.objects.set(bin(u), Buffer.from('# Notes\n\nstock rulez'));
    });
    // Other size.
    await attempt((u) => {
      u.objects.set(bin(u), Buffer.from('# Notes'));
    });
    // The bytes or the name are gone.
    await attempt((u) => {
      u.objects.delete(bin(u));
    });
    await attempt((u) => {
      u.objects.delete(nameOf(u));
    });
    // A name that is not UTF-8, or empty.
    await attempt((u) => {
      u.objects.set(nameOf(u), Buffer.from([0xff, 0xfe]));
    });
    await attempt((u) => {
      u.objects.set(nameOf(u), Buffer.alloc(0));
    });
    // No evidence store in the worker.
    await attempt(() => undefined, true);
    // X05 PR 3c: a name that fails the upload's check, or names another format.
    for (const bad of ['a\u0007.md', '.hidden.md', 'notes.pdf', 'dir\\x.md', ' notes.md']) {
      await attempt((u) => {
        u.objects.set(nameOf(u), Buffer.from(bad, 'utf8'));
      });
    }
  });

  it('gives a taken path the document ID: a repository file or an earlier upload (X05 PR 3c)', async () => {
    const u = uploaded([
      { name: 'notes.md', content: '# One\n\nfirst', id: '55555555-5555-4555-8555-000000000001' },
      { name: 'notes.md', content: '# Two\n\nsecond', id: '55555555-5555-4555-8555-000000000002' },
      { name: 'a.md', content: '# Three\n\nthird', id: '55555555-5555-4555-8555-000000000003' },
    ]);
    const f = fakes({ ...DOCS, 'uploads/a.md': '# Repo\n\nrepo' }, { uploads: u.rows });
    await buildProjectIndex(
      f.scope,
      { ...f.deps, evidence: u.evidence },
      input({ dataClass: 'internal' }),
    );
    expect(f.versions[0]!.documents.map((d) => d.path)).toEqual([
      'README.md',
      'docs/a.md',
      'uploads/a.md',
      'uploads/notes.md',
      'uploads/55555555-5555-4555-8555-000000000002/notes.md',
      'uploads/55555555-5555-4555-8555-000000000003/a.md',
    ]);
    expect(uploadPath('x.md', 'id', new Set())).toBe('uploads/x.md');
    expect(uploadPath('x.md', 'id', new Set(['uploads/x.md']))).toBe('uploads/id/x.md');
  });

  it('asks one upload more than max_files and refuses an excess before reading any (X05 PR 3c)', async () => {
    const many = uploaded([
      { name: 'a.md', content: 'a' },
      { name: 'b.md', content: 'b' },
      { name: 'c.md', content: 'c' },
    ]);
    const f = fakes({}, { uploads: many.rows });
    await expect(
      buildProjectIndex(
        f.scope,
        { ...f.deps, evidence: many.evidence },
        input({ dataClass: 'internal', limits: { ...LIMITS, max_files: 2 } }),
      ),
    ).rejects.toEqual(new KnowledgeError('too_many_files'));
    expect(f.limitsAsked).toEqual([3]);
    expect(many.reads).toEqual([]);
    expect(f.created).toEqual([]);
  });

  it('counts uploads against the limits of knowledge.*', async () => {
    const big = uploaded([{ name: 'big.md', content: 'x'.repeat(10_001) }]);
    const f = fakes(DOCS, { uploads: big.rows });
    await expect(
      buildProjectIndex(
        f.scope,
        { ...f.deps, evidence: big.evidence },
        input({ dataClass: 'internal' }),
      ),
    ).rejects.toEqual(new KnowledgeError('file_too_large'));

    const pdf = uploaded([{ name: 'x.pdf', content: 'p'.repeat(1001) }]);
    const g = fakes(DOCS, { uploads: pdf.rows });
    await expect(
      buildProjectIndex(
        g.scope,
        { ...g.deps, reader: fakeReader().reader, evidence: pdf.evidence },
        input({ dataClass: 'internal' }),
      ),
    ).rejects.toEqual(new KnowledgeError('document_too_large'));

    const many = uploaded([
      { name: 'a.md', content: 'a' },
      { name: 'b.md', content: 'b' },
    ]);
    const h = fakes(DOCS, { uploads: many.rows });
    await expect(
      buildProjectIndex(
        h.scope,
        { ...h.deps, evidence: many.evidence },
        input({ dataClass: 'internal', limits: { ...LIMITS, max_files: 3 } }),
      ),
    ).rejects.toEqual(new KnowledgeError('too_many_files'));

    const office = uploaded([{ name: 'a.docx', content: 'a' }]);
    const k = fakes(DOCS, { uploads: office.rows });
    await expect(
      buildProjectIndex(
        k.scope,
        { ...k.deps, evidence: office.evidence },
        input({ dataClass: 'internal' }),
      ),
    ).rejects.toEqual(new KnowledgeError('reader_unavailable'));
  });
});
