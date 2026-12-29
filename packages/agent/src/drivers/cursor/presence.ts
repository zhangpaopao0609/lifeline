/**
 * Cycle-free presence gate for the legacy Cursor (< 3.32.4) desktop slot.
 *
 * Returns `true` only when:
 * 1. `canControlIde(platform, env)` allows IDE control (`darwin`, `win32`, or
 *    `linux` with `LIFELINE_LINUX_CDP=1`).
 * 2. A Cursor app bundle / executable candidate exists.
 * 3. That candidate's `product.json` (when readable) does NOT identify an
 *    in-place upgraded Grok Build install.
 * 4. That candidate's Electron `EnableNodeCliInspectArguments` fuse is strictly
 *    `'enabled'` (rejects both `'disabled'` from 3.32.4+ and `'unknown'`).
 *
 * Does NOT import `drivers/cursor/relaunch.ts` so `presence.ts` stays acyclic.
 */
import type { ElectronInspectFuseState } from '../../cdp/electron-fuses.js';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';
import { electronFuseBinaryPath, inspectElectronInspectFuse } from '../../cdp/electron-fuses.js';
import {
  defaultQueryRegistry,
  defaultQueryUninstallRegistry,
  findDarwinRunningAppBundles,
} from '../../cdp/relaunch-engine.js';
import { canControlIde } from '../../live-ides.js';
import { CURSOR_APP_PATHS_EXES, cursorExeCandidates, findIdeExe } from '../../win-paths.js';
import { isGrokBuildProductJson } from '../grok-build/discovery.js';

export interface LegacyCursorPresenceDeps {
  exists?: (path: string) => boolean;
  readFile?: (path: string) => string;
  home?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  findBundle?: () => string | undefined;
  findBundles?: () => string[];
  findExe?: () => string | undefined;
  inspectFuse?: (binaryPath: string) => ElectronInspectFuseState;
}

interface ResolvedPresenceContext {
  isRealHost: boolean;
  exists: (path: string) => boolean;
  reader: ((path: string) => string) | null;
  home: string;
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  inspectFuse: (binaryPath: string) => ElectronInspectFuseState;
}

/**
 * True when all host-identity deps are omitted or strictly identical to the
 * process defaults (matching `grokBuildInstalled()` so `detectLiveIdes()`,
 * which materializes defaults before forwarding them, still probes the real host).
 */
export function isRealHostCursorDeps(deps: LegacyCursorPresenceDeps = {}): boolean {
  return (deps.exists === undefined || deps.exists === existsSync)
    && (deps.home === undefined || deps.home === homedir())
    && (deps.platform === undefined || deps.platform === process.platform)
    && (deps.env === undefined || deps.env === process.env);
}

function resolveContext(deps: LegacyCursorPresenceDeps): ResolvedPresenceContext {
  const isRealHost = isRealHostCursorDeps(deps);
  const exists = deps.exists ?? existsSync;
  const reader: ((path: string) => string) | null = deps.readFile ?? (
    isRealHost ? p => readFileSync(p, 'utf8') : null
  );
  const inspectFuse: (binaryPath: string) => ElectronInspectFuseState = deps.inspectFuse ?? (
    isRealHost ? bin => inspectElectronInspectFuse(bin) : () => 'unknown'
  );
  return {
    isRealHost,
    exists,
    reader,
    home: deps.home ?? homedir(),
    platform: deps.platform ?? process.platform,
    env: deps.env ?? process.env,
    inspectFuse,
  };
}

function safeExists(exists: (path: string) => boolean, path: string): boolean {
  try {
    return exists(path);
  }
  catch {
    return false;
  }
}

function productJsonPathFor(installPath: string, platform: NodeJS.Platform): string {
  if (platform === 'darwin')
    return posix.join(installPath, 'Contents', 'Resources', 'app', 'product.json');
  if (platform === 'win32')
    return win32.join(win32.dirname(installPath), 'resources', 'app', 'product.json');
  return posix.join(posix.dirname(installPath), 'resources', 'app', 'product.json');
}

function checkGrokBuildProduct(
  installPath: string,
  platform: NodeJS.Platform,
  exists: (path: string) => boolean,
  reader: ((path: string) => string) | null,
): boolean {
  if (reader === null)
    return false;
  const productPath = productJsonPathFor(installPath, platform);
  if (!safeExists(exists, productPath))
    return false;
  try {
    return isGrokBuildProductJson(reader(productPath));
  }
  catch {
    return false;
  }
}

