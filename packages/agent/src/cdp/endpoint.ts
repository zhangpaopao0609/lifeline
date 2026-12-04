import type { CdpEndpointSource, IdeKind } from '../../../protocol/src/index.js';
import type { ProbeResult } from './probe.js';
import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, posix, win32 } from 'node:path';
import { jetbrainsActivePortFileCandidates } from '../jetbrains-host.js';
import {
  appDataDir,
  cursorActivePortFileCandidates,
  vscodeActivePortFileCandidates,
} from '../win-paths.js';

interface CacheEntry {
  cdpUrl: string;
  source: CdpEndpointSource;
  /** Port file this endpoint came from (`undefined` = configured URL / tunnel). */
  path?: string;
  fileMtime: number | undefined;
  browserUuid: string | undefined;
  hasPortFile: boolean;
}

const cache = new Map<IdeKind, CacheEntry>();

export function clearEndpointCache(ide?: IdeKind): void {
  if (ide)
    cache.delete(ide);
  else cache.clear();
}

export function cursorActivePortCandidates(
  home = homedir(),
  platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  if (platform === 'darwin') {
    return [join(home, 'Library', 'Application Support', 'Cursor', 'DevToolsActivePort')];
  }
  if (platform === 'win32')
    return cursorActivePortFileCandidates(env, home);
  return [join(home, '.config', 'Cursor', 'DevToolsActivePort')];
}

/**
 * Port candidates for **one standalone CodeBuddy channel**.
 *
 * ⚠️ **Each slot lists only its own channels.** With two products installed and
 * running (stable + Insiders), a shared candidate list makes the first readable
 * file win — measured 2026-11-13: with both up, the `codebuddy` slot adopted the
 * stable build's port and the Insiders one was never reachable, so the console
 * showed one product's live state beside the other's history. The `codebuddy`
 * slot (= CN stable + intl, mutually exclusive installs) and the
 * `codebuddy-insiders` slot each own their own file.
 */
export function codeBuddyActivePortCandidates(
  home = homedir(),
  platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  return channelPortCandidates(home, platform, ['CodeBuddy CN', 'CodeBuddy'], env);
}

/** Same shape for the Insiders channel (`~/.codebuddycn-insiders` product, own userDataDir). */
export function codeBuddyInsidersActivePortCandidates(
  home = homedir(),
  platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  return channelPortCandidates(home, platform, ['CodeBuddy CN Insiders'], env);
}

function channelPortCandidates(
  home: string,
  platform: NodeJS.Platform,
  apps: readonly string[],
  env: NodeJS.ProcessEnv,
): string[] {
  // All three layouts are built with `join` on the **host** only where the host is
  // that platform; on a Windows-shaped input the POSIX branches must still render
  // as POSIX (and vice versa), so `posix.join` / `win32.join` are used explicitly.
  const darwin = apps.map(a => posix.join(home, 'Library', 'Application Support', a, 'DevToolsActivePort'));
  const linux = apps.map(a => posix.join(home, '.config', a, 'DevToolsActivePort'));
  // ⚠️ `win32.join`, not the host `join`: this module answers "where on Windows"
  // independent of the host platform, and host `join` on macOS/Linux produces
  // mixed separators (`C:\u\AppData\Roaming/CodeBuddy CN/...`). Same rule as
  // `win-paths.ts`.
  const win = apps.map(a => win32.join(appDataDir(env, home), a, 'DevToolsActivePort'));
  // Current platform first; the other platforms are still listed (uninstall
  // parity, and `readFile` skips what does not exist).
  //
  // ⚠️ **Order** is the only safety; it is not "kinship": `resolveEndpoint`
  // walks candidates and stops on the first **readable, port-parseable** file —
  // it is adopted unless judged `no-listener`, including `not-cdp` / `unknown`
  // (review-R3: do not fall back to the configured port).
  if (platform === 'win32')
    return [...win, ...linux, ...darwin];
  return platform === 'darwin' ? [...darwin, ...linux, ...win] : [...linux, ...darwin, ...win];
}

/**
 * Port candidates for the **VSCode host slot** (`vscode`). Deliberately only the
 * VSCode workbench's own DevToolsActivePort: the port belongs to the VSCode
 * process, which is exactly what a host slot owns.
 *
 * The old merged behavior (VSCode inserted into the CodeBuddy list, plugin-gated)
 * is gone: with both hosts live on one machine, two slots racing for one endpoint
 * is the collision this split exists to remove. Insiders (`Code - Insiders`) is a
 * different user-data-dir and intentionally not listed — it stays invisible
 * rather than silently sharing this slot.
 */
export function vscodeActivePortCandidates(
  home = homedir(),
  platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  if (platform === 'win32')
    return vscodeActivePortFileCandidates(env, home);
  return [join(
    home,
    platform === 'darwin' ? 'Library/Application Support' : '.config',
    'Code',
    'DevToolsActivePort',
  )];
}

