// Migration 0066: the uploaded documents in the platform's record of indexes (task X05 PR 3b,
// design/D-05 §6.1, ADR-M89 §2.8, QUESTIONS #781–#785). Rules for every migration: see the header
// of 0001-tenancy.ts and design/ADR-M09. Migrations 0001–0065 are merged and never edited.
//
// - `knowledge_indexes.uploads_sha256`: the SHA-256 of the sorted list of the uploaded documents
//   the index holds (`<document ID> <sha256> <format>`, one line each); empty (every existing row,
//   every code index and every index of a project with no uploaded document its run may use) when
//   it holds none. A hash, never a name or a text. Fixed after insert: the guard of 0039, 0051
//   and 0063 (SQLSTATE SDA26) now also compares it.
// - At most one ready (not purged) row per tenant, project, base commit, model, kind, reader
//   version **and uploads hash**: an uploaded, removed or other-class document builds a new index
//   of the same commit.
import { defineMigration } from './define.js';

/** The guard of migration 0063, with `uploads_sha256` among the fixed columns. */
function guard(withUploads: boolean): string {
  const uploads = withUploads ? ', NEW.uploads_sha256' : '';
  const oldUploads = withUploads ? ', OLD.uploads_sha256' : '';
  return `CREATE OR REPLACE FUNCTION knowledge_indexes_guard() RETURNS trigger
       LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
     BEGIN
       IF (NEW.id, NEW.tenant_id, NEW.project_id, NEW.base_sha, NEW.model, NEW.documents,
           NEW.chunks, NEW.bytes, NEW.created_at, NEW.kind, NEW.reader_version${uploads})
          IS DISTINCT FROM
          (OLD.id, OLD.tenant_id, OLD.project_id, OLD.base_sha, OLD.model, OLD.documents,
           OLD.chunks, OLD.bytes, OLD.created_at, OLD.kind, OLD.reader_version${oldUploads}) THEN
         RAISE EXCEPTION 'knowledge index %: only its use and purge dates change', OLD.id
           USING ERRCODE = 'SDA26';
       END IF;
       IF OLD.purged_at IS NOT NULL AND NEW.purged_at IS DISTINCT FROM OLD.purged_at THEN
         RAISE EXCEPTION 'knowledge index %: purged once', OLD.id USING ERRCODE = 'SDA26';
       END IF;
       IF NEW.last_used_at < OLD.last_used_at THEN
         RAISE EXCEPTION 'knowledge index %: the use date never goes back', OLD.id
           USING ERRCODE = 'SDA26';
       END IF;
       RETURN NEW;
     END $$`;
}

export const migration0066KnowledgeUploadsKey = defineMigration({
  up: [
    `ALTER TABLE knowledge_indexes ADD COLUMN uploads_sha256 text NOT NULL DEFAULT ''
       CONSTRAINT knowledge_indexes_uploads_sha256_check
         CHECK (uploads_sha256 ~ '^([0-9a-f]{64})?$')`,
    `DROP INDEX knowledge_indexes_one_ready_per_commit`,
    `CREATE UNIQUE INDEX knowledge_indexes_one_ready_per_commit
       ON knowledge_indexes (tenant_id, project_id, base_sha, model, kind, reader_version,
                             uploads_sha256)
       WHERE purged_at IS NULL`,
    guard(true),
  ],
  // Development only (ADR-M09).
  down: [
    guard(false),
    `DROP INDEX knowledge_indexes_one_ready_per_commit`,
    `CREATE UNIQUE INDEX knowledge_indexes_one_ready_per_commit
       ON knowledge_indexes (tenant_id, project_id, base_sha, model, kind, reader_version)
       WHERE purged_at IS NULL`,
    `ALTER TABLE knowledge_indexes DROP COLUMN uploads_sha256`,
  ],
});
