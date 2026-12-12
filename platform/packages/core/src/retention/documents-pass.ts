// The uploaded-documents part of the retention loop (task X05 PR 3c, design/ADR-M89 §2.8;
// QUESTIONS #781, #783; D-02 FR-44, R032). A document uploaded to a project (X05 PR 3a) has two
// objects in the evidence store: its bytes (`documents/<tenant>/<project>/<ID>.bin`) and its name
// (`….name`, client text, QUESTIONS #781). Both are deleted, every version, when:
//
// - retention: the document is removed, and its removal and its last use by a run are older than
//   the project's retention, never than 180 days (no lock bypass: the bucket's lock of 180 days
//   from the upload is over by then);
// - archive: the project is archived and its grace period is over (`archiveDueFor`), and no
//   intent of the project is open (lock bypass);
// - client deletion: the tenant's client-data purge (H03b, ADR-M97), with no open intent in the
//   project (lock bypass).
//
// An active hold on any intent of the project keeps every document of it. Each document is decided
// again in a transaction, under its row lock, from fresh facts; its objects are deleted, the row
// marked `purged_at`/`purge_cause` and `knowledge.document_purged` appended in that transaction.
// The row keeps its hash and size. `report` mode only counts.
//
// The orphan sweep (`sweepDocumentOrphans`) deletes the objects of a document ID that has no row
// whose objects are stored: an upload that stored its objects and then failed to write its row
// (the api stores before its transaction). As for pack files: only after the grace, only when
// found so on two visits, at most a few per pass.
//
// Logs and audit events hold IDs, codes, hashes and counts only, never a name or a text.
import { EvidenceError, type EvidenceRetentionStore } from '@sdlc/contracts';

import type { PlatformDatabase } from '../db/platform-database.js';
import type { DocumentPurgeCause } from '../db/repositories/project-documents.js';
import type { ProjectDocument } from '../db/schema.js';
import type { TenantId } from '../db/tenant-id.js';
import type { TenantScope } from '../db/tenant-scope.js';
import type { PlatformLogger } from '../observability/logger.js';
import { loadEffectiveConfig } from '../registry/effective-config.js';
import { archiveDueFor } from './archive.js';
import type { RetentionCounts, RetentionMode, RetentionPassDeps } from './pass.js';
import { documentPurgeDecision, documentUriBelongs, retentionCutoff } from './rules.js';

/** What the document purge needs from the retention pass or the client-data purge. */
export interface DocumentPurgeEnv {
  readonly store: EvidenceRetentionStore;
  readonly logger: PlatformLogger;
  now(): Date;
  readonly mode: RetentionMode;
  readonly bucket: string;
  readonly batch: number;
}

/** The project facts a document is decided on. */
interface ProjectFacts {
  readonly id: string;
  readonly retentionDays: number | null;
  readonly archiveDue: boolean;
  readonly clientDeletionDue: boolean;
}

export interface DocumentPurgeTally {
  due: number;
  purged: number;
  refused: number;
  failed: number;
}

/** Pages of `documents/` keys the orphan sweep reads per pass. */
const ORPHAN_PAGE = 200;
/** Orphan documents swept per pass, at most. */
export const DOCUMENT_ORPHANS_MAX_PER_PASS = 20;
const DOCUMENT_FILE = /^documents\/([0-9a-f-]{36})\/([0-9a-f-]{36})\/([0-9a-f-]{36})\.(bin|name)$/;
/** Orphan suspects share the pass's set with pack IDs: a prefix keeps them apart. */
const SUSPECT = (id: string) => `document:${id}`;

/** A code for logs, never an error message. */
function errorCode(error: unknown): string {
  if (error instanceof EvidenceError) return `evidence_${error.code}`;
  if (error instanceof Error && 'code' in error && typeof error.code === 'string') {
    return error.code;
  }
  return error instanceof Error ? error.name : 'unexpected';
}

async function retentionDaysOf(scope: TenantScope, projectId: string): Promise<number | null> {
  try {
    return (await loadEffectiveConfig(scope.projectConfigs, projectId)).config.retention
      .evidence_retention_days;
  } catch {
    // Fail closed, as the evidence: no retention purge while the configuration cannot load.
    return null;
  }
}

/**
 * One document, in one transaction: locked, decided again from fresh facts, its objects deleted,
 * marked and audited. `archiveDue` is computed again by the caller's function (`archive`).
 */
