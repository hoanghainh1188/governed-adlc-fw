// X05 PR 2 (ADR-M114 §2, QUESTIONS #763, #768–#770): the `docreader` image on a real Docker
// Engine. `pnpm test:docreader` (SDLC_DOCREADER_TEST=1; CI job `sandbox-image`). An existing image
// in SDLC_DOCREADER_IMAGE skips the build.
//
// - Word, Excel, PowerPoint and PDF files become Markdown; a vertically merged cell is filled and a
//   table row stays on one line (fixtures: fictional documents of the X05 spike, fixtures/README.md).
// - Limits per request (characters, sheets, rows, time) and of the server (bytes, unzipped size).
// - Refusals are codes only: an encrypted Office file, a file of another type, a bad request.
// - The container runs as user 10001 with a read-only root and no capability, and its log holds
//   codes and sizes only, never a document's text.
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { HttpDocumentReader } from '@sdlc/adapter-docreader';
import { DocumentReaderError } from '@sdlc/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { repoRoot } from '../../workspace/helpers';

const enabled = process.env.SDLC_DOCREADER_TEST === '1';
const suffix = crypto.randomBytes(4).toString('hex');
const FIXTURES = path.join(__dirname, 'fixtures');
const fixture = (name: string): Buffer => fs.readFileSync(path.join(FIXTURES, name));

