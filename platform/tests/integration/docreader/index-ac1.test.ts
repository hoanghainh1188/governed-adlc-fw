// X05 PR 2b, D-08 X05 AC1 (design/ADR-M114, ADR-M89 §2.3): the index of a project's Office and PDF
// files from end to end. `pnpm test:docreader` (SDLC_DOCREADER_TEST=1; CI job `sandbox-image`).
// The real `docreader` image converts the Japanese fixtures (fixtures/README.md), the indexer
// chunks them as Markdown, a throw-away `knowledge-db` (the compose file's pgvector image and init
// script) stores them, and a deterministic embedder (hashed character bigrams) stands in for the
// model. For each fixture, one Japanese question finds the right passage in the top 5.
// - The index holds the reader version, and every chunk keeps its fixture's path.
// - A second build of a new commit with the same files reads the cache: no conversion.
// - X15 (ADR-M89 §2.3): the workbook's rows stay whole in its chunks, so the warehouse codes, cut
//   in two before X15, are found.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { HttpDocumentReader } from '@sdlc/adapter-docreader';
import {
  PgVectorKnowledgeReader,
  PgVectorKnowledgeStore,
  projectSchema,
} from '@sdlc/adapter-knowledge-pgvector';
import { GitHostError, type ConvertedFormat, type DocumentReader } from '@sdlc/contracts';
import { Redacted } from '@sdlc/secrets';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { TenantScope } from '../../../packages/core/src/db/tenant-scope.js';
import { buildProjectIndex } from '../../../packages/core/src/knowledge/indexer.js';
import { repoRoot } from '../../workspace/helpers';

const enabled = process.env.SDLC_DOCREADER_TEST === '1';
const suffix = crypto.randomBytes(4).toString('hex');
const FIXTURES = path.join(__dirname, 'fixtures');
const TENANT = '11111111-1111-4111-8111-111111111111';
const PROJECT = crypto.randomUUID();
const MODEL = 'bigram-test';
const DIMENSIONS = 512;

const FILES: Record<string, string> = {
  'docs/requirements-ja.docx': 'requirements-ja.docx',
  'docs/tables-ja.xlsx': 'tables-ja.xlsx',
  'docs/minutes-ja.pdf': 'minutes-ja.pdf',
  'docs/slides-ja.pptx': 'slides-ja.pptx',
};
const MARKDOWN: Record<string, string> = {
  'README.md': '# 倉庫の案内\n\n本リポジトリは受注・在庫管理システムの設計資料を置く。\n',
};

/** Questions on the fixtures, the file that answers each one and a phrase of the right passage. */
const QUESTIONS = [
  {
    question: '受注金額が50万円以上の受注は誰の承認が必要ですか',
    path: 'docs/requirements-ja.docx',
    passage: '部長承認',
  },
  {
    question: '受注明細の数量は1以上いくつ以下ですか',
    path: 'docs/tables-ja.xlsx',
    passage: '1以上9999以下',
  },
  {
    // X15: this row was cut in two at `chunk_chars: 400` before X15.
    question: '在庫移動履歴の倉庫コード（warehouse_code）の値は何ですか',
    path: 'docs/tables-ja.xlsx',
    passage: 'TKY, OSK, FKO',
  },
  {
    question: '棚卸差異の理由コード一覧はいつまでに作成しますか',
    path: 'docs/minutes-ja.pdf',
    passage: 'RSN-01',
  },
  {
    question: '本稼働の予定日はいつですか',
    path: 'docs/slides-ja.pptx',
    passage: '2027年5月6日',
  },
] as const;

/** Deterministic stand-in for the model: character bigrams hashed into a unit vector. */
function embed(text: string): number[] {
  const vector = new Array<number>(DIMENSIONS).fill(0);
  const chars = [...text.replace(/\s+/g, '')];
  for (let i = 0; i + 1 < chars.length; i += 1) {
    const digest = crypto
      .createHash('sha256')
      .update(`${chars[i]}${chars[i + 1]}`)
      .digest();
    vector[digest.readUInt32BE(0) % DIMENSIONS]! += 1;
  }
  const norm = Math.hypot(...vector) || 1;
  return vector.map((v) => v / norm);
}

