// X05 PR 2b on a real knowledge-db (design/ADR-M114, QUESTIONS #766, #771; `pnpm test:knowledge`):
// the cache of converted text in the project's schema of the pgvector store.
// - A schema of an earlier version gets `index_versions.reader_version` and `converted_texts` from
//   `ensureProject`; until then the sweep and a delete work without them.
// - `putConvertedText` / `getConvertedText`: by file hash, format and reader version; a second
//   write keeps the first; checked values only.
// - The project's read role (a run's tool) cannot read the cache.
// - `deleteIndexVersion` removes the texts only this version (of its reader version) held; the
//   sweep removes texts no version holds once older than the cut-off; `dropProject` removes all.
import crypto from 'node:crypto';

import {
  PgVectorKnowledgeStore,
  projectRole,
  projectSchema,
} from '@sdlc/adapter-knowledge-pgvector';
import { KnowledgeError } from '@sdlc/contracts';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const superUrl = process.env.SDLC_KNOWLEDGE_TEST_URL;
const TENANT = '11111111-1111-4111-8111-111111111111';
const MODEL = 'bge-m3';
const R1 = 'weknora-0.9.1-sdlc.1';
const R2 = 'weknora-0.9.2-sdlc.1';
const sha = (text: string) => crypto.createHash('sha256').update(text).digest('hex');
const chunk = (text: string) => sha(`${MODEL}\n${text}`);

