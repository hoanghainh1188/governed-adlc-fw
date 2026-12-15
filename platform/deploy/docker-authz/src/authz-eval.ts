// Shared Docker AuthZ denylist (task H07, ADR-M105; issue #596, QUESTIONS #792). The guard and the
// AuthZ plugin both call evaluateAuthz so a bypass of the runner still hits the Engine. Inspected:
// containers/create, networks/create, networks/{name}/connect, volumes/create and containers/{id}/exec
// (always refused: the runner never calls it). Allowlist hardening stays in docker/guard.ts; this
// file only refuses host-escape options.
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import rulesJson from './authz-rules.json' with { type: 'json' };

export interface AuthzDecision {
  readonly allow: boolean;
  /** Stable reason code when denied; never free text from the request. */
  readonly reason?: string;
}

export interface AuthzRules {
  readonly version: number;
  readonly containerCreate: {
    readonly refusePrivileged: boolean;
    readonly refuseHostNamespaces: readonly string[];
    /** Keys whose `container:<id>` value (sharing another container's namespace) is refused. */
    readonly refuseContainerNamespaces: readonly string[];
    readonly refuseHostNetworkMode: boolean;
    readonly refuseCapAdd: boolean;
    readonly refuseDevices: boolean;
    readonly refuseDeviceCgroupRules: boolean;
    readonly refuseBinds: boolean;
    readonly refuseBindMounts: boolean;
    readonly refusePublishAllPorts: boolean;
    readonly refusePortBindings: boolean;
    readonly refuseSecurityOptSubstrings: readonly string[];
  };
  readonly networkCreate: {
    readonly requireInternal: boolean;
    readonly refuseDrivers: readonly string[];
  };
  /** A container joins only a network whose name matches one of these (never an ID). */
  readonly networkConnect: {
    readonly allowNetworkNames: readonly string[];
  };
  readonly volumeCreate: {
    readonly allowDrivers: readonly string[];
    readonly refuseDriverOpts: boolean;
  };
  readonly containerExec: {
    readonly refuseAll: boolean;
  };
}

/**
 * Options of one Engine (task H06, ADR-M25 §2.12, QUESTIONS #703). `requireRuntime`: every create
 * that gives a container a run's workspace volume (`sdlc-ws-…`) must name this runtime (`runsc` or
 * `kata`), so a runner bug cannot start a repository's code on the host's kernel. Unset: no check.
 */
export interface AuthzOptions {
  readonly requireRuntime?: string;
}

/** The runtimes the plugin may require (the same closed list as the runner's settings). */
export const AUTHZ_RUNTIMES = ['runsc', 'kata'] as const;

/** The denylist file both callers must use (AC2). */
export const AUTHZ_RULES: AuthzRules = rulesJson;

/** Absolute path of the shared rules file next to this module (parity tests). */
export const AUTHZ_RULES_PATH = join(dirname(fileURLToPath(import.meta.url)), 'authz-rules.json');

const CREATE_CONTAINER = /\/containers\/create(?:\?|$)/;
const CREATE_NETWORK = /\/networks\/create(?:\?|$)/;
const CONNECT_NETWORK = /\/networks\/([^/?]+)\/connect$/;
const CREATE_VOLUME = /\/volumes\/create$/;
const CONTAINER_EXEC = /\/containers\/[^/?]+\/exec$/;

const CONNECT_NAMES: readonly RegExp[] = AUTHZ_RULES.networkConnect.allowNetworkNames.map(
  (pattern) => new RegExp(pattern),
);

