// D-08 H03b on a live PostgreSQL: client purge after grace, hold blocks completion, terminal
// `client_data.deleted` + tenant `purged` (ADR-M97 §2; D-08 H03b AC1–AC3).
import { EvidenceError, type EvidenceKeyPage, type EvidenceRetentionStore } from '@sdlc/contracts';
import { createSimplePolicyEngine } from '@sdlc/adapter-policy-simple';
import { loadProjectConfig } from '@sdlc/config';
import { sql } from 'kysely';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';

import { parseTenantId } from '../../../packages/core/src/db/tenant-id.js';
import type { TenantScope } from '../../../packages/core/src/db/tenant-scope.js';
import type { RegistryDeps } from '../../../packages/core/src/registry/effective-config.js';
import {
  runClientPurgePass,
  type ClientPurgeSettings,
} from '../../../packages/core/src/retention/client-purge-pass.js';
import { addDays } from '../../../packages/core/src/retention/rules.js';
import { createTestDatabase, describeDb, tamper, type TestDatabase } from './helpers.js';

const T0 = new Date('2026-01-01T00:00:00.000Z');
const DAY_MS = 86_400_000;
const SHA = (s: string) =>
  Buffer.from(s.padEnd(32, '0')).toString('hex').slice(0, 64).padEnd(64, 'a');

const registryDeps: RegistryDeps = {
  policyFactory: (config) => createSimplePolicyEngine({ config }),
  now: () => T0,
};

class FakeStore implements EvidenceRetentionStore {
  readonly files = new Map<string, { versions: number; legalHold: boolean }>();
  readonly calls: string[] = [];

  write(uri: string, versions = 1): void {
    this.files.set(uri, { versions, legalHold: false });
  }

  deleteAllVersions(uri: string, options: { readonly bypassLock: boolean }): Promise<number> {
    this.calls.push(`delete:${options.bypassLock ? 'bypass' : 'plain'}:${uri}`);
    const file = this.files.get(uri);
    if (!file) return Promise.resolve(0);
    if (file.legalHold) return Promise.reject(new EvidenceError('forbidden'));
    this.files.delete(uri);
    return Promise.resolve(file.versions);
  }

  setLegalHold(uri: string, on: boolean): Promise<number> {
    const file = this.files.get(uri);
    if (!file) return Promise.resolve(0);
    file.legalHold = on;
    return Promise.resolve(file.versions);
  }

  extendLock(): Promise<number> {
    return Promise.resolve(0);
  }

  listKeys(): Promise<EvidenceKeyPage> {
    return Promise.resolve({ keys: [], next: null });
  }
}

const SETTINGS: ClientPurgeSettings = {
  mode: 'purge',
  bucket: 'evidence',
  batch: 200,
  graceDays: 14,
};

interface World {
  readonly scope: TenantScope;
  readonly tenantId: string;
  readonly projectId: string;
  readonly userId: string;
}

