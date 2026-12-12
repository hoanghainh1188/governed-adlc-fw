// X05 PR 2 (design/ADR-M114 §2, QUESTIONS #763, #770), static part, no Docker: the `docreader`
// service of the Compose profile `knowledge`. Only the worker reaches it, on an internal network of
// its own; it has no host port and no egress, runs non-root on a read-only root with no
// capability, and has memory, CPU and process limits. The image itself: `pnpm test:docreader`.
import fs from 'node:fs';
import path from 'node:path';

import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';

import { readDeployFile } from './compose';
import { repoRoot } from '../workspace/helpers';

interface Service {
  image?: string;
  build?: { context?: string };
  profiles?: string[];
  networks?: string[] | Record<string, unknown>;
  ports?: unknown[];
  expose?: unknown[];
  user?: string;
  read_only?: boolean;
  tmpfs?: string[];
  cap_drop?: string[];
  security_opt?: string[];
  mem_limit?: string;
  cpus?: string | number;
  pids_limit?: number;
  volumes?: unknown[];
  environment?: Record<string, string>;
}
interface Compose {
  services: Record<string, Service>;
  networks: Record<string, { name?: string; internal?: boolean }>;
}

const compose = parse(readDeployFile('docker-compose.yml'), { merge: true }) as Compose;
const overlay = parse(readDeployFile('docker-compose.images.yml'), {
  customTags: [{ tag: '!reset', resolve: () => null }],
}) as Compose;
const docreader = compose.services.docreader!;
const networksOf = (s: Service): string[] =>
  Array.isArray(s.networks) ? s.networks : Object.keys(s.networks ?? {});

describe('X05 PR 2: the docreader service (ADR-M114 §2)', () => {
  it('is in the profile knowledge only, built from platform/apps/docreader', () => {
    expect(docreader.profiles).toEqual(['knowledge']);
    expect(docreader.image).toBe('sdlc-docreader:0.0.0');
    expect(docreader.build?.context).toBe('../apps/docreader');
    expect(fs.existsSync(path.join(repoRoot(), 'platform/apps/docreader/Dockerfile'))).toBe(true);
  });

  it('is on the internal network docreader only, which only the worker also joins', () => {
    expect(networksOf(docreader)).toEqual(['docreader']);
    expect(compose.networks.docreader?.internal).toBe(true);
    const members = Object.entries(compose.services)
      .filter(([, s]) => networksOf(s).includes('docreader'))
      .map(([name]) => name)
      .sort();
    expect(members).toEqual(['docreader', 'sdlc-worker']);
  });

  it('has no host port and no volume', () => {
    expect(docreader.ports).toBeUndefined();
    expect(docreader.expose).toBeUndefined();
    expect(docreader.volumes).toBeUndefined();
  });

  it('runs as user 10001 on a read-only root, with no capability and no new privileges', () => {
    expect(docreader.user).toBe('10001:10001');
    expect(docreader.read_only).toBe(true);
    expect(docreader.tmpfs).toEqual(['/tmp:size=64m']);
    expect(docreader.cap_drop).toEqual(['ALL']);
    expect(docreader.security_opt).toEqual(['no-new-privileges:true']);
  });

  it('has memory, CPU and process limits', () => {
    expect(docreader.mem_limit).toBe('${SDLC_DOCREADER_MEMORY:-1536m}');
    expect(docreader.cpus).toBe('${SDLC_DOCREADER_CPUS:-1}');
    expect(docreader.pids_limit).toBe(64);
  });

  it('holds no secret: its settings are sizes only', () => {
    expect(Object.keys(docreader.environment ?? {}).sort()).toEqual([
      'DOCREADER_CHILD_MEMORY_MB',
      'DOCREADER_MAX_FILE_BYTES',
    ]);
  });

  it('is never a run egress target or a runner tool service', () => {
    const text = readDeployFile('docker-compose.yml');
    for (const line of text.split('\n').filter((l) => /RUN_EGRESS|TOOL_SERVICES/.test(l))) {
      expect(line).not.toContain('docreader');
    }
  });

  it('comes from the release images.lock on a release checkout (R089)', () => {
    expect(overlay.services.docreader?.image).toBe(
      '${SDLC_IMAGE_DOCREADER:?run through scripts/up.sh (images.lock)}',
    );
  });
});
