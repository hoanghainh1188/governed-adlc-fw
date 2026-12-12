// Documents uploaded to a project (task X05 PR 3a, migration 0065, design/ADR-M89 §2.8, D-05
// §6.1). Codes, IDs, a hash, a size and dates only: the bytes and the name stay in the evidence
// store (R030, R031). A document is removed once and purged once; rows are never deleted.
import type { DataClass, UploadedDocumentFormat } from '@sdlc/contracts';
import { sql } from 'kysely';

import { DbError } from '../errors.js';
import type { ProjectDocument } from '../schema.js';
import { isUuid } from '../tenant-id.js';
import { TenantRepository } from './base.js';

export interface NewProjectDocument {
  readonly id: string;
  readonly projectId: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly format: UploadedDocumentFormat;
  readonly dataClass: DataClass;
  readonly storageUri: string;
  readonly nameUri: string;
  readonly uploadedBy: string;
}

/** What the documents not removed of a project hold, for the limits of `knowledge.uploads`. */
export interface ProjectDocumentTotals {
  readonly documents: number;
  readonly bytes: number;
}

const SHA256 = /^[0-9a-f]{64}$/;

export class ProjectDocumentRepository extends TenantRepository {
  /** Records a document. A document of the same hash not removed: `DbError('conflict')`. */
  create(doc: NewProjectDocument): Promise<ProjectDocument> {
    if (![doc.id, doc.projectId, doc.uploadedBy].every(isUuid) || !SHA256.test(doc.sha256)) {
      throw new DbError('invalid_value', 'project document: invalid ID or hash');
    }
    return this.run(
      this.db
        .insertInto('project_documents')
        .values({
          id: doc.id,
          tenant_id: this.tenantId,
          project_id: doc.projectId,
          sha256: doc.sha256,
          bytes: doc.bytes,
          format: doc.format,
          data_class: doc.dataClass,
          storage_uri: doc.storageUri,
          name_uri: doc.nameUri,
          uploaded_by: doc.uploadedBy,
        })
        .returningAll()
        .executeTakeFirstOrThrow(),
    );
  }

  /**
   * Locks the project's row for the rest of the transaction, so two uploads to one project check
   * the limits one after the other.
   */
  async lockProject(projectId: string): Promise<void> {
    if (!isUuid(projectId)) throw new DbError('invalid_value', 'project document: invalid ID');
    await this.run(
      this.db
        .selectFrom('projects')
        .select('id')
        .where('tenant_id', '=', this.tenantId)
        .where('id', '=', projectId)
        .forNoKeyUpdate()
        .executeTakeFirst(),
    );
  }

  /** One document of the project, removed or not. */
  get(projectId: string, id: string): Promise<ProjectDocument | undefined> {
    if (!isUuid(projectId) || !isUuid(id)) return Promise.resolve(undefined);
    return this.run(
      this.db
        .selectFrom('project_documents')
        .selectAll()
        .where('tenant_id', '=', this.tenantId)
        .where('project_id', '=', projectId)
        .where('id', '=', id)
        .executeTakeFirst(),
    );
  }

  /** The document of this hash that is not removed. */
  activeByHash(projectId: string, sha256: string): Promise<ProjectDocument | undefined> {
    if (!isUuid(projectId) || !SHA256.test(sha256)) return Promise.resolve(undefined);
    return this.run(
      this.db
        .selectFrom('project_documents')
        .selectAll()
        .where('tenant_id', '=', this.tenantId)
        .where('project_id', '=', projectId)
        .where('sha256', '=', sha256)
        .where('removed_at', 'is', null)
        .executeTakeFirst(),
    );
  }

  /**
   * The project's documents, oldest first: those not removed, or with `includeRemoved` every row
   * (removed and purged ones too).
   */
  list(projectId: string, options: { includeRemoved?: boolean } = {}): Promise<ProjectDocument[]> {
    if (!isUuid(projectId)) return Promise.resolve([]);
    let query = this.db
      .selectFrom('project_documents')
      .selectAll()
      .where('tenant_id', '=', this.tenantId)
      .where('project_id', '=', projectId);
    if (!options.includeRemoved) query = query.where('removed_at', 'is', null);
    return this.run(query.orderBy('created_at').orderBy('id').execute());
  }

  /**
   * X05 PR 3b (ADR-M89 §2.8, QUESTIONS #782): the documents a run's index holds: not removed, not
   * purged, and of a data class among `classes` (those the intent may use). Ordered by ID.
   */
  forIndex(projectId: string, classes: readonly DataClass[]): Promise<ProjectDocument[]> {
    if (!isUuid(projectId) || classes.length === 0) return Promise.resolve([]);
    return this.run(
      this.db
        .selectFrom('project_documents')
        .selectAll()
        .where('tenant_id', '=', this.tenantId)
        .where('project_id', '=', projectId)
        .where('removed_at', 'is', null)
        .where('purged_at', 'is', null)
        .where('data_class', 'in', [...classes])
        .orderBy('id')
        .execute(),
    );
  }

  /** X05 PR 3b: the use date of the documents an index holds moves to `at` (never back). */
  async markUsed(projectId: string, ids: readonly string[], at: Date): Promise<void> {
    if (!isUuid(projectId) || ids.length === 0 || !ids.every(isUuid)) return;
    await this.run(
      this.db
        .updateTable('project_documents')
        .set({ last_used_at: sql<Date>`greatest(coalesce(last_used_at, ${at}), ${at})` })
        .where('tenant_id', '=', this.tenantId)
        .where('project_id', '=', projectId)
        .where('id', 'in', [...ids])
        .where('purged_at', 'is', null)
        .execute(),
    );
  }

  /** Counts and bytes of the documents not removed. */
  async totals(projectId: string): Promise<ProjectDocumentTotals> {
    if (!isUuid(projectId)) return { documents: 0, bytes: 0 };
    const row = await this.run(
      this.db
        .selectFrom('project_documents')
        .select([
          sql<string>`count(*)`.as('documents'),
          sql<string>`coalesce(sum(bytes), 0)`.as('bytes'),
        ])
        .where('tenant_id', '=', this.tenantId)
        .where('project_id', '=', projectId)
        .where('removed_at', 'is', null)
        .executeTakeFirstOrThrow(),
    );
    return { documents: Number(row.documents), bytes: Number(row.bytes) };
  }

  /**
   * Removes a document (once). `removedBy` null for an operator on the server. Returns the row, or
   * undefined when it does not exist or was removed already.
   */
  remove(
    projectId: string,
    id: string,
    removedBy: string | null,
  ): Promise<ProjectDocument | undefined> {
    if (!isUuid(projectId) || !isUuid(id) || (removedBy !== null && !isUuid(removedBy))) {
      return Promise.resolve(undefined);
    }
    return this.run(
      this.db
        .updateTable('project_documents')
        .set({ removed_at: sql<Date>`now()`, removed_by: removedBy })
        .where('tenant_id', '=', this.tenantId)
        .where('project_id', '=', projectId)
        .where('id', '=', id)
        .where('removed_at', 'is', null)
        .returningAll()
        .executeTakeFirst(),
    );
  }
}
