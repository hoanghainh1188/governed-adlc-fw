// The raw body of a document upload (task X05 PR 3a, ADR-M89 §2.8). The api takes bodies of at
// most 64 KiB (`BODY_LIMIT_BYTES`); a document may be up to 50 MiB, the highest value of
// `knowledge.converted.max_file_bytes`. So:
// - `application/octet-stream` bodies are read as bytes, up to `DOCUMENT_UPLOAD_BODY_LIMIT_BYTES`
//   (Fastify refuses a larger `Content-Length` before reading);
// - before any body is read, a request with that content type is refused unless it is
//   `POST /v1/projects/<slug>/documents` with a CLI token that resolves to an active token (no
//   session cookie), and fewer than `MAX_CONCURRENT_UPLOADS` uploads are being read. A refused
//   request never makes the api buffer a large body.
// The auth guard checks the token again (with its rate limit); the project's own limits are
// checked after the access check (`uploadProjectDocument`). The team access proxy has the same
// limit on this path (`deploy/access/nginx.conf.template`, R082).
import { t } from '@sdlc/messages';

/** The largest upload body: the schema maximum of `knowledge.converted.max_file_bytes`. */
export const DOCUMENT_UPLOAD_BODY_LIMIT_BYTES = 50 * 1024 * 1024;
/** Uploads read at the same time; more wait for nobody: they are refused with 429. */
export const MAX_CONCURRENT_UPLOADS = 4;

const OCTET_STREAM = 'application/octet-stream';
/** `/v1/projects/<slug>/documents`, with no query string or with one. */
const UPLOAD_PATH = /^\/v1\/projects\/[a-z0-9][a-z0-9-]{0,62}\/documents(?:\?.*)?$/;

export interface UploadRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Record<string, string | string[] | undefined>;
}

export interface UploadReply {
  code(status: number): UploadReply;
  send(body: unknown): unknown;
  readonly raw: { once(event: 'close', listener: () => void): unknown };
}

export interface UploadHost {
  addContentTypeParser(
    type: string,
    options: { parseAs: 'buffer'; bodyLimit: number },
    parser: (request: unknown, body: Buffer, done: (err: null, body: Buffer) => void) => void,
  ): void;
  addHook(
    name: 'onRequest',
    hook: (request: UploadRequest, reply: UploadReply) => Promise<unknown>,
  ): void;
}

export interface UploadBodyDeps {
  /** True when the `Authorization` header holds an active API token (`AuthGuard`'s lookup). */
  readonly tokenIsActive: (authorization: string) => Promise<boolean>;
}

function isOctetStream(contentType: string | string[] | undefined): boolean {
  const value = Array.isArray(contentType) ? contentType[0] : contentType;
  return value?.split(';')[0]?.trim().toLowerCase() === OCTET_STREAM;
}

/** True when the request is the upload route with a token and no session cookie. */
export function mayUploadDocument(request: UploadRequest): boolean {
  return (
    request.method === 'POST' &&
    UPLOAD_PATH.test(request.url) &&
    typeof request.headers.authorization === 'string' &&
    request.headers.cookie === undefined
  );
}

export function registerDocumentUploadBody(host: UploadHost, deps: UploadBodyDeps): void {
  let reading = 0;
  const refuse = (reply: UploadReply, status: number, code: string, issue?: string) =>
    reply.code(status).send({
      error: {
        code,
        message: t(
          code === 'rate_limited' ? 'api.error.rate_limited' : 'api.error.invalid_request',
        ),
        ...(issue === undefined ? {} : { details: [{ path: 'body', issue }] }),
      },
    });

  host.addContentTypeParser(
    OCTET_STREAM,
    { parseAs: 'buffer', bodyLimit: DOCUMENT_UPLOAD_BODY_LIMIT_BYTES },
    (_request, body, done) => {
      done(null, body);
    },
  );
  host.addHook('onRequest', async (request, reply) => {
    if (!isOctetStream(request.headers['content-type'])) return;
    if (!mayUploadDocument(request)) return refuse(reply, 415, 'invalid_request', 'not_allowed');
    if (!(await deps.tokenIsActive(request.headers.authorization as string))) {
      return reply.code(401).send({
        error: { code: 'unauthorized', message: t('api.error.unauthorized') },
      });
    }
    if (reading >= MAX_CONCURRENT_UPLOADS) return refuse(reply, 429, 'rate_limited');
    reading += 1;
    reply.raw.once('close', () => {
      reading -= 1;
    });
    return undefined;
  });
}