/**
 * JCEF（JetBrains 宿主）的 DevToolsActivePort 候选。
 *
 * JCEF 没有 `~/.vscode/argv.json` 那套固定布局：固定端口来自
 * `idea.properties`（见 `jetbrainsCdpUrl`），随机端口才写这个文件。
 * 仍然列出来是因为 `resolveEndpoint` 会把「端口文件里确实有人监听」当作最强证据，
 * 比猜一个回环端口可靠；同时也避免了和 VSCode / CodeBuddy IDE 抢同一个候选表。
 */
export function jetbrainsActivePortCandidates(deps: Parameters<typeof jetbrainsActivePortFileCandidates>[0] = {}): string[] {
  return jetbrainsActivePortFileCandidates(deps);
}

export function parseDevToolsActivePort(text: string): number | undefined {
  const first = text.split(/\r?\n/, 1)[0]?.trim() ?? '';
  if (!/^\d+$/.test(first))
    return undefined;
  const n = Number(first);
  if (n < 1 || n > 65535)
    return undefined;
  return n;
}

/**
 * Browser uuid on line 2 of `DevToolsActivePort` (`/devtools/browser/<uuid>`).
 *
 * It is that IDE instance's identity card (regenerated every start). Compare
 * it with `/json/version`'s browser ws path to know "is this port the instance
 * in the file" — independent of product name.
 * If it cannot be parsed, return undefined (**treat as "this layer unavailable",
 * not "mismatch"**).
 */
export function parseDevToolsActivePortUuid(text: string): string | undefined {
  const second = text.split(/\r?\n/)[1]?.trim() ?? '';
  const raw = /^\/devtools\/browser\/([^/]+)$/.exec(second)?.[1];
  // Strict: a non-canonical uuid is always "could not parse" (this layer
  // unavailable); **never** use it for comparison — a loose parse turns
  // "could not read" into "mismatch" and once blocked a healthy Cursor.
  return raw && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw)
    ? raw
    : undefined;
}

function isLoopbackHost(configuredUrl: string): boolean {
  try {
    // ⚠️ `new URL('http://[::1]:9222').hostname` is **`'[::1]'` (with brackets)**, not `'::1'`.
    // Comparing only `'::1'` classifies a machine configured with `[::1]` as
    // "not loopback" → **silently skip** DevToolsActivePort discovery and
    // connect only to the configured port (review R7, reproduced) → accept both spellings.
    const host = new URL(configuredUrl).hostname;
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  }
  catch {
    return false;
  }
}

function defaultReadFile(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  }
  catch {
    return undefined;
  }
}

function defaultMtime(path: string): number | undefined {
  try {
    return statSync(path).mtimeMs;
  }
  catch {
    return undefined;
  }
}

function firstExistingMtime(
  candidates: string[],
  readFile: (p: string) => string | undefined,
  mtime: (p: string) => number | undefined,
): number | undefined {
  for (const path of candidates) {
    if (readFile(path) !== undefined)
      return mtime(path);
  }
  return undefined;
}

