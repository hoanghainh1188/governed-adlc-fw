// Migration 0063: the document reader's version in the platform's record of indexes (task X05
// PR 2b, design/D-05 §6.1, ADR-M89 §2.2, ADR-M114, QUESTIONS #766, #773). Rules for every
// migration: see the header of 0001-tenancy.ts and design/ADR-M09. Migrations 0001–0062 are merged
// and never edited.
//
// - `knowledge_indexes.reader_version`: the version of the document reader that converted the
//   index's Office and PDF files; empty (every existing row, and every index of a project with no
//   converted format) when the reader was not used. A code, never a text: the reader's own
//   version string (`[A-Za-z0-9._/-]`, at most 100 characters). Fixed after insert: the guard of
//   0039 and 0051 (SQLSTATE SDA26) now also compares it.
// - At most one ready (not purged) row per tenant, project, base commit, model, kind **and reader
//   version**: a new reader version builds a new index of the same commit.
import { defineMigration } from './define.js';

/** The guard of migrations 0039 and 0051, with `reader_version` among the fixed columns. */
function guard(withReader: boolean): string {
  const reader = withReader ? ', NEW.reader_version' : '';
  const oldReader = withReader ? ', OLD.reader_version' : '';
  return `CREATE OR REPLACE FUNCTION knowledge_indexes_guard() RETURNS trigger
       LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
     BEGIN
       IF (NEW.id, NEW.tenant_id, NEW.project_id, NEW.base_sha, NEW.model, NEW.documents,
           NEW.chunks, NEW.bytes, NEW.created_at, NEW.kind${reader})
          IS DISTINCT FROM
          (OLD.id, OLD.tenant_id, OLD.project_id, OLD.base_sha, OLD.model, OLD.documents,
           OLD.chunks, OLD.bytes, OLD.created_at, OLD.kind${oldReader}) THEN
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

export const migration0063KnowledgeReaderVersion = defineMigration({
  up: [
    `ALTER TABLE knowledge_indexes ADD COLUMN reader_version text NOT NULL DEFAULT ''
       CONSTRAINT knowledge_indexes_reader_version_check
         CHECK (reader_version ~ '^[A-Za-z0-9._/-]{0,100}$')`,
    `DROP INDEX knowledge_indexes_one_ready_per_commit`,
    `CREATE UNIQUE INDEX knowledge_indexes_one_ready_per_commit
       ON knowledge_indexes (tenant_id, project_id, base_sha, model, kind, reader_version)
       WHERE purged_at IS NULL`,
    guard(true),
  ],
  // Development only (ADR-M09).
  down: [
    guard(false),
    `DROP INDEX knowledge_indexes_one_ready_per_commit`,
    `CREATE UNIQUE INDEX knowledge_indexes_one_ready_per_commit
       ON knowledge_indexes (tenant_id, project_id, base_sha, model, kind) WHERE purged_at IS NULL`,
    `ALTER TABLE knowledge_indexes DROP COLUMN reader_version`,
  ],
});
