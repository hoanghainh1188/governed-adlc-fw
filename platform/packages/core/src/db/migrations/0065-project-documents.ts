// Migration 0065: documents uploaded to a project (task X05 PR 3a, design/D-05 §6.1, ADR-M89 §2.8,
// ADR-M114 §4 (b); QUESTIONS #781–#785). Rules for every migration: see the header of
// 0001-tenancy.ts and design/ADR-M09. Migrations 0001–0064 are merged and never edited.
//
// - `project_documents`: one row per document a person uploaded to a project. Codes, IDs, a hash,
//   a size and dates only (R030, R031): never the file's name, a path or its text. The bytes and
//   the name live in the evidence store (`storage_uri`, `name_uri`), where they can be deleted.
// - A document is removed once (`removed_at`, `removed_by`) and purged once (`purged_at`,
//   `purge_cause`); its use date only grows. Everything else is fixed (trigger SDA34). Never
//   deleted: no DELETE grant.
// - At most one document per tenant, project and content hash that is not removed.
// - Row-level security and both policies of ADR-M110 §2.1, as every table with `tenant_id`.
import { defineMigration } from './define.js';

const TENANT = `(SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid)`;
/** The object of the bytes (`<document ID>.bin`) or of the name (`<document ID>.name`). */
const URI_CHECK = (column: string, tail: string) =>
  `${column} ~ '^s3://[a-z0-9.-]+/documents/[0-9a-f-]{36}/[0-9a-f-]{36}/${tail}$'
   AND char_length(${column}) <= 512`;

export const migration0065ProjectDocuments = defineMigration({
  up: [
    `CREATE TABLE project_documents (
       id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
       tenant_id     uuid NOT NULL,
       project_id    uuid NOT NULL,
       sha256        text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
       bytes         bigint NOT NULL CHECK (bytes > 0),
       format        text NOT NULL CHECK (format IN ('md', 'docx', 'xlsx', 'pptx', 'pdf')),
       data_class    data_class NOT NULL CHECK (data_class <> 'prohibited'),
       storage_uri   text NOT NULL CHECK (${URI_CHECK('storage_uri', '[0-9a-f-]{36}[.]bin')}),
       name_uri      text NOT NULL CHECK (${URI_CHECK('name_uri', '[0-9a-f-]{36}[.]name')}),
       uploaded_by   uuid NOT NULL,
       created_at    timestamptz NOT NULL DEFAULT now(),
       removed_by    uuid,
       removed_at    timestamptz,
       last_used_at  timestamptz,
       purged_at     timestamptz,
       purge_cause   text CHECK (purge_cause IN ('retention', 'archive', 'client_deletion')),
       CONSTRAINT project_documents_tenant_id_id_key UNIQUE (tenant_id, id),
       CONSTRAINT project_documents_project_fkey FOREIGN KEY (tenant_id, project_id)
         REFERENCES projects (tenant_id, id) ON DELETE RESTRICT,
       CONSTRAINT project_documents_uploader_fkey FOREIGN KEY (tenant_id, uploaded_by)
         REFERENCES users (tenant_id, id) ON DELETE RESTRICT,
       CONSTRAINT project_documents_remover_fkey FOREIGN KEY (tenant_id, removed_by)
         REFERENCES users (tenant_id, id) ON DELETE RESTRICT,
       -- Null for an operator on the server (\`system\`), as for other removals.
       CONSTRAINT project_documents_removed CHECK (removed_at IS NOT NULL OR removed_by IS NULL),
       CONSTRAINT project_documents_purged CHECK ((purged_at IS NULL) = (purge_cause IS NULL))
     )`,
    `CREATE UNIQUE INDEX project_documents_one_per_hash
       ON project_documents (tenant_id, project_id, sha256) WHERE removed_at IS NULL`,
    `CREATE INDEX project_documents_project_idx
       ON project_documents (tenant_id, project_id, created_at)`,

    `CREATE FUNCTION project_documents_guard() RETURNS trigger
       LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
     BEGIN
       IF (NEW.id, NEW.tenant_id, NEW.project_id, NEW.sha256, NEW.bytes, NEW.format,
           NEW.data_class, NEW.storage_uri, NEW.name_uri, NEW.uploaded_by, NEW.created_at)
          IS DISTINCT FROM
          (OLD.id, OLD.tenant_id, OLD.project_id, OLD.sha256, OLD.bytes, OLD.format,
           OLD.data_class, OLD.storage_uri, OLD.name_uri, OLD.uploaded_by, OLD.created_at) THEN
         RAISE EXCEPTION 'project document %: fixed columns', OLD.id USING ERRCODE = 'SDA34';
       END IF;
       IF OLD.removed_at IS NOT NULL AND (NEW.removed_at IS DISTINCT FROM OLD.removed_at
                                          OR NEW.removed_by IS DISTINCT FROM OLD.removed_by) THEN
         RAISE EXCEPTION 'project document %: removed once', OLD.id USING ERRCODE = 'SDA34';
       END IF;
       IF OLD.purged_at IS NOT NULL AND (NEW.purged_at IS DISTINCT FROM OLD.purged_at
                                         OR NEW.purge_cause IS DISTINCT FROM OLD.purge_cause) THEN
         RAISE EXCEPTION 'project document %: purged once', OLD.id USING ERRCODE = 'SDA34';
       END IF;
       IF NEW.last_used_at < OLD.last_used_at
          OR (OLD.last_used_at IS NOT NULL AND NEW.last_used_at IS NULL) THEN
         RAISE EXCEPTION 'project document %: the use date never goes back', OLD.id
           USING ERRCODE = 'SDA34';
       END IF;
       RETURN NEW;
     END $$`,
    `CREATE TRIGGER project_documents_guard BEFORE UPDATE ON project_documents
       FOR EACH ROW EXECUTE FUNCTION project_documents_guard()`,
    `REVOKE ALL ON project_documents FROM PUBLIC`,
    `GRANT SELECT, INSERT ON project_documents TO platform_app`,
    `GRANT UPDATE (removed_by, removed_at, last_used_at, purged_at, purge_cause)
       ON project_documents TO platform_app`,

    // ADR-M110 §2.1.
    `ALTER TABLE project_documents ENABLE ROW LEVEL SECURITY`,
    `ALTER TABLE project_documents FORCE ROW LEVEL SECURITY`,
    `CREATE POLICY tenant_isolation ON project_documents TO platform_app
       USING (tenant_id = ${TENANT}) WITH CHECK (tenant_id = ${TENANT})`,
    `CREATE POLICY owner_all ON project_documents TO platform USING (true) WITH CHECK (true)`,
  ],
  // Development only (ADR-M09).
  down: [`DROP TABLE project_documents`, `DROP FUNCTION project_documents_guard()`],
});
