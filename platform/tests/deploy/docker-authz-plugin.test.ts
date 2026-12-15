// H07: the AuthZ plugin HTTP server activates and denies a privileged create (unit, no dockerd).
import { randomBytes } from 'node:crypto';
import { createConnection } from 'node:net';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { OPERATOR_HEADER, startAuthzPlugin } from '../../deploy/docker-authz/src/server.js';

function post(
  socketPath: string,
  url: string,
  body: unknown,
): Promise<{ status: number; json: unknown }> {
  const payload = Buffer.from(JSON.stringify(body), 'utf8');
  return new Promise((resolve, reject) => {
    const sock = createConnection(socketPath);
    const chunks: Buffer[] = [];
    sock.on('data', (c) => chunks.push(c));
    sock.on('error', reject);
    sock.on('connect', () => {
      sock.write(
        [
          `POST ${url} HTTP/1.1`,
          'Host: localhost',
          'Content-Type: application/json',
          `Content-Length: ${payload.length}`,
          'Connection: close',
          '',
          '',
        ].join('\r\n'),
      );
      sock.write(payload);
    });
    sock.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const sep = raw.indexOf('\r\n\r\n');
      const head = sep === -1 ? raw : raw.slice(0, sep);
      const status = Number(/^HTTP\/\d\.\d (\d+)/.exec(head)?.[1] ?? 0);
      const text = sep === -1 ? '' : raw.slice(sep + 4);
      resolve({ status, json: text ? (JSON.parse(text) as unknown) : null });
    });
  });
}