function docker(...args: string[]): string {
  return execFileSync('docker', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

/** Starts the image hardened as in Compose, on a loopback port of the test host only. */
async function start(
  image: string,
  name: string,
  env: Record<string, string> = {},
): Promise<string> {
  docker(
    'run',
    '-d',
    '--name',
    name,
    '--read-only',
    '--tmpfs',
    '/tmp:size=64m',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--memory',
    '1g',
    '-p',
    '127.0.0.1::8080',
    ...Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]),
    image,
  );
  const port = docker('port', name, '8080/tcp').split('\n')[0]!.split(':').pop()!;
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 120; i += 1) {
    try {
      if ((await fetch(`${base}/health`)).ok) return base;
    } catch {
      // not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`docreader ${name} did not start`);
}

interface Converted {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

async function convert(base: string, file: Buffer, query: string): Promise<Converted> {
  const res = await fetch(`${base}/convert?${query}`, {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body: file,
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

const lineWith = (markdown: unknown, ...cells: string[]): string | undefined =>
  String(markdown)
    .split('\n')
    .find((line) => cells.every((cell) => line.includes(cell)));

describe.skipIf(!enabled)('X05 live: the docreader image', () => {
  let image: string;
  let base: string;
  const names: string[] = [];

  beforeAll(async () => {
    image = process.env.SDLC_DOCREADER_IMAGE ?? `sdlc-docreader:test-${suffix}`;
    if (!process.env.SDLC_DOCREADER_IMAGE) {
      execFileSync(
        'docker',
        ['build', '-q', '-t', image, path.join(repoRoot(), 'platform/apps/docreader')],
        { stdio: ['ignore', 'pipe', 'inherit'] },
      );
    }
    names.push(`docreader-${suffix}`);
    base = await start(image, names[0]!);
  }, 900_000);

  afterAll(() => {
    for (const name of names) docker('rm', '-f', name);
    if (!process.env.SDLC_DOCREADER_IMAGE) docker('image', 'rm', '-f', image);
  });

  it('runs as user 10001 with a read-only root, no capability and no new privileges', () => {
    interface Inspect {
      readonly Config: { readonly User: string };
      readonly HostConfig: {
        readonly ReadonlyRootfs: boolean;
        readonly CapDrop: string[];
        readonly SecurityOpt: string[];
      };
    }
    const [inspect] = JSON.parse(docker('inspect', names[0]!)) as [Inspect];
    expect(inspect.Config.User).toBe('10001:10001');
    expect(inspect.HostConfig.ReadonlyRootfs).toBe(true);
    expect(inspect.HostConfig.CapDrop).toEqual(['ALL']);
    expect(inspect.HostConfig.SecurityOpt).toContain('no-new-privileges');
  });

  it('reports its reader version', async () => {
    const res = await fetch(`${base}/health`);
    expect(await res.json()).toEqual({ status: 'ok', reader: 'weknora-0.9.1-71c32af/1' });
  });

  it('turns a Word file into Markdown and fills a vertically merged cell', async () => {
    const { status, body } = await convert(base, fixture('requirements-ja.docx'), 'format=docx');
    expect(status).toBe(200);
    expect(body.reader).toBe('weknora-0.9.1-71c32af/1');
    expect(body.markdown).toContain('取締役へ報告');
    // The approver cell is merged over two rows in the document: both rows name it.
    expect(lineWith(body.markdown, '300万円以上', '課長と部長')).toBeDefined();
    expect(body.chars).toBe(String(body.markdown).length);
  });

  it('turns every sheet of a workbook into rows, and counts sheets and rows', async () => {
    const { status, body } = await convert(base, fixture('tables-ja.xlsx'), 'format=xlsx');
    expect(status).toBe(200);
    expect(lineWith(body.markdown, 'product_code', 'char(7)')).toBeDefined();
    expect(lineWith(body.markdown, 'quantity', '1以上9999以下')).toBeDefined();
    expect(body.sheets).toBe(3);
    expect(body.rows).toBeGreaterThan(10);
  });

  it('reads the text layer of a PDF and the text of slides', async () => {
    const pdf = await convert(base, fixture('minutes-ja.pdf'), 'format=pdf');
    expect(pdf.status).toBe(200);
    expect(String(pdf.body.markdown).replace(/\s/g, '')).toContain('福岡倉庫FKOの稼働は第2期');
    const pptx = await convert(base, fixture('slides-ja.pptx'), 'format=pptx');
    expect(pptx.status).toBe(200);
    expect(pptx.body.markdown).toContain('2027年5月6日');
  });

  it.each([
    ['max_rows=3', 'too_many_rows'],
    ['max_sheets=1', 'too_many_sheets'],
    ['max_chars=10', 'too_many_chars'],
  ])('refuses a workbook over the request limit %s (%s)', async (limit, code) => {
    const { status, body } = await convert(base, fixture('tables-ja.xlsx'), `format=xlsx&${limit}`);
    expect(status).toBe(422);
    expect(body).toEqual({ error: code, kind: 'too_large' });
  });

  it('stops a conversion past its time limit', async () => {
    const { status, body } = await convert(
      base,
      fixture('requirements-ja.docx'),
      'format=docx&timeout_ms=1',
    );
    expect(status).toBe(422);
    expect(body).toEqual({ error: 'timeout', kind: 'too_large' });
    // The server still answers after the child was killed.
    expect((await convert(base, fixture('slides-ja.pptx'), 'format=pptx')).status).toBe(200);
  });

  it.each([
    ['an encrypted Office file', Buffer.from('d0cf11e0a1b11ae1000000', 'hex'), 'docx', 'encrypted'],
    ['a PDF sent as Word', fixture('minutes-ja.pdf'), 'docx', 'not_docx'],
    ['a Word file sent as PDF', fixture('requirements-ja.docx'), 'pdf', 'not_pdf'],
    ['a workbook sent as slides', fixture('tables-ja.xlsx'), 'pptx', 'not_pptx'],
  ])('refuses %s as unreadable', async (_what, file, format, code) => {
    const { status, body } = await convert(base, file, `format=${format}`);
    expect(status).toBe(422);
    expect(body).toEqual({ error: code, kind: 'unreadable' });
  });

  it.each(['format=xls', 'format=docx&max_rows=abc', 'format=docx&max_chars=0', ''])(
    'refuses the request %j',
    async (query) => {
      const { status, body } = await convert(base, fixture('requirements-ja.docx'), query);
      expect(status).toBe(400);
      expect(body).toEqual({ error: 'bad_request' });
    },
  );

  it('refuses a file over the server byte limit, and an archive over the unzipped limit', async () => {
    names.push(`docreader-small-${suffix}`);
    const small = await start(image, names[1]!, {
      DOCREADER_MAX_FILE_BYTES: '20000',
      DOCREADER_ZIP_MAX_UNZIPPED_BYTES: '20000',
    });
    const big = await convert(small, fixture('requirements-ja.docx'), 'format=docx');
    expect(big).toEqual({ status: 413, body: { error: 'file_too_large', kind: 'too_large' } });
    const zip = await convert(small, fixture('tables-ja.xlsx'), 'format=xlsx');
    expect(zip).toEqual({ status: 422, body: { error: 'zip_too_large', kind: 'too_large' } });
  });

  it("the worker's client reads the service: text, version and refusals", async () => {
    const client = new HttpDocumentReader({ url: base });
    const limits = { maxChars: 100_000, maxSheets: 20, maxRows: 20_000, timeoutMs: 30_000 };
    await expect(client.version()).resolves.toBe('weknora-0.9.1-71c32af/1');
    const doc = await client.convert('xlsx', fixture('tables-ja.xlsx'), limits);
    expect(doc.sheets).toBe(3);
    expect(doc.markdown).toContain('char(7)');
    await expect(
      client.convert('xlsx', fixture('tables-ja.xlsx'), { ...limits, maxRows: 3 }),
    ).rejects.toMatchObject({ code: 'document_too_large', reason: 'too_many_rows' });
    const error = await client
      .convert('pdf', fixture('requirements-ja.docx'), limits)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DocumentReaderError);
    expect(error).toMatchObject({ code: 'document_unreadable', reason: 'not_pdf' });
  });

  it('refuses to start when a library starts a thread before the first fork', () => {
    // onnxruntime's telemetry starts a thread unless ORT_DISABLE_TELEMETRY is set (the image sets it).
    const out = spawnSync(
      'docker',
      ['run', '--rm', '--read-only', '--tmpfs', '/tmp', '-e', 'ORT_DISABLE_TELEMETRY=0', image],
      { encoding: 'utf8', timeout: 120_000 },
    );
    expect(out.status).toBe(70);
    expect(out.stderr).toContain('"event":"start_refused"');
  });

  it('logs codes and sizes only, never a document text', () => {
    const out = spawnSync('docker', ['logs', names[0]!], { encoding: 'utf8' });
    const lines = `${out.stdout}${out.stderr}`.split('\n').filter((line) => line.trim() !== '');
    expect(lines.length).toBeGreaterThan(5);
    const allowed = [
      'service',
      'event',
      'format',
      'bytes',
      'ms',
      'result',
      'chars',
      'sheets',
      'rows',
    ];
    for (const line of lines) {
      const entry = JSON.parse(line) as Record<string, unknown>;
      expect(entry.service).toBe('docreader');
      if (entry.event === 'convert') {
        expect(
          Object.keys(entry).every((key) => allowed.includes(key)),
          line,
        ).toBe(true);
      }
    }
    for (const text of ['取締役', 'product_code', '福岡', '2027年', 'requirements-ja']) {
      expect(lines.join('\n')).not.toContain(text);
    }
  });
});
