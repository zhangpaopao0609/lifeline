import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** A running Antigravity Hub, as described by its daemon file. */
export interface HubDaemon {
  pid: number;
  httpsPort: number;
  httpPort: number;
  csrfToken: string;
  version: string;
  path: string;
}

/** Effective loopback transport target for a discovered Hub daemon. */
export interface HubEndpoint {
  scheme: 'https' | 'http';
  port: number;
}

/**
 * Resolve which local port and scheme to speak to this Hub daemon.
 * Hub <= 2.37 exposes HTTPS JSON on `httpsPort`; Hub 2.43+ sets `httpsPort: 0`
 * and serves Connect HTTP+JSON directly on `httpPort`.
 */
export function hubEndpointOf(daemon: Pick<HubDaemon, 'httpsPort' | 'httpPort'>): HubEndpoint {
  return daemon.httpsPort > 0
    ? { scheme: 'https', port: daemon.httpsPort }
    : { scheme: 'http', port: daemon.httpPort };
}

/**
 * IO seams so discovery can be tested without a real `~/.gemini` tree.
 * Every override is optional: production uses the `node:fs` / `node:os` defaults.
 */
export interface HubDiscoveryDeps {
  home?: string;
  exists?: (p: string) => boolean;
  readdir?: (p: string) => string[];
  readFile?: (p: string) => string;
  statMtime?: (p: string) => number;
  isPidAlive?: (pid: number) => boolean;
}

/** Hub names its daemon files after `httpPort`: `hub_50348.json`. */
const HUB_FILE_RE = /^hub_\d+\.json$/;

/**
 * Scan `~/.gemini/antigravity/daemon/hub_<httpPort>.json` once and return the
 * best live daemon, or null when the Hub is not running / not installed.
 *
 * No caching: the caller rescans on its own schedule (Hub restarts change both
 * ports and token). Never logs, never writes; the token stays out of messages.
 */
export function discoverAntigravityHub(deps: HubDiscoveryDeps = {}): HubDaemon | null {
  const home = deps.home ?? homedir();
  const exists = deps.exists ?? existsSync;
  const readdir = deps.readdir ?? (p => readdirSync(p));
  const readFile = deps.readFile ?? (p => readFileSync(p, 'utf8'));
  const statMtime = deps.statMtime ?? (p => statSync(p).mtimeMs);
  const isPidAlive = deps.isPidAlive ?? defaultIsPidAlive;

  const dir = join(home, '.gemini', 'antigravity', 'daemon');

  let names: string[];
  try {
    names = readdir(dir);
  }
  catch {
    return null;
  }

  const candidates: Array<{ daemon: HubDaemon; mtime: number | undefined }> = [];
  for (const name of names) {
    if (!HUB_FILE_RE.test(name))
      continue;

    const path = join(dir, name);
    if (!exists(path))
      continue;

    let raw: string;
    try {
      raw = readFile(path);
    }
    catch {
      continue;
    }

    const daemon = parseDaemon(raw, path, isPidAlive);
    if (!daemon)
      continue;

    candidates.push({ daemon, mtime: readMtime(path, statMtime) });
  }

  if (candidates.length === 0)
    return null;

  candidates.sort(compareCandidates);
  return candidates[0].daemon;
}

function parseDaemon(raw: string, path: string, isPidAlive: (pid: number) => boolean): HubDaemon | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  }
  catch {
    return null;
  }

  if (!isRecord(parsed))
    return null;

  const { pid, httpsPort, httpPort, csrfToken, lsVersion } = parsed;

  if (!isPositiveInteger(pid) || !isPidAlive(pid))
    return null;
  const resolvedHttpsPort = httpsPort === undefined ? 0 : httpsPort;
  if (!(resolvedHttpsPort === 0 || isPort(resolvedHttpsPort)) || !isPort(httpPort))
    return null;
  if (typeof csrfToken !== 'string' || csrfToken.length === 0)
    return null;
  if (typeof lsVersion !== 'string')
    return null;

  return {
    pid,
    httpsPort: resolvedHttpsPort,
    httpPort,
    csrfToken,
    version: lsVersion,
    path,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

function isPort(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65535;
}

function readMtime(path: string, statMtime: (p: string) => number): number | undefined {
  try {
    const mtime = statMtime(path);
    return Number.isFinite(mtime) ? mtime : undefined;
  }
  catch {
    return undefined;
  }
}

/**
 * Newest mtime first. If either side has no usable mtime, fall back to the
 * filename (descending) so the choice stays deterministic across scans.
 */
function compareCandidates(
  a: { daemon: HubDaemon; mtime: number | undefined },
  b: { daemon: HubDaemon; mtime: number | undefined },
): number {
  if (a.mtime !== undefined && b.mtime !== undefined && a.mtime !== b.mtime)
    return b.mtime - a.mtime;
  if (a.mtime !== undefined && b.mtime === undefined)
    return -1;
  if (a.mtime === undefined && b.mtime !== undefined)
    return 1;
  if (a.daemon.path === b.daemon.path)
    return 0;
  return a.daemon.path < b.daemon.path ? 1 : -1;
}

/**
 * `kill(pid, 0)` probes existence without signalling. ESRCH = dead; EPERM means
 * the process exists but belongs to another user, which is still alive. Any
 * other failure is treated as dead rather than crashing discovery.
 */
function defaultIsPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  }
  catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}
