// D-08 X05 AC2 on a live PostgreSQL (design/ADR-M89 §2.8, QUESTIONS #781, #783; D-02 FR-44,
// R032): the retention loop purges the documents uploaded to a project (X05 PR 3c), with a fake
// clock and an in-memory store that behaves like the locked bucket (GOVERNANCE lock of 180 days
// from the write, legal holds, versions).
// - A removed document: its bytes and name go when its removal and its last use are older than the
//   project's retention (never 180 days), with no lock bypass; the row keeps its hash and size,
//   `purged_at` and `purge_cause` are set and `knowledge.document_purged` is audited. `report`
//   mode deletes nothing. A document not removed stays.
// - A hold on any intent of the project keeps every document; its release lets them go.
// - An archived project past its grace: every document, with the bypass; `project.purged` waits
//   for them.
// - The orphan sweep: objects under `documents/` without a stored row, after the grace and a
//   second visit; the cursor walks `packs/` and then `documents/`.
import crypto from 'node:crypto';

import { createSimplePolicyEngine } from '@sdlc/adapter-policy-simple';
import { loadProjectConfig } from '@sdlc/config';
import { EvidenceError, type EvidenceKeyPage, type EvidenceRetentionStore } from '@sdlc/contracts';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';

import { archiveProject } from '../../../packages/core/src/admin/projects.js';
import { parseTenantId } from '../../../packages/core/src/db/tenant-id.js';
import type { TenantScope } from '../../../packages/core/src/db/tenant-scope.js';
import type { RegistryDeps } from '../../../packages/core/src/registry/effective-config.js';
import { holdEvidence, releaseEvidenceHold } from '../../../packages/core/src/retention/holds.js';
import {
  runRetentionPass,
  type RetentionPassResult,
  type RetentionSettings,
} from '../../../packages/core/src/retention/pass.js';
import { createTestDatabase, describeDb, tamper, type TestDatabase } from './helpers.js';

const DAY = 86_400_000;
const T0 = new Date('2026-01-05T00:00:00.000Z');
const at = (days: number) => new Date(T0.getTime() + days * DAY);
const SHA = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

const registryDeps: RegistryDeps = {
  policyFactory: (config) => createSimplePolicyEngine({ config }),
  now: () => T0,
};

/** The bucket `evidence` as the purge identity sees it (as in retention.test.ts). */
class LockedStore implements EvidenceRetentionStore {
  readonly files = new Map<
    string,
    { versions: number; lockUntil: Date; legalHold: boolean; lastModified: Date }
  >();
  readonly calls: string[] = [];
  now: Date = T0;

  write(uri: string, writtenAt: Date, versions = 1): void {
    this.files.set(uri, {
      versions,
      lockUntil: new Date(writtenAt.getTime() + 180 * DAY),
      legalHold: false,
      lastModified: writtenAt,
    });
  }