async function purgeDocument(
  env: DocumentPurgeEnv,
  scope: TenantScope,
  project: ProjectFacts,
  documentId: string,
  archiveDue: (tx: TenantScope, now: Date) => Promise<boolean>,
): Promise<'purged' | 'kept'> {
  return scope.transaction(async (tx) => {
    const doc = await tx.projectDocuments.lockForPurge(project.id, documentId);
    if (!doc) return 'kept' as const;
    const now = env.now();
    const blockers = await tx.projectDocuments.purgeBlockers(project.id);
    const decision = documentPurgeDecision({
      now,
      removedAt: doc.removed_at ? new Date(doc.removed_at) : null,
      lastUsedAt: doc.last_used_at ? new Date(doc.last_used_at) : null,
      activeHolds: blockers.activeHolds,
      openIntents: blockers.openIntents,
      retentionDays: await retentionDaysOf(tx, project.id),
      archivePurgeDue: !project.clientDeletionDue && (await archiveDue(tx, now)),
      clientDeletionDue: project.clientDeletionDue,
    });
    if (!decision.purge) return 'kept' as const;
    const uris = [doc.storage_uri, doc.name_uri];
    if (!uris.every((uri) => documentUriBelongs(uri, env.bucket, tx.tenantId, project.id))) {
      throw new EvidenceError('invalid_input');
    }
    let versions = 0;
    for (const uri of uris) {
      versions += await env.store.deleteAllVersions(uri, {
        bypassLock: decision.cause !== 'retention',
      });
    }
    if (!(await tx.projectDocuments.markPurged(doc.id, decision.cause, now))) {
      return 'kept' as const;
    }
    await tx.audit.append({
      action: 'knowledge.document_purged',
      actorType: 'system',
      actorId: null,
      entityId: project.id,
      payload: purgedFields(doc, versions, decision.cause),
      occurredAt: now,
    });
    return 'purged' as const;
  });
}

function purgedFields(doc: ProjectDocument, versions: number, cause: DocumentPurgeCause) {
  return {
    document_id: doc.id,
    sha256: doc.sha256,
    bytes: Number(doc.bytes),
    format: doc.format,
    data_class: doc.data_class,
    versions,
    cause,
  };
}

/** The project's documents due now: decided first on the selection (no lock). */
async function projectDocuments(
  env: DocumentPurgeEnv,
  scope: TenantScope,
  project: ProjectFacts,
  tally: DocumentPurgeTally,
  archiveDue: (tx: TenantScope, now: Date) => Promise<boolean>,
): Promise<void> {
  const now = env.now();
  const bulk = project.archiveDue || project.clientDeletionDue;
  if (!bulk && project.retentionDays === null) return;
  const blockers = await scope.projectDocuments.purgeBlockers(project.id);
  if (blockers.activeHolds > 0) return;
  const rows = await scope.projectDocuments.purgeCandidates({
    projectId: project.id,
    cutoff: bulk ? null : retentionCutoff(now, project.retentionDays!),
    limit: env.batch,
  });
  for (const doc of rows) {
    const decision = documentPurgeDecision({
      now,
      removedAt: doc.removed_at ? new Date(doc.removed_at) : null,
      lastUsedAt: doc.last_used_at ? new Date(doc.last_used_at) : null,
      activeHolds: blockers.activeHolds,
      openIntents: blockers.openIntents,
      retentionDays: project.retentionDays,
      archivePurgeDue: project.archiveDue,
      clientDeletionDue: project.clientDeletionDue,
    });
    if (!decision.purge) continue;
    tally.due += 1;
    if (env.mode !== 'purge') continue;
    try {
      if ((await purgeDocument(env, scope, project, doc.id, archiveDue)) === 'purged') {
        tally.purged += 1;
      }
    } catch (error) {
      const refused = error instanceof EvidenceError && error.code === 'forbidden';
      if (refused) tally.refused += 1;
      else tally.failed += 1;
      env.logger.log(refused ? 'warn' : 'error', 'retention.document_purge_failed', {
        tenant_id: scope.tenantId,
        project_id: project.id,
        document_id: doc.id,
        error: errorCode(error),
      });
    }
  }
}

/** The documents step of one tenant in the retention pass (retention and archive). */
export async function documentsTenantPass(
  deps: RetentionPassDeps,
  scope: TenantScope,
  counts: RetentionCounts,
): Promise<void> {
  const env: DocumentPurgeEnv = {
    store: deps.store,
    logger: deps.logger,
    now: () => deps.now(),
    mode: deps.settings.mode,
    bucket: deps.settings.bucket,
    batch: deps.settings.batch,
  };
  // Inside the transaction: never schedules (`report`), only reads the archive clock again.
  const reportDeps = { ...deps, settings: { ...deps.settings, mode: 'report' as const } };
  for (const project of await scope.retention.listProjects()) {
    const tally: DocumentPurgeTally = { due: 0, purged: 0, refused: 0, failed: 0 };
    try {
      const facts: ProjectFacts = {
        id: project.id,
        retentionDays: await retentionDaysOf(scope, project.id),
        archiveDue:
          project.status === 'archived' &&
          (await archiveDueFor(deps, scope, project.id, deps.now(), counts)),
        clientDeletionDue: false,
      };
      const archiveDue = async (tx: TenantScope, now: Date) =>
        (await tx.projects.getById(project.id))?.status === 'archived' &&
        (await archiveDueFor(reportDeps, tx, project.id, now, counts));
      await projectDocuments(env, scope, facts, tally, archiveDue);
    } catch (error) {
      tally.failed += 1;
      deps.logger.log('error', 'retention.documents_failed', {
        tenant_id: scope.tenantId,
        project_id: project.id,
        error: errorCode(error),
      });
    }
    counts.documentsDue += tally.due;
    counts.documentsPurged += tally.purged;
    counts.refused += tally.refused;
    counts.failed += tally.failed;
  }
}

