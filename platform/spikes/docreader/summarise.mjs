// X05 spike: summarise the Trivy reports of scan.sh into results/trivy.json (counts, IDs, package names,
// licence names only) and the readers' timings and peak memory into results/resources.json.
import { readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const STATE = process.env.X05_STATE_DIR ?? join(process.env.TMPDIR ?? '/tmp', 'x05-docreader');
const trivy = {};
for (const f of readdirSync(join(STATE, 'trivy')).sort()) {
  const r = JSON.parse(readFileSync(join(STATE, 'trivy', f), 'utf8'));
  const seen = new Map();
  const licences = {};
  for (const res of r.Results ?? []) {
    for (const v of res.Vulnerabilities ?? []) {
      const k = `${v.VulnerabilityID} ${v.PkgName}`;
      if (!seen.has(k))
        seen.set(k, {
          sev: v.Severity,
          os: res.Class === 'os-pkgs',
          fixed: Boolean(v.FixedVersion),
        });
    }
    // Licences of the libraries only: the operating system's GPL and LGPL packages are in every image.
    if (res.Target === 'OS Packages') continue;
    for (const l of res.Licenses ?? []) {
      if (!['forbidden', 'restricted', 'reciprocal'].includes(l.Category)) continue;
      (licences[l.Category] ??= new Set()).add(`${l.PkgName} (${l.Name})`);
    }
  }
  const count = (pred) => {
    const out = { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, UNKNOWN: 0 };
    for (const v of seen.values()) if (pred(v)) out[v.sev] += 1;
    return out;
  };
  trivy[f.replace(/\.json$/, '')] = {
    all: count(() => true),
    os_packages: count((v) => v.os),
    language_packages: count((v) => !v.os),
    critical_with_fix: [...seen.entries()].filter(([, v]) => v.sev === 'CRITICAL' && v.fixed)
      .length,
    critical: [...seen.entries()]
      .filter(([, v]) => v.sev === 'CRITICAL')
      .map(([k]) => k)
      .sort(),
    licences: Object.fromEntries(Object.entries(licences).map(([c, s]) => [c, [...s].sort()])),
  };
}
writeFileSync(
  new URL('./results/trivy.json', import.meta.url),
  JSON.stringify(trivy, null, 2) + '\n',
);

const resources = {};
for (const reader of readdirSync(join(STATE, 'out')).sort()) {
  const dir = join(STATE, 'out', reader);
  if (!existsSync(join(dir, 'timings.json'))) continue;
  const t = JSON.parse(readFileSync(join(dir, 'timings.json'), 'utf8'));
  const bytes = Object.fromEntries(
    readdirSync(join(STATE, 'corpus')).map((f) => [
      f,
      readFileSync(join(STATE, 'corpus', f)).length,
    ]),
  );
  resources[reader] = {
    peak_memory_mib: Number(readFileSync(join(dir, 'memory.txt'), 'utf8').trim()),
    files: Object.fromEntries(
      Object.entries(t).map(([f, v]) => [
        f,
        {
          bytes: bytes[f],
          seconds: Number(Number(v.seconds).toFixed(3)),
          chars: v.chars,
          error: v.error,
        },
      ]),
    ),
  };
}
writeFileSync(
  new URL('./results/resources.json', import.meta.url),
  JSON.stringify(resources, null, 2) + '\n',
);
for (const [i, v] of Object.entries(trivy))
  console.log(
    i,
    JSON.stringify(v.all),
    'os',
    JSON.stringify(v.os_packages),
    'critical',
    v.critical.length,
    'licences',
    JSON.stringify(Object.fromEntries(Object.entries(v.licences).map(([c, s]) => [c, s.length]))),
  );