function checkLegacyCursorInstall(
  installPath: string,
  platform: NodeJS.Platform,
  exists: (path: string) => boolean,
  reader: ((path: string) => string) | null,
  inspectFuse: (binaryPath: string) => ElectronInspectFuseState,
): boolean {
  if (!safeExists(exists, installPath))
    return false;
  if (checkGrokBuildProduct(installPath, platform, exists, reader))
    return false;
  return inspectFuse(electronFuseBinaryPath(installPath, platform)) === 'enabled';
}

export function isGrokBuildCursorInstall(
  installPath: string,
  platform: NodeJS.Platform = process.platform,
  deps: Pick<LegacyCursorPresenceDeps, 'exists' | 'readFile'> = {},
): boolean {
  const { exists, reader } = resolveContext(deps);
  return checkGrokBuildProduct(installPath, platform, exists, reader);
}

export function isLegacyCursorInstall(
  installPath: string,
  platform: NodeJS.Platform = process.platform,
  deps: Pick<LegacyCursorPresenceDeps, 'exists' | 'readFile' | 'inspectFuse'> = {},
): boolean {
  const { exists, reader, inspectFuse } = resolveContext(deps);
  return checkLegacyCursorInstall(installPath, platform, exists, reader, inspectFuse);
}

export function resolveLegacyCursorAppBundleDarwin(deps: LegacyCursorPresenceDeps = {}): string | undefined {
  const { exists, reader, home, inspectFuse, isRealHost } = resolveContext(deps);
  const findBundles = deps.findBundles ?? (
    deps.findBundle
      ? () => {
          const b = deps.findBundle!();
          return b ? [b] : [];
        }
      : (isRealHost ? () => findDarwinRunningAppBundles('Cursor') : () => [])
  );
  const candidates = [
    ...findBundles(),
    '/Applications/Cursor.app',
    posix.join(home, 'Applications', 'Cursor.app'),
  ];
  const seen = new Set<string>();
  for (const bundle of candidates) {
    if (!bundle || seen.has(bundle))
      continue;
    seen.add(bundle);
    if (checkLegacyCursorInstall(bundle, 'darwin', exists, reader, inspectFuse))
      return bundle;
  }
  return undefined;
}

export function resolveLegacyCursorExeWin(deps: LegacyCursorPresenceDeps = {}): string | undefined {
  const { exists, reader, home, platform, env, inspectFuse, isRealHost } = resolveContext(deps);
  const candidates = cursorExeCandidates(env, home);
  const seen = new Set<string>();
  for (const exe of candidates) {
    seen.add(exe.toLowerCase());
    if (checkLegacyCursorInstall(exe, 'win32', exists, reader, inspectFuse))
      return exe;
  }
  if (deps.findExe) {
    const extra = deps.findExe();
    if (extra && checkLegacyCursorInstall(extra, 'win32', exists, reader, inspectFuse))
      return extra;
    return undefined;
  }
  if (isRealHost && platform === 'win32') {
    return findIdeExe([], CURSOR_APP_PATHS_EXES, {
      exists: p => !seen.has(p.toLowerCase())
        && checkLegacyCursorInstall(p, 'win32', exists, reader, inspectFuse),
      queryRegistry: defaultQueryRegistry,
      queryUninstall: defaultQueryUninstallRegistry,
      env,
    });
  }
  return undefined;
}

export function hasGrokBuildCursorExeWin(deps: LegacyCursorPresenceDeps = {}): boolean {
  const { exists, reader, home, platform, env, isRealHost } = resolveContext(deps);
  const candidates = cursorExeCandidates(env, home);
  const seen = new Set<string>();
  for (const exe of candidates) {
    seen.add(exe.toLowerCase());
    if (safeExists(exists, exe) && checkGrokBuildProduct(exe, 'win32', exists, reader))
      return true;
  }
  if (deps.findExe) {
    const extra = deps.findExe();
    return Boolean(extra && safeExists(exists, extra) && checkGrokBuildProduct(extra, 'win32', exists, reader));
  }
  if (isRealHost && platform === 'win32') {
    return findIdeExe([], CURSOR_APP_PATHS_EXES, {
      exists: p => !seen.has(p.toLowerCase())
        && safeExists(exists, p)
        && checkGrokBuildProduct(p, 'win32', exists, reader),
      queryRegistry: defaultQueryRegistry,
      queryUninstall: defaultQueryUninstallRegistry,
      env,
    }) !== undefined;
  }
  return false;
}

export function isLegacyCursorPresent(deps: LegacyCursorPresenceDeps = {}): boolean {
  const { platform, env } = resolveContext(deps);
  if (!canControlIde(platform, env))
    return false;
  if (platform === 'darwin')
    return resolveLegacyCursorAppBundleDarwin(deps) !== undefined;
  if (platform === 'win32')
    return resolveLegacyCursorExeWin(deps) !== undefined;
  return false;
}
