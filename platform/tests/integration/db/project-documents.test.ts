// X05 PR 3a on a live PostgreSQL (design/ADR-M89 §2.8, QUESTIONS #781–#785): uploading, listing
// and removing a project's documents, through core and through the API. Who may (rule M38, no
// role → not found), the data class and the AI record, the formats and limits, the same bytes
// twice, the objects in the evidence store, the audit events, trigger SDA34, row-level security,
// and that no name or text reaches a table (R030, R031). The evidence store is an in-memory fake.
import {
  EvidenceError,
  type DataClass,
  type EvidenceGetOptions,
  type EvidenceStore,
  type StoredEvidence,
} from '@sdlc/contracts';
import { loadProjectConfig } from '@sdlc/config';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createApp, type ApiDeps } from '../../../apps/api/src/app.js';
import { issueApiToken } from '../../../packages/core/src/admin/tokens.js';
import { DbError } from '../../../packages/core/src/db/errors.js';
import { parseTenantId } from '../../../packages/core/src/db/tenant-id.js';
import type { TenantScope } from '../../../packages/core/src/db/tenant-scope.js';
import { ProjectDocumentError } from '../../../packages/core/src/knowledge/upload-errors.js';
import {
  listProjectDocuments,
  removeProjectDocument,
  uploadProjectDocument,
} from '../../../packages/core/src/knowledge/uploads.js';
import { tokenIssuedAt } from '../token-clock.js';
import { sha256 } from './memory-evidence-store.js';
import { createTestDatabase, describeDb, type TestDatabase } from './helpers.js';

/** Keys as SeaweedFS holds them: `documents/<tenant>/<path>`; a taken key is refused. */
class DocumentStore implements EvidenceStore {
  readonly objects = new Map<string, Buffer>();
  down = false;

  put(tenantId: string, path: string, content: Buffer): Promise<StoredEvidence> {
    if (this.down) return Promise.reject(new EvidenceError('unavailable'));
    const key = `documents/${tenantId}/${path}`;
    if (this.objects.has(key)) return Promise.reject(new EvidenceError('exists'));
    this.objects.set(key, Buffer.from(content));
    return Promise.resolve({
      uri: `s3://evidence/${key}`,
      sha256: sha256(content),
      sizeBytes: content.length,
    });
  }

  get(uri: string, options: EvidenceGetOptions = {}): Promise<Buffer> {
    const body = this.objects.get(uri.slice('s3://evidence/'.length));
    if (!body) return Promise.reject(new EvidenceError('not_found'));
    if (options.maxBytes !== undefined && body.length > options.maxBytes) {
      return Promise.reject(new EvidenceError('too_large'));
    }
    return Promise.resolve(body);
  }
}

const XLSX = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('sheet')]);
const PDF = Buffer.from('%PDF-1.7\n1 0 obj\n', 'latin1');
const NAME = '要件定義書（顧客A）.xlsx';

const codeOf = async (work: Promise<unknown>): Promise<string> => {
  try {
    await work;
  } catch (error) {
    if (error instanceof ProjectDocumentError || error instanceof DbError) return error.code;
    throw error;
  }
  return 'ok';
};

