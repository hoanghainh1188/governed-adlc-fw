// D-08 X05 AC2 (design/ADR-M89 §2.8, QUESTIONS #783; D-02 FR-44): when the bytes and the name of a
// document uploaded to a project may be purged, with a fake clock. A removed document goes when
// its removal and its last use are older than the project's retention, never than 180 days; a
// document not removed only by an archive or a client deletion; a hold in the project keeps every
// document; an archive or client deletion waits for the project's open intents.
import {
  addDays,
  documentPurgeDecision,
  documentUriBelongs,
  type DocumentFacts,
} from '../../packages/core/src/retention/rules.js';
import { describe, expect, it } from 'vitest';

const T0 = new Date('2026-01-01T00:00:00.000Z');
const at = (days: number) => addDays(T0, days);

const facts = (over: Partial<DocumentFacts> = {}): DocumentFacts => ({
  now: at(181),
  removedAt: T0,
  lastUsedAt: null,
  activeHolds: 0,
  openIntents: 0,
  retentionDays: 180,
  archivePurgeDue: false,
  ...over,
});

describe('X05 AC2: retention of a removed document', () => {
  it('purges a removed document after the retention from its removal', () => {
    expect(documentPurgeDecision(facts())).toEqual({ purge: true, cause: 'retention' });
    expect(documentPurgeDecision(facts({ now: at(179) }))).toEqual({
      purge: false,
      reason: 'retention',
    });
  });

  it('counts from the later of the removal and the last use', () => {
    expect(documentPurgeDecision(facts({ lastUsedAt: at(10) }))).toEqual({
      purge: false,
      reason: 'retention',
    });
    expect(documentPurgeDecision(facts({ lastUsedAt: at(10), now: at(190) }))).toEqual({
      purge: true,
      cause: 'retention',
    });
    // A last use before the removal changes nothing.
    expect(
      documentPurgeDecision(facts({ removedAt: at(5), lastUsedAt: T0, now: at(185) })),
    ).toEqual({ purge: true, cause: 'retention' });
  });

  it('keeps a document not removed, a held project, an unusable configuration', () => {
    expect(documentPurgeDecision(facts({ removedAt: null, now: at(9999) }))).toEqual({
      purge: false,
      reason: 'in_use',
    });
    expect(documentPurgeDecision(facts({ activeHolds: 1, now: at(9999) }))).toEqual({
      purge: false,
      reason: 'held',
    });
    expect(documentPurgeDecision(facts({ retentionDays: null, now: at(9999) }))).toEqual({
      purge: false,
      reason: 'retention',
    });
  });

  it('never purges for retention under 180 days, whatever the configuration says', () => {
    expect(documentPurgeDecision(facts({ retentionDays: 30, now: at(100) }))).toEqual({
      purge: false,
      reason: 'min_age',
    });
    expect(documentPurgeDecision(facts({ retentionDays: 365, now: at(300) }))).toEqual({
      purge: false,
      reason: 'retention',
    });
    expect(documentPurgeDecision(facts({ retentionDays: 365, now: at(365) }))).toEqual({
      purge: true,
      cause: 'retention',
    });
  });
});

describe('X05 AC2: archive and client deletion', () => {
  it('purges every document, removed or not, of an archived project past its grace', () => {
    expect(
      documentPurgeDecision(facts({ removedAt: null, now: at(1), archivePurgeDue: true })),
    ).toEqual({ purge: true, cause: 'archive' });
    expect(
      documentPurgeDecision(facts({ removedAt: null, now: at(1), clientDeletionDue: true })),
    ).toEqual({ purge: true, cause: 'client_deletion' });
    // Client deletion wins over the archive for the cause.
    expect(
      documentPurgeDecision(facts({ now: at(1), archivePurgeDue: true, clientDeletionDue: true })),
    ).toEqual({ purge: true, cause: 'client_deletion' });
  });

  it('waits for open intents; a hold keeps everything', () => {
    expect(
      documentPurgeDecision(facts({ removedAt: null, archivePurgeDue: true, openIntents: 1 })),
    ).toEqual({ purge: false, reason: 'open' });
    expect(
      documentPurgeDecision(facts({ removedAt: null, clientDeletionDue: true, activeHolds: 2 })),
    ).toEqual({ purge: false, reason: 'held' });
  });
});

describe('X05 PR 3c: the objects of a document', () => {
  const tenant = '11111111-1111-4111-8111-111111111111';
  const project = '22222222-2222-4222-8222-222222222222';
  const doc = '33333333-3333-4333-8333-333333333333';
  const base = `s3://evidence/documents/${tenant}/${project}`;

  it('accepts the bytes and the name of the project in the bucket only', () => {
    expect(documentUriBelongs(`${base}/${doc}.bin`, 'evidence', tenant, project)).toBe(true);
    expect(documentUriBelongs(`${base}/${doc}.name`, 'evidence', tenant, project)).toBe(true);
    expect(documentUriBelongs(`${base}/${doc}.txt`, 'evidence', tenant, project)).toBe(false);
    expect(documentUriBelongs(`${base}/${doc}.bin`, 'other', tenant, project)).toBe(false);
    expect(documentUriBelongs(`${base}/${doc}.bin`, 'evidence', project, project)).toBe(false);
    expect(documentUriBelongs(`${base}/x/${doc}.bin`, 'evidence', tenant, project)).toBe(false);
    expect(
      documentUriBelongs(
        `s3://evidence/packs/${tenant}/${project}/${doc}.bin`,
        'evidence',
        tenant,
        project,
      ),
    ).toBe(false);
  });
});
