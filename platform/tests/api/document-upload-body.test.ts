// X05 PR 3a (design/ADR-M89 §2.8): only `POST /v1/projects/<slug>/documents` with an active CLI
// token takes a large raw body; any other request with that content type is refused before its
// body is read, so the api never buffers up to 50 MiB for it. At most `MAX_CONCURRENT_UPLOADS`
// bodies are read at the same time.
import { describe, expect, it } from 'vitest';

import {
  DOCUMENT_UPLOAD_BODY_LIMIT_BYTES,
  MAX_CONCURRENT_UPLOADS,
  mayUploadDocument,
  registerDocumentUploadBody,
  type UploadHost,
  type UploadReply,
  type UploadRequest,
} from '../../apps/api/src/documents/upload-body.js';

const request = (
  method: string,
  url: string,
  headers: Record<string, string | undefined> = { authorization: 'Bearer good' },
): UploadRequest => ({ method, url, headers });

const octet = (extra: Record<string, string> = {}) => ({
  'content-type': 'application/octet-stream',
  authorization: 'Bearer good',
  ...extra,
});

describe('mayUploadDocument', () => {
  it('only the upload route, POST, with an Authorization header and no session cookie', () => {
    expect(mayUploadDocument(request('POST', '/v1/projects/shop/documents'))).toBe(true);
    expect(
      mayUploadDocument(request('POST', '/v1/projects/shop/documents?data_class=internal')),
    ).toBe(true);
    expect(mayUploadDocument(request('GET', '/v1/projects/shop/documents'))).toBe(false);
    expect(mayUploadDocument(request('POST', '/v1/projects/shop/documents/x'))).toBe(false);
    expect(mayUploadDocument(request('POST', '/v1/projects/shop/documents/'))).toBe(false);
    expect(mayUploadDocument(request('POST', '/v1/projects/%73hop/documents'))).toBe(false);
    expect(mayUploadDocument(request('POST', '/v1/intents'))).toBe(false);
    expect(mayUploadDocument(request('POST', '/v1/projects/Shop/documents'))).toBe(false);
    expect(mayUploadDocument(request('POST', '/v1/projects/shop/documents', {}))).toBe(false);
    expect(
      mayUploadDocument(
        request('POST', '/v1/projects/shop/documents', {
          authorization: 'Bearer x',
          cookie: 's=1',
        }),
      ),
    ).toBe(false);
  });
});

describe('registerDocumentUploadBody', () => {
  const setUp = () => {
    const parsers: { type: string; bodyLimit: number }[] = [];
    let hook: ((r: UploadRequest, reply: UploadReply) => Promise<unknown>) | undefined;
    const lookups: string[] = [];
    const host: UploadHost = {
      addContentTypeParser: (type, options) => {
        parsers.push({ type, bodyLimit: options.bodyLimit });
      },
      addHook: (_name, h) => {
        hook = h;
      },
    };
    registerDocumentUploadBody(host, {
      tokenIsActive: (authorization) => {
        lookups.push(authorization);
        return Promise.resolve(authorization === 'Bearer good');
      },
    });
    const closers: (() => void)[] = [];
    const run = async (r: UploadRequest) => {
      const sent: { status?: number; body?: unknown; passed: boolean } = { passed: false };
      const reply: UploadReply = {
        code(status: number) {
          sent.status = status;
          return reply;
        },
        send(body: unknown) {
          sent.body = body;
          return reply;
        },
        raw: {
          once: (_event, listener) => {
            closers.push(listener);
          },
        },
      };
      await hook?.(r, reply);
      sent.passed = sent.status === undefined;
      return sent;
    };
    return { parsers, run, lookups, closers };
  };

  it('reads octet-stream bodies as bytes up to 50 MiB', () => {
    const { parsers } = setUp();
    expect(parsers).toEqual([
      { type: 'application/octet-stream', bodyLimit: DOCUMENT_UPLOAD_BODY_LIMIT_BYTES },
    ]);
    expect(DOCUMENT_UPLOAD_BODY_LIMIT_BYTES).toBe(50 * 1024 * 1024);
  });

  it('refuses an octet-stream body on any other route, or without a token, with 415', async () => {
    const { run, lookups } = setUp();
    expect(await run(request('POST', '/v1/intents', octet()))).toMatchObject({
      status: 415,
      passed: false,
    });
    expect(
      await run(
        request('POST', '/v1/projects/shop/documents', {
          'content-type': 'application/octet-stream',
        }),
      ),
    ).toMatchObject({ status: 415, passed: false });
    expect(
      await run(
        request('POST', '/v1/projects/shop/documents', octet({ cookie: 'sdlc_session=x' })),
      ),
    ).toMatchObject({ status: 415, passed: false });
    // Case and parameters of the content type do not matter.
    expect(
      await run(
        request('PUT', '/v1/projects/shop/documents', {
          'content-type': 'Application/Octet-Stream; x=1',
          authorization: 'Bearer good',
        }),
      ),
    ).toMatchObject({ status: 415 });
    expect(lookups).toEqual([]);
  });

  it('refuses a token that is not active with 401, before the body is read', async () => {
    const { run } = setUp();
    const reply = await run(
      request('POST', '/v1/projects/shop/documents', octet({ authorization: 'Bearer junk' })),
    );
    expect(reply).toMatchObject({ status: 401, passed: false });
    expect(reply.body).toMatchObject({ error: { code: 'unauthorized' } });
  });

  it('lets the upload through, and other content types pass untouched', async () => {
    const { run, lookups } = setUp();
    expect(await run(request('POST', '/v1/projects/shop/documents', octet()))).toMatchObject({
      passed: true,
    });
    expect(
      await run(request('POST', '/v1/intents', { 'content-type': 'application/json' })),
    ).toMatchObject({ passed: true });
    expect(lookups).toEqual(['Bearer good']);
  });

  it('reads at most MAX_CONCURRENT_UPLOADS bodies at a time', async () => {
    const { run, closers } = setUp();
    const upload = () => run(request('POST', '/v1/projects/shop/documents', octet()));
    for (let i = 0; i < MAX_CONCURRENT_UPLOADS; i += 1) {
      expect(await upload()).toMatchObject({ passed: true });
    }
    expect(await upload()).toMatchObject({ status: 429, passed: false });
    closers[0]?.();
    expect(await upload()).toMatchObject({ passed: true });
  });
});
