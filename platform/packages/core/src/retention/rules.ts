// Retention rules (task E05, design/ADR-M51; D-05 §10.1; D-02 FR-44). Pure functions: the
// selection in the database is the first filter, these rules decide again for every row, and the
// purge decides a third time under the intent lock, with the time of that moment.
//
// - One clock per intent: its evidence is kept `retention days` after the later of the intent's
//   end and the row's creation. Open intents are never purged.
// - A code minimum that no configuration changes: nothing younger than 180 days, from its creation
//   and from its intent's end, is purged for retention (`MIN_EVIDENCE_AGE_DAYS`). It equals the
//   floor of rule M31 and the bucket's default lock.
// - Held intents are never purged.
// - An archived project: after the archive grace period (from `project.archived`), every finished
//   intent's evidence is purged, also before the 180 days: the purge identity then bypasses the
//   GOVERNANCE lock (FR-44).
// - A tenant in client-data deletion after its grace period: the same bypass for finished,
//   not-held evidence (H03b, ADR-M97 §2.1).
import type { RetentionRow } from '../db/repositories/retention.js';

const DAY_MS = 86_400_000;

/** No row is purged for retention before this age (ADR-M51 §2.4); independent of configuration. */
export const MIN_EVIDENCE_AGE_DAYS = 180;
/** Default lock of the bucket `evidence` (GOVERNANCE, `create-buckets.sh`). */
export const BUCKET_LOCK_DAYS = 180;
/** A lock that ends within this many days is moved forward (projects with longer retention). */
export const LOCK_EXTENSION_MARGIN_DAYS = 14;
/** Intent statuses that never change again. */
export const FINISHED_INTENT_STATUSES_FOR_RETENTION: readonly string[] = [
  'done',
  'rejected',
  'cancelled',
  'blocked',
];

export type PurgeCause = 'retention' | 'archive' | 'client_deletion';

export type KeepReason =
  /** The intent is still open. */
  | 'open'
  /** The intent's evidence is on hold. */
  | 'held'
  /** Within the project's retention. */
  | 'retention'
  /** Younger than the code minimum (a configuration below 180 days, which rule M31 refuses). */
  | 'min_age';

export type PurgeDecision =
  | { readonly purge: true; readonly cause: PurgeCause }
  | { readonly purge: false; readonly reason: KeepReason };

export interface RowFacts {
  readonly now: Date;
  readonly intentStatus: string;
  /** The intent's `updated_at`: its end when it is finished. */
  readonly intentUpdatedAt: Date;
  readonly createdAt: Date;
  readonly held: boolean;
  /** The project's `retention.evidence_retention_days`; null when its configuration is unusable. */
  readonly retentionDays: number | null;
  /** Set when the project is archived and its grace period is over. */
  readonly archivePurgeDue: boolean;
  /** Set when the tenant's client-data purge may delete finished, not-held evidence (H03b). */
  readonly clientDeletionDue?: boolean;
}

export const addDays = (from: Date, count: number): Date =>
  new Date(from.getTime() + count * DAY_MS);

export function isFinished(status: string): boolean {
  return FINISHED_INTENT_STATUSES_FOR_RETENTION.includes(status);
}

/** When the row's retention ends: the later of the intent's end and the row's creation, plus days. */
export function retentionEnds(facts: {
  readonly intentUpdatedAt: Date;
  readonly createdAt: Date;
  readonly retentionDays: number;
}): Date {
  const start = Math.max(facts.intentUpdatedAt.getTime(), facts.createdAt.getTime());
  return addDays(new Date(start), facts.retentionDays);
}

/** Whether a row's files may be purged now, and why not. */
export function purgeDecision(facts: RowFacts): PurgeDecision {
  if (!isFinished(facts.intentStatus)) return { purge: false, reason: 'open' };
  if (facts.held) return { purge: false, reason: 'held' };
  if (facts.clientDeletionDue) return { purge: true, cause: 'client_deletion' };
  if (facts.archivePurgeDue) return { purge: true, cause: 'archive' };
  if (facts.retentionDays === null) return { purge: false, reason: 'retention' };
  const now = facts.now.getTime();
  if (now < retentionEnds({ ...facts, retentionDays: facts.retentionDays }).getTime()) {
    return { purge: false, reason: 'retention' };
  }
  const minimum = retentionEnds({ ...facts, retentionDays: MIN_EVIDENCE_AGE_DAYS }).getTime();
  if (now < minimum) return { purge: false, reason: 'min_age' };
  return { purge: true, cause: 'retention' };
}

/**
 * The cut-off of the database selection for retention: rows created, and intents ended, at or
 * before it. Never later than the code minimum allows.
 */
export function retentionCutoff(now: Date, retentionDays: number): Date {
  return addDays(now, -Math.max(retentionDays, MIN_EVIDENCE_AGE_DAYS));
}

/** Whether an archived project's evidence may be purged: the grace period after the archive is over. */
export function archivePurgeDue(now: Date, archivedAt: Date | null, graceDays: number): boolean {
  return archivedAt !== null && now.getTime() >= addDays(archivedAt, graceDays).getTime();
}

/**
 * How far to move a row's lock, or null. Only for projects that keep evidence longer than the
 * bucket's lock; only when the current lock ends within the margin; never backwards.
 * - A finished intent: to the end of its retention.
 * - An open intent: `retention days` from now (moved again when that nears).
 */