/**
 * The client-data purge of a tenant's documents (H03b, ADR-M97): every document of every project
 * with no open intent and no active hold, with the lock bypass. Returns the tally.
 */
export async function documentsClientPurge(
  env: DocumentPurgeEnv,
  scope: TenantScope,
): Promise<DocumentPurgeTally> {
  const tally: DocumentPurgeTally = { due: 0, purged: 0, refused: 0, failed: 0 };
  for (const project of await scope.retention.listProjects()) {
    try {
      await projectDocuments(
        env,
        scope,
        { id: project.id, retentionDays: null, archiveDue: false, clientDeletionDue: true },
        tally,
        () => Promise.resolve(false),
      );
    } catch (error) {
      tally.failed += 1;
      env.logger.log('error', 'client_purge.documents_failed', {
        tenant_id: scope.tenantId,
        project_id: project.id,
        error: errorCode(error),
      });
    }
  }
  return tally;
}

/** What the document orphan sweep needs from the retention pass. */
export interface DocumentSweepDeps {
  readonly db: PlatformDatabase;
  readonly store: EvidenceRetentionStore;
  readonly logger: PlatformLogger;
  now(): Date;
  readonly settings: {
    readonly mode: RetentionMode;
    readonly bucket: string;
    readonly orphanGraceHours: number;
  };
  readonly orphanSuspects?: Set<string>;
}

/**
 * One page of `documents/` keys from `cursor`: objects of a document ID with no stored row, older
 * than the grace, found so on an earlier visit too, are deleted (`purge`). Returns the next cursor
 * (a `documents/` key) or null at the end.
 */
export async function sweepDocumentOrphans(
  deps: DocumentSweepDeps,
  cursor: string | null,
  counts: RetentionCounts,
): Promise<string | null> {
  const page = await deps.store.listKeys('documents/', cursor, ORPHAN_PAGE);
  const files = new Map<string, { tenantId: string; projectId: string; uris: string[] }>();
  const graceEnd = deps.now().getTime() - deps.settings.orphanGraceHours * 3_600_000;
  for (const key of page.keys) {
    const path = key.uri.slice(`s3://${deps.settings.bucket}/`.length);
    const match = DOCUMENT_FILE.exec(path);
    // A file younger than the grace may belong to an upload in progress.
    if (!match || key.lastModified.getTime() > graceEnd) continue;
    const [, tenantId, projectId, documentId] = match;
    const entry = files.get(documentId!) ?? {
      tenantId: tenantId!,
      projectId: projectId!,
      uris: [],
    };
    entry.uris.push(key.uri);
    files.set(documentId!, entry);
  }
  const stored = await deps.db.system.storedDocumentIds([...files.keys()]);
  const suspects = deps.orphanSuspects;
  let swept = 0;
  for (const [documentId, entry] of files) {
    if (stored.has(documentId)) {
      suspects?.delete(SUSPECT(documentId));
      continue;
    }
    counts.orphansFound += 1;
    if (!suspects?.has(SUSPECT(documentId))) {
      suspects?.add(SUSPECT(documentId));
      continue;
    }
    if (deps.settings.mode !== 'purge' || swept >= DOCUMENT_ORPHANS_MAX_PER_PASS) continue;
    swept += 1;
    await sweepOne(deps, documentId, entry, counts);
    suspects.delete(SUSPECT(documentId));
  }
  return page.next;
}

async function sweepOne(
  deps: DocumentSweepDeps,
  documentId: string,
  entry: { tenantId: string; projectId: string; uris: string[] },
  counts: RetentionCounts,
): Promise<void> {
  try {
    const tenant = await deps.db.system.getTenant(entry.tenantId as TenantId);
    if (!tenant) {
      deps.logger.log('warn', 'retention.document_orphan_unknown_tenant', {
        document_id: documentId,
      });
      return;
    }
    const scope = deps.db.forTenant(tenant.id as TenantId);
    if (!(await scope.projects.getById(entry.projectId))) {
      deps.logger.log('warn', 'retention.document_orphan_unknown_project', {
        document_id: documentId,
      });
      return;
    }
    let versions = 0;
    // An object nothing refers to: the bucket's lock is bypassed, as for an orphan pack file.
    for (const uri of entry.uris) {
      versions += await deps.store.deleteAllVersions(uri, { bypassLock: true });
    }
    await scope.audit.append({
      action: 'knowledge.document_orphan_swept',
      actorType: 'system',
      actorId: null,
      entityId: entry.projectId,
      payload: { document_id: documentId, files: entry.uris.length, versions },
    });
    counts.orphansSwept += 1;
  } catch (error) {
    counts.failed += 1;
    deps.logger.log('error', 'retention.document_orphan_failed', {
      document_id: documentId,
      error: errorCode(error),
    });
  }
}