describeDb('X05 PR 3a: documents uploaded to a project on PostgreSQL', () => {
  let db: TestDatabase;
  let scope: TenantScope;
  let other: TenantScope;
  let store: DocumentStore;
  let app: Awaited<ReturnType<typeof createApp>>;
  let projectId = '';
  const users = {} as Record<'a' | 'pm' | 'b' | 'viewer' | 'outsider', string>;
  const tokens = {} as Record<keyof typeof users, string>;

  const upload = (
    who: keyof typeof users,
    content: Buffer,
    name = NAME,
    dataClass: DataClass = 'internal',
    projectSlug = 'shop',
  ) =>
    uploadProjectDocument(scope, store, {
      projectSlug,
      actorId: users[who],
      name,
      dataClass,
      content,
    });

  beforeAll(async () => {
    db = await createTestDatabase();
    const tenant = await db.app.system.createTenant({ slug: 'internal', name: 'Internal' });
    scope = db.app.forTenant(parseTenantId(tenant.id));
    const project = await scope.projects.create({
      slug: 'shop',
      name: 'Shop',
      git_provider: 'github',
      repo_full_name: 'acme/shop',
    });
    projectId = project.id;
    const roles = {
      a: 'person_a',
      pm: 'pm_brse',
      b: 'person_b',
      viewer: 'viewer',
      outsider: null,
    } as const;
    for (const [key, role] of Object.entries(roles) as [
      keyof typeof users,
      (typeof roles)[keyof typeof users],
    ][]) {
      const user = await scope.users.create({ display_name: key, email: `${key}@example.com` });
      users[key] = user.id;
      if (role) await scope.roleBindings.grant({ user_id: user.id, project_id: project.id, role });
      tokens[key] = (
        await issueApiToken(scope, { userId: user.id, name: key, now: tokenIssuedAt() })
      ).token;
    }
    await scope.projectAiRecords.save(projectId, {
      aiAllowed: 'yes',
      allowedDataClasses: ['internal', 'client_restricted'],
      prodLogsAllowed: 'no',
      disclosureFormat: 'standard_note',
      confirmedAt: null,
      recordRef: null,
      updatedBy: users.a,
      expectedVersion: 0,
      actorType: 'human',
    });
    // A second project without an AI record, and a second tenant with a project of the same slug.
    await scope.projects.create({
      slug: 'bare',
      name: 'Bare',
      git_provider: 'github',
      repo_full_name: 'acme/bare',
    });
    const bare = await scope.projects.getBySlug('bare');
    await scope.roleBindings.grant({ user_id: users.a, project_id: bare!.id, role: 'person_a' });
    const second = await db.app.system.createTenant({ slug: 'other', name: 'Other' });
    other = db.app.forTenant(parseTenantId(second.id));
    await other.projects.create({
      slug: 'shop',
      name: 'Shop',
      git_provider: 'github',
      repo_full_name: 'acme/shop',
    });
    store = new DocumentStore();
    app = await createApp({
      db: db.app as unknown as ApiDeps['db'],
      settings: { rateLimitPerMinute: 1000, authFailuresPerMinute: 1000 },
      now: () => new Date('2026-12-12T10:00:00.000Z'),
      evidence: { store, documentStore: store, maxItemBytes: 1024 },
    });
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.drop();
  });

  describe('core', () => {
    let firstId = '';

    it('uploads: two objects, a row of codes and IDs, an audit event', async () => {
      const result = await upload('a', XLSX);
      expect(result.created).toBe(true);
      expect(result.name).toBe(NAME);
      const doc = result.document;
      firstId = doc.id;
      expect(doc).toMatchObject({
        project_id: projectId,
        sha256: sha256(XLSX),
        bytes: String(XLSX.length),
        format: 'xlsx',
        data_class: 'internal',
        uploaded_by: users.a,
        removed_at: null,
        purged_at: null,
      });
      const prefix = `s3://evidence/documents/${scope.tenantId}/${projectId}/${doc.id}`;
      expect(doc.storage_uri).toBe(`${prefix}.bin`);
      expect(doc.name_uri).toBe(`${prefix}.name`);
      expect(await store.get(doc.storage_uri)).toEqual(XLSX);
      expect((await store.get(doc.name_uri)).toString('utf8')).toBe(NAME);
      const events = await scope.audit.listForEntity(projectId, ['knowledge.document_uploaded']);
      expect(events.map((e) => e.payload)).toEqual([
        {
          document_id: doc.id,
          sha256: sha256(XLSX),
          bytes: XLSX.length,
          format: 'xlsx',
          data_class: 'internal',
        },
      ]);
    });

    it('the same bytes again: the same document, nothing stored', async () => {
      const objects = store.objects.size;
      const again = await upload('pm', XLSX, 'other name.xlsx');
      expect(again.created).toBe(false);
      expect(again.document.id).toBe(firstId);
      expect(again.name).toBe(NAME);
      expect(store.objects.size).toBe(objects);
      // The same bytes with another data class are refused: the class is never changed silently.
      expect(await codeOf(upload('pm', XLSX, 'other name.xlsx', 'client_restricted'))).toBe(
        'data_class_differs',
      );
      expect(store.objects.size).toBe(objects);
    });

    it('who: write roles upload; the viewer, Person B and an outsider do not', async () => {
      expect(await codeOf(upload('b', PDF, 'a.pdf'))).toBe('forbidden');
      expect(await codeOf(upload('viewer', PDF, 'a.pdf'))).toBe('forbidden');
      expect(await codeOf(upload('outsider', PDF, 'a.pdf'))).toBe('project_not_found');
      expect(await codeOf(upload('a', PDF, 'a.pdf', 'internal', 'nothing'))).toBe(
        'project_not_found',
      );
    });

    it('the data class: never prohibited, one the AI record allows; no record, no upload', async () => {
      expect(await codeOf(upload('a', PDF, 'a.pdf', 'prohibited'))).toBe('data_class_not_allowed');
      expect(await codeOf(upload('a', PDF, 'a.pdf', 'public'))).toBe('data_class_not_allowed');
      // client_confidential needs a confirmed record.
      expect(await codeOf(upload('a', PDF, 'a.pdf', 'client_confidential'))).toBe(
        'data_class_not_allowed',
      );
      expect(await codeOf(upload('a', PDF, 'a.pdf', 'internal', 'bare'))).toBe('ai_record_missing');
    });

    it('the format and the bytes: extension, content, empty, the per-file limit', async () => {
      expect(await codeOf(upload('a', PDF, 'a.txt'))).toBe('format_not_allowed');
      expect(await codeOf(upload('a', PDF, 'a/b.pdf'))).toBe('name_invalid');
      expect(await codeOf(upload('a', XLSX, 'a.pdf'))).toBe('document_invalid');
      expect(await codeOf(upload('a', Buffer.from([0xff, 0xfe]), 'a.md'))).toBe('document_invalid');
      expect(await codeOf(upload('a', Buffer.alloc(0), 'a.md'))).toBe('document_empty');
      // Markdown: knowledge.max_file_bytes (default 256 KiB).
      expect(await codeOf(upload('a', Buffer.alloc(262_145, 0x61), 'big.md'))).toBe(
        'document_too_large',
      );
    });

    it('the project limits: knowledge.uploads.max_total_bytes and max_documents', async () => {
      const configure = async (yaml: string, expectedVersion: number) => {
        const loaded = loadProjectConfig(yaml);
        if (!loaded.ok) throw new Error('bad test config');
        await scope.projectConfigs.save(projectId, {
          configYaml: yaml,
          configHash: loaded.configHash,
          updatedBy: null,
          expectedVersion,
        });
      };
      await configure(`knowledge:\n  uploads:\n    max_total_bytes: ${XLSX.length + 5}\n`, 0);
      expect(await codeOf(upload('a', PDF, 'second.pdf'))).toBe('too_many_bytes');
      await configure('knowledge:\n  uploads:\n    max_documents: 2\n', 1);
      expect((await upload('a', PDF, 'second.pdf')).created).toBe(true);
      expect(await codeOf(upload('a', Buffer.from('# Third\n'), 'third.md'))).toBe(
        'too_many_documents',
      );
      await configure('knowledge:\n  uploads:\n    max_documents: 100\n', 2);
    });

    it('lists oldest first, with the names; the viewer may list', async () => {
      const { documents } = await listProjectDocuments(scope, store, {
        projectSlug: 'shop',
        actorId: users.viewer,
      });
      expect(documents.map((d) => [d.name, d.document.format])).toEqual([
        [NAME, 'xlsx'],
        ['second.pdf', 'pdf'],
      ]);
      expect(
        await codeOf(
          listProjectDocuments(scope, store, { projectSlug: 'shop', actorId: users.outsider }),
        ),
      ).toBe('project_not_found');
      // Without a store: no names.
      const bare = await listProjectDocuments(scope, undefined, {
        projectSlug: 'shop',
        actorId: users.a,
      });
      expect(bare.documents.map((d) => d.name)).toEqual([null, null]);
    });

    it('removes once; later lists leave it out unless asked; the same bytes come back as new', async () => {
      expect(
        await codeOf(
          removeProjectDocument(scope, {
            projectSlug: 'shop',
            actorId: users.viewer,
            documentId: firstId,
          }),
        ),
      ).toBe('forbidden');
      const { document } = await removeProjectDocument(scope, {
        projectSlug: 'shop',
        actorId: users.pm,
        documentId: firstId,
      });
      expect(document.removed_by).toBe(users.pm);
      expect(document.removed_at).not.toBeNull();
      expect(
        await codeOf(
          removeProjectDocument(scope, {
            projectSlug: 'shop',
            actorId: users.a,
            documentId: firstId,
          }),
        ),
      ).toBe('document_removed');
      expect(
        await codeOf(
          removeProjectDocument(scope, {
            projectSlug: 'shop',
            actorId: users.a,
            documentId: '00000000-0000-4000-8000-000000000000',
          }),
        ),
      ).toBe('document_not_found');
      const events = await scope.audit.listForEntity(projectId, ['knowledge.document_removed']);
      expect(events.map((e) => e.payload)).toEqual([
        { document_id: firstId, sha256: sha256(XLSX) },
      ]);
      const active = await listProjectDocuments(scope, store, {
        projectSlug: 'shop',
        actorId: users.a,
      });
      expect(active.documents.map((d) => d.document.id)).not.toContain(firstId);
      const all = await listProjectDocuments(scope, store, {
        projectSlug: 'shop',
        actorId: users.a,
        includeRemoved: true,
      });
      expect(all.documents.map((d) => d.document.id)).toContain(firstId);
      // The removed objects stay (the purge deletes them, X05 PR 3c); a new upload is a new row.
      const back = await upload('a', XLSX);
      expect(back.created).toBe(true);
      expect(back.document.id).not.toBe(firstId);
    });

    it('a store that refuses: no row, no audit event', async () => {
      store.down = true;
      try {
        const before = (await scope.projectDocuments.list(projectId, { includeRemoved: true }))
          .length;
        expect(await codeOf(upload('a', Buffer.from('# Down\n'), 'down.md'))).toBe(
          'store_unavailable',
        );
        expect(
          (await scope.projectDocuments.list(projectId, { includeRemoved: true })).length,
        ).toBe(before);
      } finally {
        store.down = false;
      }
    });
  });

  describe('the table', () => {
    it('trigger SDA34: fixed columns, removed once, the use date never goes back', async () => {
      const [doc] = await scope.projectDocuments.list(projectId);
      const raw = db.appAs(scope.tenantId);
      const update = async (set: string, as = raw): Promise<string> => {
        try {
          await sql`UPDATE project_documents SET ${sql.raw(set)} WHERE id = ${doc!.id}`.execute(as);
          return 'ok';
        } catch (error) {
          return String((error as { code?: unknown }).code);
        }
      };
      // The application role may not write the fixed columns at all; the trigger stops the owner.
      expect(await update(`sha256 = '${'0'.repeat(64)}'`)).toBe('42501');
      expect(await update(`sha256 = '${'0'.repeat(64)}'`, db.owner)).toBe('SDA34');
      expect(await update(`data_class = 'public'`, db.owner)).toBe('SDA34');
      expect(await update(`last_used_at = now()`)).toBe('ok');
      expect(await update(`last_used_at = now() - interval '1 day'`)).toBe('SDA34');
      expect(await update(`removed_at = now()`)).toBe('ok');
      expect(await update(`removed_at = now() + interval '1 second'`)).toBe('SDA34');
      expect(await update(`purged_at = now(), purge_cause = 'retention'`)).toBe('ok');
      expect(await update(`purge_cause = 'archive'`)).toBe('SDA34');
      // No DELETE for the application role.
      expect(
        await sql`DELETE FROM project_documents WHERE id = ${doc!.id}`.execute(raw).then(
          () => 'ok',
          (error: unknown) => String((error as { code?: unknown }).code),
        ),
      ).toBe('42501');
    });

    it('holds no file name or text (R030, R031)', async () => {
      const rows = await sql<Record<string, unknown>>`SELECT * FROM project_documents`.execute(
        db.owner,
      );
      const text = JSON.stringify(rows.rows);
      expect(text).not.toContain('要件');
      expect(text).not.toContain('second.pdf');
      const audit = JSON.stringify(
        (await sql`SELECT payload FROM audit_log`.execute(db.owner)).rows,
      );
      expect(audit).not.toContain('要件');
    });

    it('another tenant sees nothing', async () => {
      const otherProject = await other.projects.getBySlug('shop');
      expect(await other.projectDocuments.list(otherProject!.id, { includeRemoved: true })).toEqual(
        [],
      );
      expect(await other.projectDocuments.list(projectId, { includeRemoved: true })).toEqual([]);
    });
  });

  describe('the API', () => {
    const send = async (
      method: 'GET' | 'POST' | 'DELETE',
      url: string,
      who: keyof typeof users | null,
      options: { body?: Buffer; headers?: Record<string, string> } = {},
    ) => {
      const reply = await app
        .getHttpAdapter()
        .getInstance()
        .inject({
          method,
          url,
          headers: {
            ...(who === null ? {} : { authorization: `Bearer ${tokens[who]}` }),
            ...options.headers,
          },
          ...(options.body === undefined ? {} : { payload: options.body }),
        });
      return {
        status: reply.statusCode,
        body: reply.json<
          Record<string, unknown> & { error?: { code: string; reason?: string; message: string } }
        >(),
      };
    };
    const octet = (name: string) => ({
      'content-type': 'application/octet-stream',
      'x-sdlc-document-name': encodeURIComponent(name),
    });

    it('POST: 201 with the document, then 200 for the same bytes', async () => {
      const body = Buffer.from('# API spec\n');
      const first = await send('POST', '/v1/projects/shop/documents?data_class=internal', 'a', {
        body,
        headers: octet('仕様.md'),
      });
      expect(first.status).toBe(201);
      expect(first.body).toMatchObject({
        project: { id: projectId, slug: 'shop' },
        created: true,
        document: { name: '仕様.md', format: 'md', bytes: body.length, sha256: sha256(body) },
      });
      const again = await send('POST', '/v1/projects/shop/documents?data_class=internal', 'pm', {
        body,
        headers: octet('仕様.md'),
      });
      expect(again.status).toBe(200);
      expect(again.body.created).toBe(false);
    });

    it('POST refusals: role, data class, name header, content type', async () => {
      const body = Buffer.from('# Other\n');
      const viewer = await send(
        'POST',
        '/v1/projects/shop/documents?data_class=internal',
        'viewer',
        {
          body,
          headers: octet('o.md'),
        },
      );
      expect([viewer.status, viewer.body.error?.code]).toEqual([403, 'forbidden']);
      const prohibited = await send(
        'POST',
        '/v1/projects/shop/documents?data_class=prohibited',
        'a',
        { body, headers: octet('o.md') },
      );
      expect([
        prohibited.status,
        prohibited.body.error?.code,
        prohibited.body.error?.reason,
      ]).toEqual([409, 'document_refused', 'data_class_not_allowed']);
      const noName = await send('POST', '/v1/projects/shop/documents?data_class=internal', 'a', {
        body,
        headers: { 'content-type': 'application/octet-stream' },
      });
      expect([noName.status, noName.body.error?.code]).toEqual([400, 'invalid_request']);
      const json = await send('POST', '/v1/projects/shop/documents?data_class=internal', 'a', {
        body: Buffer.from('{}'),
        headers: { 'content-type': 'application/json', 'x-sdlc-document-name': 'o.md' },
      });
      expect([json.status, json.body.error?.code]).toEqual([400, 'invalid_request']);
      const outsider = await send(
        'POST',
        '/v1/projects/shop/documents?data_class=internal',
        'outsider',
        {
          body,
          headers: octet('o.md'),
        },
      );
      expect([outsider.status, outsider.body.error?.code]).toEqual([404, 'project_not_found']);
    });

    it('a raw body on another route, or without a token, is refused before it is read', async () => {
      const elsewhere = await send('POST', '/v1/intents', 'a', {
        body: Buffer.alloc(100_000),
        headers: { 'content-type': 'application/octet-stream' },
      });
      expect(elsewhere.status).toBe(415);
      const anonymous = await send(
        'POST',
        '/v1/projects/shop/documents?data_class=internal',
        null,
        {
          body: Buffer.from('# x\n'),
          headers: octet('x.md'),
        },
      );
      expect(anonymous.status).toBe(415);
      const junk = await app
        .getHttpAdapter()
        .getInstance()
        .inject({
          method: 'POST',
          url: '/v1/projects/shop/documents?data_class=internal',
          headers: { ...octet('x.md'), authorization: 'Bearer junk' },
          payload: Buffer.from('# x\n'),
        });
      expect(junk.statusCode).toBe(401);
    });

    it('GET lists; DELETE removes', async () => {
      const list = await send('GET', '/v1/projects/shop/documents', 'viewer');
      expect(list.status).toBe(200);
      const documents = list.body.documents as { id: string; name: string | null }[];
      const target = documents.find((d) => d.name === '仕様.md');
      expect(target).toBeDefined();
      const removed = await send('DELETE', `/v1/projects/shop/documents/${target!.id}`, 'a');
      expect(removed.status).toBe(200);
      expect(removed.body.document).toMatchObject({ id: target!.id, removed: true });
      const after = await send('GET', '/v1/projects/shop/documents?include_removed=true', 'a');
      expect(
        (after.body.documents as { id: string; removed: boolean }[]).find(
          (d) => d.id === target!.id,
        ),
      ).toMatchObject({ removed: true });
      const again = await send('DELETE', `/v1/projects/shop/documents/${target!.id}`, 'a');
      expect([again.status, again.body.error?.code]).toEqual([409, 'document_refused']);
      const bad = await send('DELETE', '/v1/projects/shop/documents/12', 'a');
      expect(bad.status).toBe(400);
    });
  });
});