  deleteAllVersions(uri: string, options: { readonly bypassLock: boolean }): Promise<number> {
    this.calls.push(`delete:${options.bypassLock ? 'bypass' : 'plain'}:${uri}`);
    const file = this.files.get(uri);
    if (!file) return Promise.resolve(0);
    if (file.legalHold) return Promise.reject(new EvidenceError('forbidden'));
    if (!options.bypassLock && file.lockUntil > this.now) {
      return Promise.reject(new EvidenceError('forbidden'));
    }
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

  listKeys(prefix: string, after: string | null, limit: number): Promise<EvidenceKeyPage> {
    const keys = [...this.files.entries()]
      .map(([uri, file]) => ({ uri, lastModified: file.lastModified }))
      .filter((k) => k.uri.startsWith(`s3://evidence/${prefix}`))
      .filter((k) => after === null || k.uri.slice('s3://evidence/'.length) > after)
      .sort((a, b) => a.uri.localeCompare(b.uri));
    const page = keys.slice(0, limit);
    const last = page.at(-1)?.uri.slice('s3://evidence/'.length) ?? null;
    return Promise.resolve({ keys: page, next: keys.length > limit ? last : null });
  }
}

const SETTINGS: RetentionSettings = {
  mode: 'purge',
  bucket: 'evidence',
  batch: 200,
  guardPercent: 100,
  guardFloor: 1000,
  archiveGraceDays: 7,
  orphanGraceHours: 24,
};

interface World {
  readonly scope: TenantScope;
  readonly tenantId: string;
  readonly projectId: string;
  readonly admin: string;
  readonly governance: string;
  readonly personA: string;
}

describeDb('X05 PR 3c: retention of documents uploaded to a project', () => {
  let t: TestDatabase;
  let store: LockedStore;
  let logs: { level: string; event: string; fields: Record<string, unknown> }[];
  let suspects: Set<string>;
  let tenants = 0;

  beforeAll(async () => {
    t = await createTestDatabase();
  }, 60_000);
  afterAll(async () => {
    await t?.drop();
  });
  beforeEach(() => {
    store = new LockedStore();
    logs = [];
    suspects = new Set();
  });

  const pass = (
    now: Date,
    settings: Partial<RetentionSettings> = {},
    cursor: string | null = null,
  ): Promise<RetentionPassResult> => {
    store.now = now;
    return runRetentionPass(
      {
        db: t.app,
        store,
        logger: { log: (level, event, fields = {}) => logs.push({ level, event, fields }) },
        now: () => now,
        settings: { ...SETTINGS, ...settings },
        orphanSuspects: suspects,
      },
      cursor,
    );
  };

  async function world(configYaml?: string): Promise<World> {
    const slug = `docs-${String(++tenants)}`;
    const tenant = await t.app.system.createTenant({ slug, name: slug });
    const scope = t.app.forTenant(parseTenantId(tenant.id));
    const project = await scope.projects.create({
      slug: 'shop',
      name: 'Shop',
      git_provider: 'github',
      repo_full_name: `${slug}/shop`,
    });
    const user = async (name: string) =>
      (await scope.users.create({ display_name: name, email: `${name}-${slug}@example.com` })).id;
    const admin = await user('admin');
    const governance = await user('gov');
    const personA = await user('a');
    await scope.tenantRoles.grant({ user_id: admin, role: 'tenant_admin' });
    await scope.roleBindings.grant({
      user_id: governance,
      project_id: project.id,
      role: 'governance',
    });
    await scope.roleBindings.grant({ user_id: personA, project_id: project.id, role: 'person_a' });
    if (configYaml !== undefined) {
      const loaded = loadProjectConfig(configYaml);
      if (!loaded.ok) throw new Error('bad test config');
      await scope.projectConfigs.save(project.id, {
        configYaml,
        configHash: loaded.configHash,
        updatedBy: null,
        expectedVersion: 0,
      });
    }
    return { scope, tenantId: tenant.id, projectId: project.id, admin, governance, personA };
  }

  async function intent(w: World, status: string, endedAt: Date) {
    const created = await w.scope.intents.create(
      {
        projectId: w.projectId,
        title: 'Cancel an order',
        createdBy: w.personA,
        riskTier: 'medium',
        dataClass: 'internal',
      },
      registryDeps,
    );
    await tamper(
      t.name,
      `UPDATE intents SET status = $1, current_gate = NULL, gate_entered_at = NULL, updated_at = $2
       WHERE id = $3`,
      [status, endedAt, created.id],
    );
    return created;
  }

  /** A document uploaded at `createdAt`, removed at `removedAt`, last used at `usedAt`. */
  async function doc(
    w: World,
    dates: { createdAt: Date; removedAt?: Date; usedAt?: Date },
  ): Promise<{ id: string; sha256: string; uris: string[] }> {
    const id = crypto.randomUUID();
    const base = `s3://evidence/documents/${w.tenantId}/${w.projectId}/${id}`;
    const sha256 = SHA(id);
    await w.scope.projectDocuments.create({
      id,
      projectId: w.projectId,
      sha256,
      bytes: 42,
      format: 'docx',
      dataClass: 'client_confidential',
      storageUri: `${base}.bin`,
      nameUri: `${base}.name`,
      uploadedBy: w.personA,
    });
    await tamper(
      t.name,
      `UPDATE project_documents SET created_at = $1, removed_at = $2, removed_by = $3,
         last_used_at = $4 WHERE id = $5`,
      [
        dates.createdAt,
        dates.removedAt ?? null,
        dates.removedAt ? w.personA : null,
        dates.usedAt ?? null,
        id,
      ],
    );
    store.write(`${base}.bin`, dates.createdAt, 2);
    store.write(`${base}.name`, dates.createdAt);
    return { id, sha256, uris: [`${base}.bin`, `${base}.name`] };
  }

  const row = (w: World, id: string) => w.scope.projectDocuments.get(w.projectId, id);
  const purgedEvents = async (w: World) =>
    (await w.scope.audit.listForEntity(w.projectId, ['knowledge.document_purged'])).map(
      (e) => e.payload,
    );
  const stored = (d: { uris: string[] }) => d.uris.map((uri) => store.files.has(uri));

  it('purges a removed document after the retention from its last use; keeps the others', async () => {
    const w = await world();
    const removed = await doc(w, { createdAt: T0, removedAt: at(5), usedAt: at(10) });
    const active = await doc(w, { createdAt: T0, usedAt: at(10) });

    // Report mode: counted, nothing deleted.
    const report = await pass(at(191), { mode: 'report' });
    expect(report.documentsDue).toBe(1);
    expect(stored(removed)).toEqual([true, true]);

    // 180 days after the last use (day 190), not after the removal (day 185).
    await pass(at(189));
    expect(stored(removed)).toEqual([true, true]);
    const result = await pass(at(191));
    expect(result).toMatchObject({ documentsDue: 1, documentsPurged: 1 });
    expect(stored(removed)).toEqual([false, false]);
    expect(stored(active)).toEqual([true, true]);
    // The bucket's lock is over: no bypass.
    for (const uri of removed.uris) expect(store.calls).toContain(`delete:plain:${uri}`);
    expect(await row(w, removed.id)).toMatchObject({
      sha256: removed.sha256,
      bytes: '42',
      purge_cause: 'retention',
    });
    expect((await row(w, removed.id))?.purged_at).toEqual(at(191));
    expect((await row(w, active.id))?.purged_at).toBeNull();
    expect(await purgedEvents(w)).toEqual([
      {
        document_id: removed.id,
        sha256: removed.sha256,
        bytes: 42,
        format: 'docx',
        data_class: 'client_confidential',
        versions: 3,
        cause: 'retention',
      },
    ]);
    // Once: the next pass finds nothing.
    expect((await pass(at(400))).documentsDue).toBe(0);
    expect(await purgedEvents(w)).toHaveLength(1);
  });

  it('follows a longer project retention; a configuration that cannot load purges nothing', async () => {
    const w = await world('retention:\n  evidence_retention_days: 365\n');
    const d = await doc(w, { createdAt: T0, removedAt: at(1) });
    await pass(at(300));
    expect(stored(d)).toEqual([true, true]);
    await pass(at(367));
    expect(stored(d)).toEqual([false, false]);

    const broken = await world('retention:\n  evidence_retention_days: 200\n');
    const kept = await doc(broken, { createdAt: T0, removedAt: at(1) });
    await tamper(
      t.name,
      `UPDATE project_configs SET config_yaml = 'retention: [' WHERE project_id = $1`,
      [broken.projectId],
    );
    await pass(at(400));
    expect(stored(kept)).toEqual([true, true]);
  });

  it('a hold on any intent of the project keeps every document until it is released', async () => {
    const w = await world();
    const held = await intent(w, 'done', T0);
    const d = await doc(w, { createdAt: T0, removedAt: at(1) });
    await holdEvidence(w.scope, { userId: w.governance }, held.code, null);
    const result = await pass(at(200));
    expect(result.documentsDue).toBe(0);
    expect(stored(d)).toEqual([true, true]);

    await releaseEvidenceHold(w.scope, { userId: w.governance }, held.code);
    await pass(at(201));
    expect(stored(d)).toEqual([false, false]);
  });

  it('an archived project: every document after the grace, with the bypass; project.purged waits for them', async () => {
    const w = await world();
    const yesterday = new Date(Date.now() - DAY);
    await intent(w, 'done', yesterday);
    const active = await doc(w, { createdAt: yesterday });
    const removed = await doc(w, { createdAt: yesterday, removedAt: yesterday });
    await archiveProject(w.scope, { type: 'human', userId: w.admin }, 'shop');
    const archivedAt = (await w.scope.audit.listForEntity(w.projectId, ['project.archived']))[0]!
      .occurred_at;
    const day = (n: number) => new Date(new Date(archivedAt).getTime() + n * DAY);

    await pass(day(0));
    await pass(day(6));
    expect(stored(active)).toEqual([true, true]);

    // The store refuses the first document once: no project.purged while it is left.
    store.files.get(active.uris[0]!)!.legalHold = true;
    const refused = await pass(day(8));
    expect(refused.refused).toBe(1);
    expect(stored(removed)).toEqual([false, false]);
    expect(stored(active)).toEqual([true, true]);
    expect(await w.scope.audit.listForEntity(w.projectId, ['project.purged'])).toHaveLength(0);

    store.files.get(active.uris[0]!)!.legalHold = false;
    await pass(day(9));
    expect(stored(active)).toEqual([false, false]);
    for (const uri of [...active.uris, ...removed.uris]) {
      expect(store.calls).toContain(`delete:bypass:${uri}`);
    }
    expect((await purgedEvents(w)).map((p) => (p as { cause: string }).cause)).toEqual([
      'archive',
      'archive',
    ]);
    expect(await w.scope.audit.listForEntity(w.projectId, ['project.purged'])).toHaveLength(1);
  });

  it('the orphan sweep deletes document objects without a stored row, after the grace and a second visit', async () => {
    const w = await world();
    const kept = await doc(w, { createdAt: at(1) });
    const orphanId = crypto.randomUUID();
    const orphan = `s3://evidence/documents/${w.tenantId}/${w.projectId}/${orphanId}`;
    store.write(`${orphan}.bin`, at(1));
    store.write(`${orphan}.name`, at(1));
    const young = `s3://evidence/documents/${w.tenantId}/${w.projectId}/${crypto.randomUUID()}.bin`;
    store.write(young, at(2));
    // A purged row's object that came back: no stored row protects it.
    const purged = await doc(w, { createdAt: at(1), removedAt: at(1) });
    await tamper(
      t.name,
      `UPDATE project_documents SET purged_at = $1, purge_cause = 'retention' WHERE id = $2`,
      [at(1.5), purged.id],
    );

    // No pack files: the first page of `packs/` is also its last, so `documents/` comes next.
    const report = await pass(at(2), { mode: 'report' });
    expect(report.orphansFound).toBe(2);
    expect(store.files.has(`${orphan}.bin`)).toBe(true);

    const swept = await pass(at(2));
    expect(swept.orphansSwept).toBe(2);
    expect(store.files.has(`${orphan}.bin`)).toBe(false);
    expect(store.files.has(`${orphan}.name`)).toBe(false);
    expect(stored(purged)).toEqual([false, false]);
    expect(store.files.has(young)).toBe(true);
    expect(stored(kept)).toEqual([true, true]);
    const events = await w.scope.audit.listForEntity(w.projectId, [
      'knowledge.document_orphan_swept',
    ]);
    expect(events.map((e) => e.payload)).toContainEqual({
      document_id: orphanId,
      files: 2,
      versions: 2,
    });
  });

  it('the sweep cursor walks packs/, then documents/, then starts again', async () => {
    const w = await world();
    for (let i = 0; i < 3; i += 1) {
      store.write(
        `s3://evidence/documents/${w.tenantId}/${w.projectId}/${crypto.randomUUID()}.bin`,
        at(1),
      );
    }
    // A page of 200 holds the three: the documents page ends the round (null).
    const first = await pass(at(2), { mode: 'report' });
    expect(first.orphanCursor).toBeNull();
    expect(first.orphansFound).toBe(3);
    // A `documents/` cursor continues under `documents/` only.
    const middle = await pass(at(2), { mode: 'report' }, `documents/${w.tenantId}`);
    expect(middle.orphansFound).toBe(3);
    expect(middle.orphanCursor).toBeNull();
  });

  it('never purges a document whose URI is outside its project (refused, logged)', async () => {
    const w = await world();
    const other = await world();
    const id = crypto.randomUUID();
    const base = `s3://evidence/documents/${w.tenantId}/${other.projectId}/${id}`;
    await w.scope.projectDocuments.create({
      id,
      projectId: w.projectId,
      sha256: SHA(id),
      bytes: 1,
      format: 'md',
      dataClass: 'internal',
      storageUri: `${base}.bin`,
      nameUri: `${base}.name`,
      uploadedBy: w.personA,
    });
    await tamper(t.name, 'UPDATE project_documents SET removed_at = $1 WHERE id = $2', [T0, id]);
    store.write(`${base}.bin`, T0);
    const result = await pass(at(200));
    expect(result.documentsPurged).toBe(0);
    expect(store.files.has(`${base}.bin`)).toBe(true);
    expect((await w.scope.projectDocuments.get(w.projectId, id))?.purged_at).toBeNull();
    expect(logs.some((l) => l.event === 'retention.document_purge_failed')).toBe(true);
  });
});
