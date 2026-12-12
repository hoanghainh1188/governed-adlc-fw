// `adlc docs upload|list|remove` (X05 PR 3a, design/ADR-M89 §2.8) against a mocked API: the raw
// bytes, the name header and the query it sends, what it prints, and the refusals made without a
// request.
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { t } from '@sdlc/messages';
import { describe, expect, it } from 'vitest';

import { DOCS_UPLOAD_MAX_BYTES } from '../../apps/cli/src/commands/docs.js';
import { EXIT } from '../../apps/cli/src/index.js';
import { apiError, useHarness } from './harness.js';

const harness = useHarness();
const PATH = '/v1/projects/shop/documents';
const PROJECT = { id: '00000000-0000-4000-8000-000000000001', slug: 'shop' };
const DOC_ID = '00000000-0000-4000-8000-0000000000d1';

const doc = (removed = false, name: string | null = '要件定義書.xlsx') => ({
  id: DOC_ID,
  name,
  sha256: 'a'.repeat(64),
  bytes: 4,
  format: 'xlsx',
  data_class: 'client_confidential',
  uploaded_by: '00000000-0000-4000-8000-0000000000a1',
  created_at: '2026-12-12T10:00:00.000Z',
  removed,
  removed_at: removed ? '2026-12-12T11:00:00.000Z' : null,
  removed_by: removed ? '00000000-0000-4000-8000-0000000000a1' : null,
  last_used_at: null,
  purged: false,
});