export async function resolveEndpoint(opts: {
  ide: IdeKind;
  configuredUrl: string;
  probe: typeof import('./probe.js').probeCdpEndpoint;
  readFile?: (p: string) => string | undefined;
  candidates: string[];
  mtime?: (p: string) => number | undefined;
}): Promise<{
  cdpUrl: string;
  source: CdpEndpointSource;
  browserUuid?: string;
  /**
   * This call **actually adopted** the port in the file (not merely "read a file").
   *
   * The caller (`CDPBridge`) uses this to clear "this IDE does not use the file
   * we read": adopting a file port = the file location is fine.
   *
   * **It does not directly decide which port to pass on relaunch**: default is
   * `0`; only "after relaunch this file's mtime did not move" switches to the
   * configured port — see `fileLocationOff` in `cdp-bridge.ts` and review Q2(B).
   */
  hasPortFile: boolean;
  /**
   * mtime of the port file we **actually adopted** (`undefined` if we adopted none).
   *
   * The caller uses it to judge "after restarting the IDE, did this file move"
   * — if not, this IDE does not use this file (custom `--user-data-dir`), and
   * only then should we switch to the configured port. **mtime alone needs no extra request**.
   *
   * It must be the adopted file's mtime, not the first candidate's: on a
   * dual-install machine the first readable file can be a leftover from the
   * other* host, and judging "did it move" against a file we never used
   * declares the (working) location wrong.
   */
  fileMtime?: number;
}> {
  const readFile = opts.readFile ?? defaultReadFile;
  const mtime = opts.mtime ?? defaultMtime;

  if (!isLoopbackHost(opts.configuredUrl)) {
    // Tunnel / remote forward: a local file is meaningless, and no candidate was read.
    return { cdpUrl: opts.configuredUrl, source: 'config', hasPortFile: false };
  }

  const cached = cache.get(opts.ide);
  if (cached) {
    // Key on the file this endpoint came from, so a rewrite of *that* file
    // invalidates the entry. A deleted file (IDE exited) yields `undefined`,
    // which never equals a number → miss → we walk again.
    const cachedMtime = cached.path !== undefined
      ? mtime(cached.path)
      : firstExistingMtime(opts.candidates, readFile, mtime);
    if (cached.fileMtime === cachedMtime) {
      // Cached health checks must carry identity too, or classification briefly disagrees with the agent/CLI's final decision.
      const health = await opts.probe(cached.cdpUrl, opts.ide, {
        expect: { browserUuid: cached.browserUuid },
      });
      if (health.kind !== 'no-listener') {
        return {
          cdpUrl: cached.cdpUrl,
          source: cached.source,
          browserUuid: cached.browserUuid,
          hasPortFile: cached.hasPortFile,
          fileMtime: cached.fileMtime,
        };
      }
      cache.delete(opts.ide);
    }
  }

  let adopted: { cdpUrl: string; source: CdpEndpointSource } | undefined;
  let lastProbe: ProbeResult | undefined;
  /** Identity card of the instance in the file. **Only sent out when a file port was actually adopted**; the fallback path has none. */
  let fileUuid: string | undefined;
  /** The file we adopted and its mtime — the caller's `fileLocationOff` judgement and the cache key follow *this* file. */
  let adoptedPath: string | undefined;
  let adoptedMtime: number | undefined;

  for (const path of opts.candidates) {
    const text = readFile(path);
    if (text === undefined)
      continue;
    const port = parseDevToolsActivePort(text);
    if (port === undefined)
      continue;
    // Per candidate: this uuid belongs to **this** file. Carrying the previous
    // file's uuid into the kinship check would report a healthy second host as
    // `foreign` and refuse it.
    const uuid = parseDevToolsActivePortUuid(text);
    const cdpUrl = `http://127.0.0.1:${port}`;
    // Pass instance identity down: a match is that IDE (a rename still counts); a mismatch means another process took the port.
    lastProbe = await opts.probe(cdpUrl, opts.ide, { expect: { browserUuid: uuid } });

    if (lastProbe.kind === 'no-listener') {
      // Nobody is behind this file any more → it is a leftover from a previous
      // run. Continuing is what keeps a stale CodeBuddy file from shadowing a
      // live VSCode one: both hosts write their own `DevToolsActivePort`, and a
      // crashed (not cleanly exited) IDE leaves its file behind. Before this,
      // the walk stopped on the first readable file, so a dual-install machine
      // could never find the live one and relaunched VSCode on every cold start.
      //
      // ⚠️ **Only `no-listener` may continue.** Anything that answers — even a
      // product we cannot name (`not-cdp` / `unknown`) — is adopted below and
      // stops the walk. Guessing a port while something is listening is the R3
      // bug that killed a healthy IDE every ~60s.
      continue;
    }

    // Someone answered: adopt what we learned and stop.
    adopted = { cdpUrl, source: 'active-port-file' };
    fileUuid = uuid;
    adoptedPath = path;
    adoptedMtime = mtime(path);
    break;
  }

  if (!adopted) {
    lastProbe = await opts.probe(opts.configuredUrl, opts.ide);
    adopted = { cdpUrl: opts.configuredUrl, source: 'config-fallback' };
  }

  // **Only actually adopting the port in the file** counts as "can read the
  // port file"; uuid likewise.
  //
  // Returning true when "the file was read but nobody is listening on that
  // port (eventual fallback to the configured port)" would make us think
  // "after restart we can read it back", so we pass 0 again → the new port
  // is written into a directory we may not be able to read → back into the
  // kill loop. Sending the dead file's old uuid is worse: we would compare
  // it against the **new instance** on the configured port and block ourselves.
  const fromFile = adopted.source === 'active-port-file';
  const browserUuid = fromFile ? fileUuid : undefined;
  // No file adopted → keep the old "first readable candidate" answer. Returning
  // `undefined` there would make `cdp-bridge`'s `undefined === undefined`
  // comparison look like "the file did not move" and latch `fileLocationOff`
  // on a machine that never had a port file.
  const fileMtime = fromFile ? adoptedMtime : firstExistingMtime(opts.candidates, readFile, mtime);

  if (lastProbe?.kind === 'no-listener') {
    cache.delete(opts.ide);
  }
  else {
    cache.set(opts.ide, {
      ...adopted,
      path: fromFile ? adoptedPath : undefined,
      fileMtime,
      browserUuid,
      hasPortFile: fromFile,
    });
  }

  return { ...adopted, browserUuid, hasPortFile: fromFile, fileMtime };
}