describe('AuthZ plugin server (H07)', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('activates as authz and denies a privileged create body', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sdlc-authz-'));
    dirs.push(dir);
    const socketPath = join(dir, 'sdlc-authz.sock');
    const plugin = await startAuthzPlugin({ socketPath });
    try {
      const activate = await post(socketPath, '/Plugin.Activate', {});
      expect(activate.status).toBe(200);
      expect(activate.json).toEqual({ Implements: ['authz'] });

      // Engine JSON tag is RequestUri (moby authorization.Request); RequestURI kept as alias.
      const denied = await post(socketPath, '/AuthZPlugin.AuthZReq', {
        RequestMethod: 'POST',
        RequestUri: '/v1.44/containers/create',
        RequestBody: Buffer.from(
          JSON.stringify({ HostConfig: { Privileged: true } }),
          'utf8',
        ).toString('base64'),
      });
      expect(denied.status).toBe(200);
      expect(denied.json).toMatchObject({ Allow: false, Msg: 'authz.denied:privileged' });

      const allowed = await post(socketPath, '/AuthZPlugin.AuthZReq', {
        RequestMethod: 'POST',
        RequestUri: '/v1.44/containers/create',
        RequestBody: Buffer.from(
          JSON.stringify({
            Image: 'x@sha256:' + 'a'.repeat(64),
            HostConfig: { NetworkMode: 'sdlc-run-00000000-0000-0000-0000-000000000001' },
          }),
          'utf8',
        ).toString('base64'),
      });
      expect(allowed.json).toEqual({ Allow: true });

      const aliasDenied = await post(socketPath, '/AuthZPlugin.AuthZReq', {
        RequestMethod: 'POST',
        RequestURI: '/v1.44/containers/create',
        RequestBody: Buffer.from(
          JSON.stringify({ HostConfig: { Privileged: true } }),
          'utf8',
        ).toString('base64'),
      });
      expect(aliasDenied.json).toMatchObject({ Allow: false, Msg: 'authz.denied:privileged' });

      const res = await post(socketPath, '/AuthZPlugin.AuthZRes', {
        RequestMethod: 'POST',
        RequestUri: '/v1.44/containers/create',
        ResponseStatusCode: 201,
      });
      expect(res.json).toEqual({ Allow: true });
    } finally {
      await plugin.close();
    }
  });

  it('#596: denies exec, a host-bind volume and a connect to bridge through the Engine request', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sdlc-authz-'));
    dirs.push(dir);
    const socketPath = join(dir, 'sdlc-authz.sock');
    const plugin = await startAuthzPlugin({ socketPath });
    const b64 = (body: unknown) => Buffer.from(JSON.stringify(body), 'utf8').toString('base64');
    const ask = (uri: string, body?: unknown) =>
      post(socketPath, '/AuthZPlugin.AuthZReq', {
        RequestMethod: 'POST',
        RequestUri: uri,
        ...(body === undefined ? {} : { RequestBody: b64(body) }),
      });
    try {
      expect((await ask('/v1.47/containers/abc/exec', { Cmd: ['sh'] })).json).toMatchObject({
        Allow: false,
        Msg: 'authz.denied:exec',
      });
      const hostBind = { Name: 'v', DriverOpts: { type: 'none', device: '/', o: 'bind' } };
      expect((await ask('/v1.47/volumes/create', hostBind)).json).toMatchObject({
        Allow: false,
        Msg: 'authz.denied:volume_driver_opts',
      });
      expect((await ask('/v1.47/volumes/create')).json).toMatchObject({
        Allow: false,
        Msg: 'authz.denied:empty_body',
      });
      expect(
        (await ask('/v1.47/networks/bridge/connect', { Container: 'sdlc-sandbox-x' })).json,
      ).toMatchObject({ Allow: false, Msg: 'authz.denied:network_connect' });
      expect(
        (
          await ask('/v1.47/networks/sdlc-run-00000000-0000-0000-0000-000000000001/connect', {
            Container: 'sdlc-egress',
          })
        ).json,
      ).toEqual({ Allow: true });
      expect((await ask('/v1.47/volumes/create', { Name: 'v', Driver: 'local' })).json).toEqual({
        Allow: true,
      });
    } finally {
      await plugin.close();
    }
  });

  const privileged = Buffer.from(
    JSON.stringify({ HostConfig: { Privileged: true, Binds: ['/var/run/docker.sock:/s'] } }),
    'utf8',
  ).toString('base64');

  async function withKeyFile(
    content: string | null,
    mode: number,
    check: (socketPath: string) => Promise<void>,
  ): Promise<void> {
    const dir = mkdtempSync(join(tmpdir(), 'sdlc-authz-'));
    dirs.push(dir);
    const socketPath = join(dir, 'sdlc-authz.sock');
    const operatorKeyFile = join(dir, 'operator-key');
    if (content !== null) {
      writeFileSync(operatorKeyFile, content, { mode });
      chmodSync(operatorKeyFile, mode);
    }
    const plugin = await startAuthzPlugin({ socketPath, operatorKeyFile });
    try {
      await check(socketPath);
    } finally {
      await plugin.close();
    }
  }

  const create = (socketPath: string, headers?: Record<string, string>) =>
    post(socketPath, '/AuthZPlugin.AuthZReq', {
      RequestMethod: 'POST',
      RequestUri: '/v1.51/containers/create',
      RequestBody: privileged,
      ...(headers === undefined ? {} : { RequestHeaders: headers }),
    });

  it('lets the operator key skip the denylist, in any header case (QUESTIONS #661)', async () => {
    const key = randomBytes(32).toString('hex');
    await withKeyFile(`${key}\n`, 0o600, async (socketPath) => {
      expect((await create(socketPath, { [OPERATOR_HEADER]: key })).json).toEqual({ Allow: true });
      expect((await create(socketPath, { 'x-sdlc-operator': key })).json).toEqual({ Allow: true });
      // No header, another header or a wrong key: the denylist applies.
      expect((await create(socketPath)).json).toMatchObject({ Allow: false });
      expect((await create(socketPath, { 'User-Agent': key })).json).toMatchObject({
        Allow: false,
      });
      const wrong = randomBytes(32).toString('hex');
      expect((await create(socketPath, { [OPERATOR_HEADER]: wrong })).json).toMatchObject({
        Allow: false,
        Msg: 'authz.denied:privileged',
      });
    });
  });

  it('trusts no key when the file is missing, readable by others or too short', async () => {
    const key = randomBytes(32).toString('hex');
    const cases: { content: string | null; mode: number; sent: string }[] = [
      { content: null, mode: 0o600, sent: key },
      { content: key, mode: 0o644, sent: key },
      { content: 'short', mode: 0o600, sent: 'short' },
      { content: '', mode: 0o600, sent: '' },
    ];
    for (const { content, mode, sent } of cases) {
      await withKeyFile(content, mode, async (socketPath) => {
        expect((await create(socketPath, { [OPERATOR_HEADER]: sent })).json).toMatchObject({
          Allow: false,
        });
      });
    }
  });
});