function pathOnly(uri: string): string {
  const q = uri.indexOf('?');
  return q === -1 ? uri : uri.slice(0, q);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function deny(reason: string): AuthzDecision {
  return { allow: false, reason };
}

/** A Docker volume name (the Engine's own rule): never a host path. */
const VOLUME_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

/**
 * True when a `Binds` entry mounts a host path (QUESTIONS #661). Docker Compose sends a named
 * volume as `<volume>:<path>[:<options>]` in `Binds`, not in `Mounts`; that entry passes. Any
 * other entry (a host path, a relative path, no source, not a string) counts as a host bind.
 */
function isHostBind(entry: unknown): boolean {
  if (typeof entry !== 'string') return true;
  const colon = entry.indexOf(':');
  if (colon <= 0) return true;
  return !VOLUME_NAME.test(entry.slice(0, colon));
}

/** The volume of a run's workspace (runner `names.ts`): where a repository's code lives. */
const WORKSPACE_VOLUME = /^sdlc-ws-/;

/**
 * True when the create gives the container a run's workspace: a `sdlc-ws-…` volume in `Mounts` or
 * `Binds`, or any `VolumesFrom` (it could take the volumes of a sandbox).
 */
function touchesWorkspace(host: Record<string, unknown>): boolean {
  const mounts: readonly unknown[] = Array.isArray(host.Mounts) ? host.Mounts : [];
  for (const mount of mounts) {
    const source = asRecord(mount)?.Source;
    if (typeof source === 'string' && WORKSPACE_VOLUME.test(source)) return true;
  }
  const binds: readonly unknown[] = Array.isArray(host.Binds) ? host.Binds : [];
  if (binds.some((entry) => typeof entry === 'string' && WORKSPACE_VOLUME.test(entry))) {
    return true;
  }
  return Array.isArray(host.VolumesFrom) && host.VolumesFrom.length > 0;
}

function checkContainerCreate(body: unknown, options: AuthzOptions): AuthzDecision {
  const cfg = AUTHZ_RULES.containerCreate;
  const top = asRecord(body) ?? {};
  const host = asRecord(top.HostConfig) ?? {};

  if (cfg.refusePrivileged && host.Privileged === true) return deny('privileged');

  if (
    cfg.refuseHostNetworkMode &&
    typeof host.NetworkMode === 'string' &&
    host.NetworkMode.trim().toLowerCase() === 'host'
  ) {
    return deny('network_mode_host');
  }

  for (const key of cfg.refuseHostNamespaces) {
    if (key === 'NetworkMode') continue;
    const value = host[key];
    if (typeof value === 'string' && value.trim().toLowerCase() === 'host') {
      return deny(`host_namespace_${key.toLowerCase()}`);
    }
  }

  for (const key of cfg.refuseContainerNamespaces) {
    const value = host[key];
    if (typeof value === 'string' && value.trim().toLowerCase().startsWith('container:')) {
      return deny(`container_namespace_${key.toLowerCase()}`);
    }
  }

  if (cfg.refuseCapAdd) {
    const capAdd = host.CapAdd;
    if (Array.isArray(capAdd) && capAdd.length > 0) return deny('cap_add');
  }

  if (cfg.refuseDevices) {
    const devices = host.Devices;
    if (Array.isArray(devices) && devices.length > 0) return deny('devices');
  }

  if (cfg.refuseDeviceCgroupRules) {
    const rulesList = host.DeviceCgroupRules;
    if (Array.isArray(rulesList) && rulesList.length > 0) return deny('device_cgroup_rules');
  }

  if (cfg.refuseBinds) {
    const binds = host.Binds;
    if (Array.isArray(binds) && binds.some(isHostBind)) return deny('binds');
  }

  if (cfg.refuseBindMounts) {
    const mounts = host.Mounts;
    if (Array.isArray(mounts)) {
      for (const mount of mounts) {
        const m = asRecord(mount);
        if (m?.Type === 'bind') return deny('bind_mount');
      }
    }
  }

  if (cfg.refusePublishAllPorts && host.PublishAllPorts === true) {
    return deny('publish_all_ports');
  }

  if (cfg.refusePortBindings) {
    const ports = host.PortBindings;
    if (ports !== undefined && ports !== null) {
      if (Array.isArray(ports) && ports.length > 0) return deny('port_bindings');
      const record = asRecord(ports);
      if (record && Object.keys(record).length > 0) return deny('port_bindings');
    }
  }

  if (cfg.refuseSecurityOptSubstrings.length > 0) {
    const opts = host.SecurityOpt;
    if (Array.isArray(opts)) {
      for (const opt of opts) {
        if (typeof opt !== 'string') continue;
        // Docker accepts both `seccomp:unconfined` and `seccomp=unconfined`.
        const lower = opt.toLowerCase().replace(/\s+/g, '').replace(/=/g, ':');
        for (const needle of cfg.refuseSecurityOptSubstrings) {
          if (lower.includes(needle)) return deny('security_opt');
        }
      }
    }
  }

  if (options.requireRuntime !== undefined && touchesWorkspace(host)) {
    if (host.Runtime !== options.requireRuntime) return deny('runtime_required');
  }

  return { allow: true };
}

function checkNetworkCreate(body: unknown): AuthzDecision {
  const cfg = AUTHZ_RULES.networkCreate;
  const top = asRecord(body) ?? {};

  const driver = typeof top.Driver === 'string' ? top.Driver : '';
  if (cfg.refuseDrivers.includes(driver)) return deny('network_driver');
  if (cfg.requireInternal && top.Internal !== true) return deny('network_not_internal');

  return { allow: true };
}

/**
 * A connect only to a run, tool or tool service network, by its name (issue #596). A network ID,
 * `bridge`, `host` or the Compose network of the platform is refused: those are not internal.
 */
function checkNetworkConnect(encodedName: string): AuthzDecision {
  let name: string;
  try {
    name = decodeURIComponent(encodedName);
  } catch {
    return deny('network_connect');
  }
  return CONNECT_NAMES.some((pattern) => pattern.test(name))
    ? { allow: true }
    : deny('network_connect');
}

/** A volume only with an allowed driver and no driver options (a `local` volume can bind a host path). */
function checkVolumeCreate(body: unknown): AuthzDecision {
  const cfg = AUTHZ_RULES.volumeCreate;
  const top = asRecord(body) ?? {};
  const driver = top.Driver === undefined || top.Driver === '' ? 'local' : top.Driver;
  if (typeof driver !== 'string' || !cfg.allowDrivers.includes(driver)) {
    return deny('volume_driver');
  }
  if (cfg.refuseDriverOpts && top.DriverOpts !== undefined && top.DriverOpts !== null) {
    const opts = asRecord(top.DriverOpts);
    if (!opts || Object.keys(opts).length > 0) return deny('volume_driver_opts');
  }
  return { allow: true };
}

/** True when the plugin must read the body of this call (create, connect, volume). */
export function authzInspectsBody(method: string, requestUri: string): boolean {
  if (method.toUpperCase() !== 'POST') return false;
  const path = pathOnly(requestUri);
  return (
    CREATE_CONTAINER.test(path) ||
    CREATE_NETWORK.test(path) ||
    CONNECT_NETWORK.test(path) ||
    CREATE_VOLUME.test(path)
  );
}

/**
 * Decide whether Docker may accept this API call. Create, connect and volume bodies are inspected
 * and every exec is refused; everything else is allowed so the runner can pull, start, log and
 * remove.
 */
export function evaluateAuthz(
  method: string,
  requestUri: string,
  body: unknown,
  options: AuthzOptions = {},
): AuthzDecision {
  const path = pathOnly(requestUri);
  if (method.toUpperCase() !== 'POST') return { allow: true };
  if (CONTAINER_EXEC.test(path)) {
    return AUTHZ_RULES.containerExec.refuseAll ? deny('exec') : { allow: true };
  }
  if (CREATE_CONTAINER.test(path)) return checkContainerCreate(body, options);
  if (CREATE_NETWORK.test(path)) return checkNetworkCreate(body);
  const connect = CONNECT_NETWORK.exec(path);
  if (connect) return checkNetworkConnect(connect[1]!);
  if (CREATE_VOLUME.test(path)) return checkVolumeCreate(body);
  return { allow: true };
}

/** Parse a JSON body; an empty body or invalid JSON on an inspected path is refused closed. */
export function evaluateAuthzRaw(
  method: string,
  requestUri: string,
  rawBody: string | Uint8Array | null | undefined,
  options: AuthzOptions = {},
): AuthzDecision {
  if (!authzInspectsBody(method, requestUri))
    return evaluateAuthz(method, requestUri, null, options);
  if (rawBody === null || rawBody === undefined || rawBody === '') {
    return deny('empty_body');
  }
  const text = typeof rawBody === 'string' ? rawBody : Buffer.from(rawBody).toString('utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return deny('invalid_json');
  }
  return evaluateAuthz(method, requestUri, parsed, options);
}
