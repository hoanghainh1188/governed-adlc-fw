// Migration 0067: the housekeeping functions remove only the tenant of the transaction (issue #598,
// design/ADR-M103 §2, D-05 §6.1, QUESTIONS #791). Rules for every migration: see the header of
// 0001-tenancy.ts and design/ADR-M09. Migrations 0001–0066 are merged and never edited.
//
// - `housekeeping_remove_passkey_challenges` and `housekeeping_remove_web_sessions` (migration
//   0046) run as their owner `platform`, which row-level security does not limit. They now refuse
//   (SQLSTATE SDA35) unless the transaction set `app.tenant_id` (the tenant-bound driver of
//   `forTenant`, ADR-M110) and `p_tenant` equals it: a transaction of tenant A can no longer
//   remove the rows of tenant B. The floors (SDA27), the guard, the owner, the fixed `search_path`
//   and the grants stay as they are (CREATE OR REPLACE keeps the grants).
import { defineMigration } from './define.js';

const SESSION_FLOOR = `interval '7 days'`;
const CHALLENGE_FLOOR = `interval '1 hour'`;

/** The tenant check both functions run first (SDA35). */
const TENANT_CHECK = `IF p_tenant IS NULL
          OR p_tenant IS DISTINCT FROM NULLIF(current_setting('app.tenant_id', true), '')::uuid THEN
         RAISE EXCEPTION 'housekeeping runs only for the tenant of the transaction'
           USING ERRCODE = 'SDA35';
       END IF;`;

function challenges(withTenantCheck: boolean): string {
  return `CREATE OR REPLACE FUNCTION housekeeping_remove_passkey_challenges(p_tenant uuid, p_before timestamptz)
       RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
     DECLARE removed integer;
     BEGIN
       ${withTenantCheck ? TENANT_CHECK : ''}
       IF p_tenant IS NULL OR p_before IS NULL OR p_before > now() - ${CHALLENGE_FLOOR} THEN
         RAISE EXCEPTION 'challenges are removed only 1 hour after their end' USING ERRCODE = 'SDA27';
       END IF;
       PERFORM set_config('sdlc.housekeeping', 'on', true);
       DELETE FROM passkey_challenges
        WHERE tenant_id = p_tenant AND COALESCE(used_at, expires_at) < p_before;
       GET DIAGNOSTICS removed = ROW_COUNT;
       PERFORM set_config('sdlc.housekeeping', 'off', true);
       RETURN removed;
     END $$`;
}

function sessions(withTenantCheck: boolean): string {
  return `CREATE OR REPLACE FUNCTION housekeeping_remove_web_sessions(p_tenant uuid, p_before timestamptz)
       RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
     DECLARE removed integer;
     BEGIN
       ${withTenantCheck ? TENANT_CHECK : ''}
       IF p_tenant IS NULL OR p_before IS NULL OR p_before > now() - ${SESSION_FLOOR} THEN
         RAISE EXCEPTION 'web sessions are removed only 7 days after their end' USING ERRCODE = 'SDA27';
       END IF;
       PERFORM set_config('sdlc.housekeeping', 'on', true);
       DELETE FROM web_sessions s
        WHERE s.tenant_id = p_tenant
          AND LEAST(s.revoked_at, s.expires_at) < p_before
          AND NOT EXISTS (SELECT 1 FROM passkey_challenges c
                           WHERE c.tenant_id = s.tenant_id AND c.session_id = s.id);
       GET DIAGNOSTICS removed = ROW_COUNT;
       PERFORM set_config('sdlc.housekeeping', 'off', true);
       RETURN removed;
     END $$`;
}

export const migration0067HousekeepingTenantCheck = defineMigration({
  up: [challenges(true), sessions(true)],
  // Development only (ADR-M09): the functions of migration 0046.
  down: [challenges(false), sessions(false)],
});