function docker(...args: string[]): string {
  return execFileSync('docker', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function startDocreader(image: string, name: string): Promise<string> {
  docker(
    'run',
    '-d',
    '--name',
    name,
    '--read-only',
    '--tmpfs',
    '/tmp:size=64m',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--memory',
    '1g',
    '-p',
    '127.0.0.1::8080',
    image,
  );
  const port = docker('port', name, '8080/tcp').split('\n')[0]!.split(':').pop()!;
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 120; i += 1) {
    try {
      if ((await fetch(`${base}/health`)).ok) return base;
    } catch {
      // not listening yet
    }
    await wait(250);
  }
  throw new Error(`docreader ${name} did not start`);
}

/** A throw-away knowledge-db as in `test-knowledge.sh`: the compose image and its init script. */
async function startKnowledgeDb(name: string, password: string): Promise<number> {
  const deploy = path.join(repoRoot(), 'platform/deploy');
  const compose = fs.readFileSync(path.join(deploy, 'docker-compose.yml'), 'utf8');
  const image = /^ {4}image: (pgvector\/pgvector:\S+@sha256:[0-9a-f]+)$/m.exec(compose)?.[1];
  if (!image) throw new Error('pgvector image not found in docker-compose.yml');
  docker(
    'run',
    '-d',
    '--name',
    name,
    '-e',
    'POSTGRES_USER=postgres',
    '-e',
    `POSTGRES_PASSWORD=${password}`,
    '-v',
    `${path.join(deploy, 'knowledge-db/init')}:/docker-entrypoint-initdb.d:ro`,
    '-p',
    '127.0.0.1::5432',
    image,
  );
  for (let i = 0; i < 240; i += 1) {
    try {
      docker(
        'exec',
        name,
        'pg_isready',
        '-q',
        '-h',
        '127.0.0.1',
        '-U',
        'postgres',
        '-d',
        'knowledge',
      );
      return Number(docker('port', name, '5432/tcp').split('\n')[0]!.split(':').pop());
    } catch {
      await wait(500);
    }
  }
  throw new Error(`knowledge-db ${name} did not start`);
}

/** The `knowledgeIndexes` rows in memory: the platform database is not part of this test. */
function memoryScope() {
  const rows: { id: string; baseSha: string; readerVersion: string }[] = [];
  const knowledgeIndexes = {
    findReady: (_p: string, baseSha: string, _m: string, _k: string, readerVersion = '') =>
      Promise.resolve(
        rows
          .filter((r) => r.baseSha === baseSha && r.readerVersion === readerVersion)
          .map((r) => ({ ...r, documents: 0, chunks: 0 }))[0],
      ),
    create: (input: {
      id: string;
      baseSha: string;
      documents: number;
      chunks: number;
      readerVersion?: string;
    }) => {
      const row = {
        id: input.id,
        baseSha: input.baseSha,
        readerVersion: input.readerVersion ?? '',
      };
      rows.push(row);
      return Promise.resolve({ ...row, documents: input.documents, chunks: input.chunks });
    },
    recordUse: () => Promise.resolve(true),
  };
  return { rows, scope: { tenantId: TENANT, knowledgeIndexes } as unknown as TenantScope };
}

describe.skipIf(!enabled)('X05 AC1 live: Office and PDF files in the document index', () => {
  const dbName = `knowledge-db-${suffix}`;
  const readerName = `docreader-ac1-${suffix}`;
  const superPassword = crypto.randomBytes(24).toString('hex');
  const password = crypto.randomBytes(24).toString('hex');
  let image: string;
  let port: number;
  let admin: pg.Client;
  let store: PgVectorKnowledgeStore;
  let reader: DocumentReader;
  const conversions: ConvertedFormat[] = [];

  beforeAll(async () => {
    image = process.env.SDLC_DOCREADER_IMAGE ?? `sdlc-docreader:test-ac1-${suffix}`;
    if (!process.env.SDLC_DOCREADER_IMAGE) {
      execFileSync(
        'docker',
        ['build', '-q', '-t', image, path.join(repoRoot(), 'platform/apps/docreader')],
        { stdio: ['ignore', 'pipe', 'inherit'] },
      );
    }
    const [base, dbPort] = await Promise.all([
      startDocreader(image, readerName),
      startKnowledgeDb(dbName, superPassword),
    ]);
    port = dbPort;
    admin = new pg.Client({
      host: '127.0.0.1',
      port,
      user: 'postgres',
      password: superPassword,
      database: 'knowledge',
    });
    await admin.connect();
    await admin.query(`ALTER ROLE knowledge LOGIN NOSUPERUSER CREATEROLE PASSWORD '${password}'`);
    store = new PgVectorKnowledgeStore({
      connectionString: `postgres://knowledge:${password}@127.0.0.1:${String(port)}/knowledge`,
    });
    const http = new HttpDocumentReader({ url: base });
    reader = {
      version: () => http.version(),
      convert: (format, bytes, limits) => {
        conversions.push(format);
        return http.convert(format, bytes, limits);
      },
    };
  }, 900_000);

  afterAll(async () => {
    await store?.close();
    await admin?.end();
    for (const name of [readerName, dbName]) {
      try {
        docker('rm', '-f', name);
      } catch {
        // already gone
      }
    }
    if (!process.env.SDLC_DOCREADER_IMAGE) {
      try {
        docker('image', 'rm', '-f', image);
      } catch {
        // in use by another test file
      }
    }
  });

  const deps = () => ({
    gitHost: {
      listPaths: () => Promise.resolve([...Object.keys(MARKDOWN), ...Object.keys(FILES)].sort()),
      getFileAtCommit: (_ref: unknown, file: string) =>
        file in MARKDOWN
          ? Promise.resolve(MARKDOWN[file]!)
          : Promise.reject(new GitHostError('not_found')),
      getFileBytesAtCommit: (_ref: unknown, file: string) =>
        file in FILES
          ? Promise.resolve(new Uint8Array(fs.readFileSync(path.join(FIXTURES, FILES[file]!))))
          : Promise.reject(new GitHostError('not_found')),
    },
    store,
    reader,
    embedder: {
      embed: (_key: unknown, _model: string, inputs: readonly string[]) =>
        Promise.resolve(inputs.map(embed)),
    },
  });
  const input = (baseSha: string) => ({
    ref: { owner: 'o', name: 'r' },
    projectId: PROJECT,
    baseSha,
    model: MODEL,
    key: new Redacted('sk-run-key-canary'),
    runId: crypto.randomUUID(),
    intentId: crypto.randomUUID(),
    limits: {
      max_files: 50,
      max_file_bytes: 262_144,
      max_total_bytes: 4_194_304,
      max_chunks: 2000,
      chunk_chars: 400,
      embed_batch: 16,
      converted: {
        formats: ['docx', 'xlsx', 'pptx', 'pdf'] as ConvertedFormat[],
        max_file_bytes: 20_971_520,
        max_chars: 2_000_000,
        max_total_chars: 5_000_000,
        max_sheets: 20,
        max_rows: 20_000,
        timeout_ms: 60_000,
      },
      uploads: { max_documents: 100, max_total_bytes: 209_715_200 },
    },
    now: new Date(),
  });

  it('indexes the four fixtures; each question finds its passage in the top 5', async () => {
    const memory = memoryScope();
    const built = await buildProjectIndex(memory.scope, deps(), input('a'.repeat(40)));
    expect(built.reused).toBe(false);
    expect(built.documents).toBe(5);
    expect(built.chunks).toBeGreaterThan(5);
    expect([...conversions].sort()).toEqual(['docx', 'pdf', 'pptx', 'xlsx']);
    expect(memory.rows[0]!.readerVersion).toBe(await reader.version());

    const search = new PgVectorKnowledgeReader({
      host: '127.0.0.1',
      port,
      database: 'knowledge',
      user: 'postgres',
      password: superPassword,
      schema: projectSchema(PROJECT),
    });
    try {
      for (const q of QUESTIONS) {
        const hits = await search.search({
          indexId: built.indexId,
          model: MODEL,
          embedding: embed(q.question),
          limit: 5,
        });
        const found = hits.find((hit) => hit.path === q.path && hit.text.includes(q.passage));
        expect(found, `${q.path}: ${q.question}`).toBeDefined();
      }
    } finally {
      await search.close();
    }

    // X15 AC1: every line of a chunk of the workbook is a whole row of its converted text.
    const schema = projectSchema(PROJECT);
    const markdown = await admin.query<{ markdown: string }>(
      `SELECT markdown FROM ${schema}.converted_texts WHERE format = 'xlsx'`,
    );
    const rows = new Set(markdown.rows[0]!.markdown.split('\n'));
    const chunks = await admin.query<{ text: string }>(
      `SELECT c.text FROM ${schema}.document_chunks dc
         JOIN ${schema}.documents d ON d.index_id = dc.index_id AND d.doc_id = dc.doc_id
         JOIN ${schema}.chunks c ON c.sha256 = dc.chunk_sha256
        WHERE dc.index_id = $1 AND d.path = 'docs/tables-ja.xlsx' ORDER BY dc.ord`,
      [built.indexId],
    );
    expect(chunks.rows.length).toBeGreaterThan(1);
    for (const { text } of chunks.rows) {
      for (const line of text.split('\n')) expect(rows.has(line), line).toBe(true);
    }
  }, 300_000);

  it('a new commit with the same files reads the cache, not the reader', async () => {
    conversions.length = 0;
    const memory = memoryScope();
    const built = await buildProjectIndex(memory.scope, deps(), input('b'.repeat(40)));
    expect(built.reused).toBe(false);
    expect(built.documents).toBe(5);
    expect(conversions).toEqual([]);
  }, 300_000);
});
