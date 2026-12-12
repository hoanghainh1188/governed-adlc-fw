// Migration 0064: retention of uploaded plans (fix of task U10, design/ADR-M113 §2.3, ADR-M51
// §2.2; D-05 §6.2; QUESTIONS #786). Rules for every migration: see the header of 0001-tenancy.ts
// and design/ADR-M09. Migrations 0001–0063 are merged and never edited.
//
// - The retention loop purges the SeaweedFS file of an uploaded plan (`plan_source = 'uploaded'`)
//   by the same rules as the other evidence (ADR-M51) and keeps the row and its hash:
//   `plans.purged_at` is set once, never cleared.
// - `plans.lock_extended_until`: how far the loop moved the object lock of the plan file forward,
//   for projects that keep evidence longer than the bucket's default lock. It only grows.
// - Every other column stays fixed after insert (trigger SDA33). Repository plans never get either
//   date: they have no file in SeaweedFS. Rows are never deleted.
import { defineMigration } from './define.js';

export const migration0064PlanRetention = defineMigration({
  up: [
    `ALTER TABLE plans
       ADD COLUMN purged_at timestamptz,
       ADD COLUMN lock_extended_until timestamptz,
       ADD CONSTRAINT plans_retention_uploaded_check CHECK (
         plan_source = 'uploaded' OR (purged_at IS NULL AND lock_extended_until IS NULL))`,
    `CREATE FUNCTION plans_fixed() RETURNS trigger
       LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
     BEGIN
       IF (NEW.id, NEW.tenant_id, NEW.intent_id, NEW.version, NEW.planned_files, NEW.summary,
           NEW.plan_sha256, NEW.proposed_by_type, NEW.change_flags, NEW.created_at,
           NEW.commit_sha, NEW.allowed_tools, NEW.submitted_by, NEW.plan_source, NEW.storage_uri)
          IS DISTINCT FROM
          (OLD.id, OLD.tenant_id, OLD.intent_id, OLD.version, OLD.planned_files, OLD.summary,
           OLD.plan_sha256, OLD.proposed_by_type, OLD.change_flags, OLD.created_at,
           OLD.commit_sha, OLD.allowed_tools, OLD.submitted_by, OLD.plan_source, OLD.storage_uri)
       THEN
         RAISE EXCEPTION 'plan %: only purged_at and lock_extended_until change', OLD.id
           USING ERRCODE = 'SDA33';
       END IF;
       IF OLD.purged_at IS NOT NULL AND NEW.purged_at IS DISTINCT FROM OLD.purged_at THEN
         RAISE EXCEPTION 'plan %: purged_at is set once', OLD.id USING ERRCODE = 'SDA33';
       END IF;
       IF OLD.lock_extended_until IS NOT NULL
          AND (NEW.lock_extended_until IS NULL OR NEW.lock_extended_until < OLD.lock_extended_until) THEN
         RAISE EXCEPTION 'plan %: lock_extended_until only grows', OLD.id USING ERRCODE = 'SDA33';
       END IF;
       RETURN NEW;
     END $$`,
    `CREATE TRIGGER plans_fixed BEFORE UPDATE ON plans
       FOR EACH ROW EXECUTE FUNCTION plans_fixed()`,
    `CREATE TRIGGER plans_no_delete BEFORE DELETE ON plans
       FOR EACH ROW EXECUTE FUNCTION forbid_mutation()`,
    `CREATE TRIGGER plans_no_truncate BEFORE TRUNCATE ON plans
       FOR EACH STATEMENT EXECUTE FUNCTION forbid_mutation()`,
    `GRANT UPDATE (purged_at, lock_extended_until) ON plans TO platform_app`,
    // The retention selection: uploaded plans of an intent, not purged.
    `CREATE INDEX plans_retention_idx ON plans (tenant_id, intent_id)
       WHERE plan_source = 'uploaded' AND purged_at IS NULL`,
  ],
  // Development only (ADR-M09).
  down: [
    `DROP INDEX plans_retention_idx`,
    `REVOKE UPDATE (purged_at, lock_extended_until) ON plans FROM platform_app`,
    `DROP TRIGGER plans_no_truncate ON plans`,
    `DROP TRIGGER plans_no_delete ON plans`,
    `DROP TRIGGER plans_fixed ON plans`,
    `DROP FUNCTION plans_fixed()`,
    `ALTER TABLE plans
       DROP CONSTRAINT plans_retention_uploaded_check,
       DROP COLUMN lock_extended_until,
       DROP COLUMN purged_at`,
  ],
});