describe('adlc docs upload', () => {
  it('sends the raw bytes, the percent-encoded name and the data class', async () => {
    const h = await harness({
      routes: {
        [`POST ${PATH}`]: {
          status: 201,
          body: { project: PROJECT, created: true, document: doc() },
        },
      },
    });
    const file = join(h.home, '要件定義書.xlsx');
    await writeFile(file, Buffer.from([0x50, 0x4b, 0x03, 0x04]));
    expect(
      await h.run(['docs', 'upload', 'shop', file, '--data-class', 'client_confidential']),
    ).toBe(EXIT.ok);
    const [request] = h.requests;
    expect(request?.method).toBe('POST');
    expect(request?.url.pathname).toBe(PATH);
    expect(request?.url.searchParams.get('data_class')).toBe('client_confidential');
    expect(request?.headers['content-type']).toBe('application/octet-stream');
    expect(decodeURIComponent(request?.headers['x-sdlc-document-name'] ?? '')).toBe(
      '要件定義書.xlsx',
    );
    expect(request?.body).toEqual(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
    expect(h.out).toEqual([
      t('cli.docs.uploaded', {
        project: 'shop',
        id: DOC_ID,
        name: '要件定義書.xlsx',
        format: 'xlsx',
        bytes: 4,
        data_class: 'client_confidential',
      }),
    ]);
  });

  it('uses --name and says when the same file is there already', async () => {
    const h = await harness({
      routes: {
        [`POST ${PATH}`]: {
          status: 200,
          body: { project: PROJECT, created: false, document: doc(false, 'spec.md') },
        },
      },
    });
    const file = join(h.home, 'a.md');
    await writeFile(file, '# Spec\n');
    expect(
      await h.run([
        'docs',
        'upload',
        'shop',
        file,
        '--data-class',
        'internal',
        '--name',
        'spec.md',
      ]),
    ).toBe(EXIT.ok);
    expect(h.requests[0]?.headers['x-sdlc-document-name']).toBe('spec.md');
    expect(h.out[0]).toBe(
      t('cli.docs.unchanged', {
        project: 'shop',
        id: DOC_ID,
        name: 'spec.md',
        format: 'xlsx',
        bytes: 4,
        data_class: 'client_confidential',
      }),
    );
  });

  it('refuses without a request: no or a prohibited data class, a missing file', async () => {
    const h = await harness();
    const file = join(h.home, 'a.md');
    await writeFile(file, '# Spec\n');
    expect(await h.run(['docs', 'upload', 'shop', file])).toBe(EXIT.usage);
    expect(await h.run(['docs', 'upload', 'shop', file, '--data-class', 'prohibited'])).toBe(
      EXIT.usage,
    );
    expect(await h.run(['docs', 'upload', 'Shop!', file, '--data-class', 'internal'])).toBe(
      EXIT.usage,
    );
    expect(
      await h.run(['docs', 'upload', 'shop', join(h.home, 'none.md'), '--data-class', 'internal']),
    ).toBe(EXIT.usage);
    expect(h.err.at(-1)).toBe(t('cli.docs.file_missing'));
    expect(await h.run(['docs', 'upload', 'shop', h.home, '--data-class', 'internal'])).toBe(
      EXIT.usage,
    );
    // A lone surrogate cannot be percent-encoded: a message, not a crash.
    expect(
      await h.run([
        'docs',
        'upload',
        'shop',
        file,
        '--data-class',
        'internal',
        '--name',
        '\ud800.md',
      ]),
    ).toBe(EXIT.usage);
    expect(h.err.at(-1)).toBe(t('cli.docs.name_invalid'));
    expect(h.requests).toHaveLength(0);
  });

  it('refuses a file over the platform maximum before reading it', async () => {
    const h = await harness();
    const file = join(h.home, 'big.pdf');
    const { open } = await import('node:fs/promises');
    const handle = await open(file, 'w');
    await handle.truncate(DOCS_UPLOAD_MAX_BYTES + 1);
    await handle.close();
    expect(await h.run(['docs', 'upload', 'shop', file, '--data-class', 'internal'])).toBe(
      EXIT.usage,
    );
    expect(h.err.at(-1)).toBe(t('cli.docs.file_too_large', { maximum: DOCS_UPLOAD_MAX_BYTES }));
    expect(h.requests).toHaveLength(0);
  });

  it('shows an API refusal', async () => {
    const h = await harness({
      routes: {
        [`POST ${PATH}`]: apiError(409, 'document_refused', { reason: 'too_many_documents' }),
      },
    });
    const file = join(h.home, 'a.md');
    await writeFile(file, '# Spec\n');
    expect(await h.run(['docs', 'upload', 'shop', file, '--data-class', 'internal'])).not.toBe(
      EXIT.ok,
    );
  });
});

describe('adlc docs list', () => {
  it('prints the documents; --all asks for removed ones too', async () => {
    const h = await harness({
      routes: {
        [`GET ${PATH}`]: {
          status: 200,
          body: { project: PROJECT, documents: [doc(), doc(true, null)] },
        },
      },
    });
    expect(await h.run(['docs', 'list', 'shop', '--all'])).toBe(EXIT.ok);
    expect(h.requests[0]?.url.searchParams.get('include_removed')).toBe('true');
    expect(h.out).toEqual([
      t('cli.docs.list_header', { project: 'shop' }),
      t('cli.docs.line', {
        id: DOC_ID,
        name: '要件定義書.xlsx',
        format: 'xlsx',
        bytes: 4,
        data_class: 'client_confidential',
        created_at: '2026-12-12T10:00:00.000Z',
        last_used_at: '-',
      }),
      t('cli.docs.line_removed', {
        id: DOC_ID,
        name: '-',
        format: 'xlsx',
        bytes: 4,
        data_class: 'client_confidential',
        created_at: '2026-12-12T10:00:00.000Z',
        last_used_at: '-',
      }),
    ]);
  });

  it('says when there is none, and sends no include_removed by default', async () => {
    const h = await harness({
      routes: { [`GET ${PATH}`]: { status: 200, body: { project: PROJECT, documents: [] } } },
    });
    expect(await h.run(['docs', 'list', 'shop'])).toBe(EXIT.ok);
    expect(h.requests[0]?.url.searchParams.has('include_removed')).toBe(false);
    expect(h.out).toEqual([t('cli.docs.none', { project: 'shop' })]);
  });
});

describe('adlc docs remove', () => {
  it('sends DELETE with the document ID', async () => {
    const h = await harness({
      routes: {
        [`DELETE ${PATH}/${DOC_ID}`]: {
          status: 200,
          body: { project: PROJECT, document: doc(true, null) },
        },
      },
    });
    expect(await h.run(['docs', 'remove', 'shop', DOC_ID])).toBe(EXIT.ok);
    expect(h.out).toEqual([t('cli.docs.removed', { project: 'shop', id: DOC_ID })]);
  });

  it('refuses an ID that is not a UUID without a request', async () => {
    const h = await harness();
    expect(await h.run(['docs', 'remove', 'shop', '12'])).toBe(EXIT.usage);
    expect(await h.run(['docs', 'nothing', 'shop'])).toBe(EXIT.usage);
    expect(h.requests).toHaveLength(0);
    expect(h.err.at(-1)).toBe(t('cli.docs.usage'));
  });
});