describe.skipIf(!superUrl)('X05 PR 2b live: the cache of converted text', () => {
  let admin: pg.Client;
  let store: PgVectorKnowledgeStore;
  const password = crypto.randomBytes(24).toString('hex');
  const project = crypto.randomUUID();
  const schema = projectSchema(project);

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: superUrl });
    await admin.connect();
    await admin.query(`ALTER ROLE knowledge LOGIN NOSUPERUSER CREATEROLE PASSWORD '${password}'`);
    const url = new URL(superUrl!);
    url.username = 'knowledge';
    url.password = password;
    store = new PgVectorKnowledgeStore({ connectionString: url.toString() });
  });
  afterAll(async () => {
    await store?.dropProject(project).catch(() => undefined);
    await store?.close();
    await admin?.end();
  });

  const text = (markdown: string, fileSha256: string, readerVersion = R1) => ({
    tenantId: TENANT,
    projectId: project,
    fileSha256,
    format: 'docx' as const,
    readerVersion,
    markdown,
    sheets: 0,
    rows: 0,
  });
  const key = (fileSha256: string, readerVersion = R1, format = 'docx' as const) => ({
    projectId: project,
    fileSha256,
    format,
    readerVersion,
  });
  const version = async (indexId: string, readerVersion: string, files: string[]) => {
    await store.putChunks({
      tenantId: TENANT,
      projectId: project,
      model: MODEL,
      chunks: [{ sha256: chunk('c'), text: 'c', embedding: [1, 0] }],
    });
    await store.putIndexVersion({
      tenantId: TENANT,
      projectId: project,
      indexId,
      baseSha: 'a'.repeat(40),
      model: MODEL,
      readerVersion,
      documents: files.map((file, i) => ({
        path: `spec/${String(i)}.docx`,
        contentSha256: file,
        chunks: [chunk('c')],
      })),
    });
  };
  const cached = async () =>
    (
      await admin.query<{ file_sha256: string; reader_version: string }>(
        `SELECT file_sha256, reader_version FROM ${schema}.converted_texts
          ORDER BY file_sha256, reader_version`,
      )
    ).rows.map((r) => `${r.file_sha256.slice(0, 4)}/${r.reader_version}`);

  it('a schema of an earlier version: the sweep works, ensureProject adds the cache', async () => {
    await store.ensureProject({ tenantId: TENANT, projectId: project });
    await admin.query(`DROP TABLE ${schema}.converted_texts`);
    await admin.query(`ALTER TABLE ${schema}.index_versions DROP COLUMN reader_version`);
    const old = crypto.randomUUID();
    await admin.query(
      `INSERT INTO ${schema}.index_versions (id, tenant_id, base_sha, model)
       VALUES ($1, $2, $3, $4)`,
      [old, TENANT, 'b'.repeat(40), MODEL],
    );
    expect(await store.deleteOrphanChunks(project, new Date(Date.now() + 60_000))).toBe(0);
    expect(await store.deleteIndexVersion(project, old)).toEqual({ chunks: 0 });
    await store.ensureProject({ tenantId: TENANT, projectId: project });
    const columns = await admin.query(
      `SELECT 1 FROM information_schema.columns
        WHERE table_schema = $1 AND table_name = 'index_versions' AND column_name = 'reader_version'`,
      [schema],
    );
    expect(columns.rowCount).toBe(1);
    expect(await cached()).toEqual([]);
  });

  it('stores a text by file hash, format and reader version; the first write stays', async () => {
    const file = sha('file-1');
    expect(await store.getConvertedText(key(file))).toBeUndefined();
    await store.putConvertedText({ ...text('# 要件\n\n承認者: 部長', file), sheets: 2, rows: 7 });
    await store.putConvertedText(text('another text', file));
    expect(await store.getConvertedText(key(file))).toEqual({
      markdown: '# 要件\n\n承認者: 部長',
      sheets: 2,
      rows: 7,
    });
    expect(await store.getConvertedText(key(file, R2))).toBeUndefined();
    expect(await store.getConvertedText({ ...key(file), format: 'pdf' })).toBeUndefined();
  });

  it('refuses values that are not codes, without echoing them', async () => {
    for (const bad of [
      () => store.getConvertedText(key('not-a-hash')),
      () => store.getConvertedText(key(sha('x'), '')),
      () => store.getConvertedText({ ...key(sha('x')), format: 'doc' as never }),
      () => store.putConvertedText({ ...text('SECRET-TEXT', sha('x')), tenantId: 'nope' }),
      () => store.putConvertedText({ ...text('SECRET-TEXT', sha('x')), rows: -1 }),
      () =>
        store.putIndexVersion({
          tenantId: TENANT,
          projectId: project,
          indexId: crypto.randomUUID(),
          baseSha: 'a'.repeat(40),
          model: MODEL,
          readerVersion: 'bad version; DROP',
          documents: [],
        }),
    ]) {
      const error = await bad().catch((e: unknown) => e);
      expect(error).toEqual(new KnowledgeError('store_unavailable'));
      expect(String(error)).not.toContain('SECRET-TEXT');
    }
  });

  it("the project's read role cannot read the cache, and still reads the index", async () => {
    const asRead = async (sql: string) => {
      await admin.query('BEGIN');
      try {
        await admin.query(`SET LOCAL ROLE ${projectRole(project)}`);
        return await admin.query(sql);
      } finally {
        await admin.query('ROLLBACK');
      }
    };
    await expect(asRead(`SELECT count(*) FROM ${schema}.converted_texts`)).rejects.toThrow(
      /permission denied/,
    );
    expect((await asRead(`SELECT count(*) FROM ${schema}.documents`)).rowCount).toBe(1);
  });

  it('a version records its reader version; deleting it removes the texts only it held', async () => {
    const [a, b, c] = [sha('file-a'), sha('file-b'), sha('file-c')];
    for (const file of [a, b, c]) await store.putConvertedText(text(`text of ${file}`, file));
    // The same file converted by another reader: held by no version of R2.
    await store.putConvertedText(text('old reader', a, R2));
    const v1 = crypto.randomUUID();
    const v2 = crypto.randomUUID();
    await version(v1, R1, [a, b]);
    await version(v2, R1, [b]);
    const recorded = await admin.query<{ reader_version: string }>(
      `SELECT reader_version FROM ${schema}.index_versions WHERE id = $1`,
      [v1],
    );
    expect(recorded.rows).toEqual([{ reader_version: R1 }]);
    await store.deleteIndexVersion(project, v1);
    // a: only v1 held it (R1) → gone. b: v2 holds it. c: no version yet (a build in progress) →
    // kept here, left to the sweep. a of R2 is another reader's text → left to the sweep.
    expect(await store.getConvertedText(key(a))).toBeUndefined();
    expect(await store.getConvertedText(key(b))).toBeDefined();
    expect(await store.getConvertedText(key(c))).toBeDefined();
    expect(await store.getConvertedText(key(a, R2))).toBeDefined();
  });

  it('the sweep removes texts no version of their reader version holds, after the cut-off', async () => {
    const [b, c] = [sha('file-b'), sha('file-c')];
    const before = await cached();
    expect(await store.deleteOrphanChunks(project, new Date(Date.now() - 3_600_000))).toBe(0);
    expect(await cached()).toEqual(before);
    // c (no version) and a of R2 (no R2 version) go; b stays (held by v2 with R1). Plus the
    // shared chunks of the earlier tests no version uses.
    await store.deleteOrphanChunks(project, new Date(Date.now() + 60_000));
    expect(await store.getConvertedText(key(b))).toBeDefined();
    expect(await store.getConvertedText(key(c))).toBeUndefined();
    expect(await cached()).toEqual([`${b.slice(0, 4)}/${R1}`]);
  });

  it('dropProject removes the cache with the schema', async () => {
    await store.dropProject(project);
    const tables = await admin.query('SELECT to_regclass($1) AS t', [`${schema}.converted_texts`]);
    expect(tables.rows).toEqual([{ t: null }]);
  });
});