describeDb('H03b: client purge pass on PostgreSQL', () => {
  let t: TestDatabase;
  let store: FakeStore;
  let logs: { level: string; event: string; fields: Record<string, unknown> }[];
  let n = 0;

  beforeAll(async () => {
    t = await createTestDatabase();
  }, 60_000);
  afterAll(async () => {
    await t?.drop();
  });
  beforeEach(() => {
    store = new FakeStore();
    logs = [];
  });

  async function world(): Promise<World> {
    const slug = `h03b-${++n}`;
    const tenant = await t.app.system.createTenant({ slug, name: slug });
    const scope = t.app.forTenant(parseTenantId(tenant.id));
    const project = await scope.projects.create({
      slug: 'shop',
      name: 'Shop',
      git_provider: 'github',
      repo_full_name: `${slug}/shop`,
    });
    const user = await scope.users.create({
      display_name: 'Alice Example',
      email: `alice-${n}@example.com`,
    });
    const loaded = loadProjectConfig('');
    if (!loaded.ok) throw new Error('default configuration must load');
    await scope.projectConfigs.save(project.id, {
      configYaml: '',
      configHash: loaded.configHash,
      updatedBy: user.id,
      expectedVersion: 0,
      cause: 'upload',
    });
    return { scope, tenantId: tenant.id, projectId: project.id, userId: user.id };
  }

  async function approve(scope: TenantScope, at: Date, operatorId: string): Promise<void> {
    await scope.audit.append({
      action: 'client_data.deletion_approved',
      actorType: 'human',
      actorId: operatorId,
      entityId: scope.tenantId,
      payload: { operator_id: operatorId, confirmed_scope: 'all_projects' },
      occurredAt: at,
    });
  }

  async function pending(w: World, approvedAt: Date): Promise<void> {
    await sql`UPDATE tenants SET status = ${'pending_deletion'} WHERE id = ${w.tenantId}`.execute(
      t.appAs(w.tenantId),
    );
    await approve(w.scope, approvedAt, w.userId);
  }

  async function finishedIntent(w: World, status: 'done' | 'running', at: Date) {
    const created = await w.scope.intents.create(
      {
        projectId: w.projectId,
        title: 'Cancel an order',
        createdBy: w.userId,
        riskTier: 'medium',
        dataClass: 'internal',
      },
      registryDeps,
    );
    if (status === 'done') {
      await tamper(
        t.name,
        `UPDATE intents SET status = 'done', current_gate = NULL, gate_entered_at = NULL,
         updated_at = $1 WHERE id = $2`,
        [at, created.id],
      );
    }
    return created;
  }

  async function diffItem(w: World, intentId: string, at: Date) {
    const uri = `s3://evidence/diffs/${w.tenantId}/${intentId}/${crypto.randomUUID()}.patch`;
    const row = await w.scope.evidenceItems.record({
      intentId,
      runId: null,
      kind: 'diff',
      storageUri: uri,
      sha256: SHA(uri),
      sizeBytes: 10,
    });
    await tamper(t.name, 'UPDATE evidence_items SET created_at = $1 WHERE id = $2', [at, row.id]);
    store.write(uri, 2);
    return { id: row.id, uri };
  }

  const pass = (now: Date, settings: Partial<ClientPurgeSettings> = {}) =>
    runClientPurgePass({
      db: t.app,
      store,
      logger: { log: (level, event, fields = {}) => logs.push({ level, event, fields }) },
      now: () => now,
      settings: { ...SETTINGS, ...settings },
    });

  it('AC1: after grace, purges evidence with bypass, anonymizes, and sets purged', async () => {
    const w = await world();
    await pending(w, T0);
    const intent = await finishedIntent(w, 'done', T0);
    const item = await diffItem(w, intent.id, T0);
    const token = await w.scope.apiTokens.create({
      user_id: w.userId,
      token_hash: SHA(`token-${w.tenantId}`),
      name: 'cli',
      expires_at: new Date(Date.now() + 30 * DAY_MS),
    });

    const early = await pass(addDays(T0, 13));
    expect(early.tenantsDue).toBe(0);
    expect(store.files.has(item.uri)).toBe(true);

    const result = await pass(addDays(T0, 14));
    expect(result.tenantsDue).toBe(1);
    expect(result.tenantsPurged).toBe(1);
    expect(result.evidencePurged).toBe(1);
    expect(store.files.has(item.uri)).toBe(false);
    expect(store.calls.some((c) => c.startsWith('delete:bypass:'))).toBe(true);

    const tenant = await t.app.system.getTenant(parseTenantId(w.tenantId));
    expect(tenant?.status).toBe('purged');
    const user = await w.scope.users.getById(w.userId);
    expect(user?.email).toBe(`deleted-${w.userId}@redacted.invalid`);
    const revoked = await w.scope.apiTokens.getById(token.id);
    expect(revoked?.revoked_at).not.toBeNull();

    const deleted = await w.scope.audit.listForEntity(w.tenantId, ['client_data.deleted']);
    expect(deleted).toHaveLength(1);
    expect(deleted[0]?.payload).toMatchObject({
      evidence_files_purged: 1,
      users_anonymized: 1,
      // X08a (QUESTIONS #725): the intent's title and description, and so its search vector.
      intents_scrubbed: 1,
    });
    expect(await w.scope.intents.getById(intent.id)).toMatchObject({
      title: `Redacted intent ${intent.code}`,
      description: '',
    });
    const started = await w.scope.audit.listForEntity(w.tenantId, ['client_data.deletion_started']);
    expect(started).toHaveLength(1);
  });

  it('U10 fix (migration 0064): purges uploaded plan files of finished intents with bypass before completing', async () => {
    const w = await world();
    await pending(w, T0);
    const intent = await finishedIntent(w, 'done', T0);
    const sha256 = SHA(`plan-${w.tenantId}`);
    const uri = `s3://evidence/plans/${w.tenantId}/${intent.id}/${sha256}.yaml`;
    const plan = await w.scope.plans.submit(intent.id, {
      actorType: 'human',
      actorId: w.userId,
      plannedFiles: ['src/orders.ts'],
      planSha256: sha256,
      uploaded: { storageUri: uri, allowedTools: ['file_editor'] },
    });
    store.write(uri, 1);

    const result = await pass(addDays(T0, 14));
    expect(result.evidencePurged).toBe(1);
    expect(result.tenantsPurged).toBe(1);
    expect(store.files.has(uri)).toBe(false);
    expect(store.calls).toContain(`delete:bypass:${uri}`);
    const purged = await w.scope.audit.listForEntity(intent.id, ['evidence.purged']);
    expect(purged.map((e) => e.payload)).toEqual([
      {
        plan_id: plan.id,
        plan_version: plan.version,
        kind: 'plan',
        sha256,
        versions: 1,
        cause: 'client_deletion',
      },
    ]);
  });

  it('AC2: an active hold blocks completion and records purge_blocked_by_hold', async () => {
    const w = await world();
    await pending(w, T0);
    const held = await finishedIntent(w, 'done', T0);
    const open = await finishedIntent(w, 'running', T0);
    const heldItem = await diffItem(w, held.id, T0);
    const openItem = await diffItem(w, open.id, T0);
    await w.scope.evidenceHolds.create({
      intentId: held.id,
      heldBy: w.userId,
      reasonRef: 'https://example.test/hold',
    });

    const result = await pass(addDays(T0, 14));
    expect(result.tenantsBlocked).toBe(1);
    expect(result.tenantsPurged).toBe(0);
    expect(store.files.has(heldItem.uri)).toBe(true);
    expect(store.files.has(openItem.uri)).toBe(true);

    const blocked = await w.scope.audit.listForEntity(w.tenantId, [
      'client_data.purge_blocked_by_hold',
    ]);
    expect(blocked).toHaveLength(1);
    expect(blocked[0]?.payload).toMatchObject({ open_intents: 1, active_holds: 1 });
    const blockedTenant = await t.app.system.getTenant(parseTenantId(w.tenantId));
    expect(blockedTenant?.status).toBe('pending_deletion');
    expect(await w.scope.audit.listForEntity(w.tenantId, ['client_data.deleted'])).toEqual([]);
  });

  it('AC3: client_data.deleted is the last client_data event before purged', async () => {
    const w = await world();
    await pending(w, T0);
    const intent = await finishedIntent(w, 'done', T0);
    await diffItem(w, intent.id, T0);

    await pass(addDays(T0, 14));
    const events = await w.scope.audit.listForEntity(w.tenantId, [
      'client_data.deletion_approved',
      'client_data.deletion_started',
      'client_data.purge_blocked_by_hold',
      'client_data.deleted',
    ]);
    expect(events.map((e) => e.action)).toEqual([
      'client_data.deletion_approved',
      'client_data.deletion_started',
      'client_data.deleted',
    ]);
    expect((await t.app.system.getTenant(parseTenantId(w.tenantId)))?.status).toBe('purged');
  });

  it('X06: deletes both kinds of index from their own store and drops both schemas', async () => {
    const w = await world();
    await pending(w, T0);
    const deleted: string[] = [];
    const dropped: string[] = [];
    const lifecycle = (name: string) => ({
      deleteIndexVersion: (_projectId: string, id: string) => {
        deleted.push(`${name}:${id}`);
        return Promise.resolve({ chunks: 0 });
      },
      listIndexVersions: () => Promise.resolve([]),
      deleteOrphanChunks: () => Promise.resolve(0),
      dropProject: (projectId: string) => {
        dropped.push(`${name}:${projectId}`);
        return Promise.resolve();
      },
    });
    const docsId = crypto.randomUUID();
    const codeId = crypto.randomUUID();
    for (const [id, kind, model] of [
      [docsId, 'docs', 'bge-m3'],
      [codeId, 'code', 'tree-sitter-1'],
    ] as const) {
      await w.scope.knowledgeIndexes.create({
        id,
        projectId: w.projectId,
        baseSha: 'c'.repeat(40),
        model,
        kind,
        documents: 1,
        chunks: 2,
        bytes: 3,
      });
    }
    const docsStore = {
      ...lifecycle('docs'),
      ensureProject: () => Promise.resolve(),
      missingChunks: () => Promise.resolve([]),
      getConvertedText: () => Promise.resolve(undefined),
      putConvertedText: () => Promise.resolve(),
      putChunks: () => Promise.resolve(),
      putIndexVersion: () => Promise.resolve(),
      close: () => Promise.resolve(),
    };
    const result = await runClientPurgePass({
      db: t.app,
      store,
      logger: { log: (level, event, fields = {}) => logs.push({ level, event, fields }) },
      now: () => addDays(T0, 14),
      settings: SETTINGS,
      knowledge: { store: docsStore, codeStore: lifecycle('code') },
    });
    expect(result.knowledgeDropped).toBeGreaterThanOrEqual(2);
    expect(deleted.filter((d) => d.endsWith(codeId) || d.endsWith(docsId)).sort()).toEqual(
      [`code:${codeId}`, `docs:${docsId}`].sort(),
    );
    // Other tenants of this database are purged in the same pass: only this project counts.
    expect(dropped.filter((d) => d.endsWith(w.projectId)).sort()).toEqual([
      `code:${w.projectId}`,
      `docs:${w.projectId}`,
    ]);
    const events = await w.scope.audit.listForEntity(w.projectId, ['knowledge.purged']);
    expect(
      events.map((e) => e.payload).sort((a, b) => String(a.kind).localeCompare(String(b.kind))),
    ).toEqual([
      { index_id: codeId, documents: 1, chunks: 2, cause: 'client_deletion', kind: 'code' },
      { index_id: docsId, documents: 1, chunks: 2, cause: 'client_deletion', kind: 'docs' },
    ]);
  });

  it('X06: without a code store, a code index is not marked and the purge waits', async () => {
    const w = await world();
    await pending(w, T0);
    const codeId = crypto.randomUUID();
    await w.scope.knowledgeIndexes.create({
      id: codeId,
      projectId: w.projectId,
      baseSha: 'c'.repeat(40),
      model: 'tree-sitter-1',
      kind: 'code',
      documents: 1,
      chunks: 2,
      bytes: 3,
    });
    const docsStore = {
      ensureProject: () => Promise.resolve(),
      missingChunks: () => Promise.resolve([]),
      getConvertedText: () => Promise.resolve(undefined),
      putConvertedText: () => Promise.resolve(),
      putChunks: () => Promise.resolve(),
      putIndexVersion: () => Promise.resolve(),
      deleteIndexVersion: () => Promise.resolve({ chunks: 0 }),
      listIndexVersions: () => Promise.resolve([]),
      deleteOrphanChunks: () => Promise.resolve(0),
      dropProject: () => Promise.resolve(),
      close: () => Promise.resolve(),
    };
    const result = await runClientPurgePass({
      db: t.app,
      store,
      logger: { log: (level, event, fields = {}) => logs.push({ level, event, fields }) },
      now: () => addDays(T0, 14),
      settings: SETTINGS,
      knowledge: { store: docsStore },
    });
    expect(result.failed).toBeGreaterThanOrEqual(1);
    expect(logs.some((l) => l.event === 'client_purge.knowledge_store_absent')).toBe(true);
    expect((await w.scope.knowledgeIndexes.listReady(w.projectId, 10)).map((r) => r.id)).toEqual([
      codeId,
    ]);
    expect((await t.app.system.getTenant(parseTenantId(w.tenantId)))?.status).not.toBe('purged');
  });
  it('X05 PR 3c: purges every uploaded document (bytes and name) with bypass before completing', async () => {
    const w = await world();
    await pending(w, T0);
    await finishedIntent(w, 'done', T0);
    const docs = [];
    for (const [i, removed] of [false, true].entries()) {
      const id = crypto.randomUUID();
      const base = `s3://evidence/documents/${w.tenantId}/${w.projectId}/${id}`;
      const sha256 = SHA(`doc-${i}-${w.tenantId}`);
      await w.scope.projectDocuments.create({
        id,
        projectId: w.projectId,
        sha256,
        bytes: 12,
        format: 'md',
        dataClass: 'internal',
        storageUri: `${base}.bin`,
        nameUri: `${base}.name`,
        uploadedBy: w.userId,
      });
      if (removed) await w.scope.projectDocuments.remove(w.projectId, id, w.userId);
      store.write(`${base}.bin`);
      store.write(`${base}.name`);
      docs.push({ id, sha256, uris: [`${base}.bin`, `${base}.name`] });
    }

    const result = await pass(addDays(T0, 14));
    expect(result.documentsPurged).toBeGreaterThanOrEqual(2);
    // Other tests' tenants may complete in the same pass: this tenant's status is the check.
    expect((await t.app.system.getTenant(parseTenantId(w.tenantId)))?.status).toBe('purged');
    for (const doc of docs) {
      for (const uri of doc.uris) {
        expect(store.files.has(uri)).toBe(false);
        expect(store.calls).toContain(`delete:bypass:${uri}`);
      }
      expect(await w.scope.projectDocuments.get(w.projectId, doc.id)).toMatchObject({
        sha256: doc.sha256,
        purge_cause: 'client_deletion',
      });
    }
    const purged = await w.scope.audit.listForEntity(w.projectId, ['knowledge.document_purged']);
    expect(purged.map((e) => e.payload)).toEqual(
      docs.map((doc) => ({
        document_id: doc.id,
        sha256: doc.sha256,
        bytes: 12,
        format: 'md',
        data_class: 'internal',
        versions: 2,
        cause: 'client_deletion',
      })),
    );
  });

  it('X05 PR 3c: a store that refuses a document keeps the tenant waiting, not purged', async () => {
    const w = await world();
    await pending(w, T0);
    const id = crypto.randomUUID();
    const base = `s3://evidence/documents/${w.tenantId}/${w.projectId}/${id}`;
    await w.scope.projectDocuments.create({
      id,
      projectId: w.projectId,
      sha256: SHA(`held-doc-${w.tenantId}`),
      bytes: 3,
      format: 'md',
      dataClass: 'internal',
      storageUri: `${base}.bin`,
      nameUri: `${base}.name`,
      uploadedBy: w.userId,
    });
    store.write(`${base}.bin`);
    store.write(`${base}.name`);
    store.files.get(`${base}.bin`)!.legalHold = true;

    const result = await pass(addDays(T0, 14));
    expect(result.documentsPurged).toBe(0);
    expect(result.evidenceRefused).toBeGreaterThanOrEqual(1);
    expect((await t.app.system.getTenant(parseTenantId(w.tenantId)))?.status).toBe(
      'pending_deletion',
    );
    expect(store.files.has(`${base}.bin`)).toBe(true);
    expect((await w.scope.projectDocuments.get(w.projectId, id))?.purged_at).toBeNull();
    expect(logs.some((l) => l.event === 'client_purge.waiting')).toBe(true);

    // The store lets it go: the next pass purges it and completes the tenant.
    store.files.get(`${base}.bin`)!.legalHold = false;
    const after = await pass(addDays(T0, 15));
    expect(after.documentsPurged).toBe(1);
    expect((await t.app.system.getTenant(parseTenantId(w.tenantId)))?.status).toBe('purged');
  });
});