export function lockTarget(facts: {
  readonly now: Date;
  readonly intentStatus: string;
  readonly intentUpdatedAt: Date;
  readonly createdAt: Date;
  readonly lockExtendedUntil: Date | null;
  readonly retentionDays: number;
}): Date | null {
  if (facts.retentionDays <= BUCKET_LOCK_DAYS) return null;
  const bucketLock = addDays(facts.createdAt, BUCKET_LOCK_DAYS).getTime();
  const current = Math.max(bucketLock, facts.lockExtendedUntil?.getTime() ?? 0);
  const now = facts.now.getTime();
  if (now < current - LOCK_EXTENSION_MARGIN_DAYS * DAY_MS) return null;
  const target = isFinished(facts.intentStatus)
    ? retentionEnds(facts)
    : addDays(facts.now, facts.retentionDays);
  return target.getTime() > current && target.getTime() > now ? target : null;
}

/**
 * The purge guard (ADR-M51 §2.4): a pass refuses to purge more than `percent` % of a tenant's
 * stored rows for retention, and never more than `floor` rows when that is larger. A bug or a
 * wrong configuration then stops at the guard instead of emptying the store. Archive purges are
 * not counted: an archived project may be most of a tenant, and its grace period protects it.
 */
export function guardTrips(
  candidates: number,
  liveRows: number,
  guard: { readonly percent: number; readonly floor: number },
): boolean {
  const allowed = Math.max(guard.floor, Math.floor((liveRows * guard.percent) / 100));
  return candidates > allowed;
}

/** The evidence prefixes whose files the retention loop purges (ADR-M51 §2.3; plans: U10). */
export const EVIDENCE_PREFIXES = ['proposals', 'diffs', 'packs', 'plans'] as const;

/** Whether every URI of the row is in the bucket, under an evidence prefix, in the tenant's folder. */
export function urisBelong(row: RetentionRow, bucket: string, tenantId: string): boolean {
  return row.uris.every((uri) =>
    EVIDENCE_PREFIXES.some((prefix) => uri.startsWith(`s3://${bucket}/${prefix}/${tenantId}/`)),
  );
}

/** The fields of `evidence.purged` that name the purged row (IDs, versions and hashes only). */
export function purgedRowFields(
  row: RetentionRow,
):
  | { item_id: string }
  | { pack_id: string; pack_version: number; markdown_sha256: string }
  | { plan_id: string; plan_version: number } {
  if (row.kind === 'item') return { item_id: row.id };
  if (row.kind === 'plan') return { plan_id: row.id, plan_version: row.planVersion! };
  return { pack_id: row.id, pack_version: row.packVersion!, markdown_sha256: row.markdownSha256! };
}

/** Why a document uploaded to a project keeps its objects (X05 PR 3c). */
export type DocumentKeepReason =
  /** Not removed: runs may still index it (only an archive or a client deletion purges it). */
  | 'in_use'
  /** The project has an active hold. */
  | 'held'
  /** An archive or client-deletion purge waits for the project's open intents. */
  | 'open'
  /** Within the project's retention, or its configuration is unusable. */
  | 'retention'
  /** Younger than the code minimum of 180 days. */
  | 'min_age';

export type DocumentPurgeDecision =
  | { readonly purge: true; readonly cause: PurgeCause }
  | { readonly purge: false; readonly reason: DocumentKeepReason };

export interface DocumentFacts {
  readonly now: Date;
  readonly removedAt: Date | null;
  readonly lastUsedAt: Date | null;
  /** Active holds on the project's intents. */
  readonly activeHolds: number;
  /** The project's intents that are not finished. */
  readonly openIntents: number;
  /** The project's `retention.evidence_retention_days`; null when its configuration is unusable. */
  readonly retentionDays: number | null;
  readonly archivePurgeDue: boolean;
  readonly clientDeletionDue?: boolean;
}

/**
 * Whether a document's bytes and name may be purged now (X05 PR 3c, ADR-M89 §2.8, QUESTIONS
 * #783). A hold in the project keeps every document. An archive (after its grace) or a client
 * deletion purges every document once no intent of the project is open. Otherwise only a removed
 * document, when its removal and its last use are older than the project's retention, and never
 * than 180 days (`MIN_EVIDENCE_AGE_DAYS`).
 */
export function documentPurgeDecision(facts: DocumentFacts): DocumentPurgeDecision {
  if (facts.activeHolds > 0) return { purge: false, reason: 'held' };
  if (facts.clientDeletionDue || facts.archivePurgeDue) {
    if (facts.openIntents > 0) return { purge: false, reason: 'open' };
    return { purge: true, cause: facts.clientDeletionDue ? 'client_deletion' : 'archive' };
  }
  if (facts.removedAt === null) return { purge: false, reason: 'in_use' };
  if (facts.retentionDays === null) return { purge: false, reason: 'retention' };
  const start = Math.max(facts.removedAt.getTime(), facts.lastUsedAt?.getTime() ?? 0);
  const now = facts.now.getTime();
  if (now < addDays(new Date(start), facts.retentionDays).getTime()) {
    return { purge: false, reason: 'retention' };
  }
  if (now < addDays(new Date(start), MIN_EVIDENCE_AGE_DAYS).getTime()) {
    return { purge: false, reason: 'min_age' };
  }
  return { purge: true, cause: 'retention' };
}

/** Whether a URI is one of the project's document objects in the bucket (X05 PR 3c). */
export function documentUriBelongs(
  uri: string,
  bucket: string,
  tenantId: string,
  projectId: string,
): boolean {
  const prefix = `s3://${bucket}/documents/${tenantId}/${projectId}/`;
  return uri.startsWith(prefix) && /^[0-9a-f-]{36}\.(bin|name)$/.test(uri.slice(prefix.length));
}
