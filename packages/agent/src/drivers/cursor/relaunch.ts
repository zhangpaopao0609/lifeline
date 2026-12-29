import type { ElectronFuseInspectDeps } from '../../cdp/electron-fuses.js';
import type { DarwinProcDeps, OpenDeps, QuitDeps, RelaunchResult, WinProcDeps } from '../../cdp/relaunch-engine.js';
import type { ExeLookupDeps } from '../../win-paths.js';
/**
 * Cursor CDP relauncher wiring (platform process ops and the shared engine live in `cdp/relaunch-engine.ts`).
 */
import { execFile as execFileCb } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { posix } from 'node:path';
import { promisify } from 'node:util';
import { electronFuseBinaryPath, isElectronInspectArgDisabled } from '../../cdp/electron-fuses.js';
import {
  createIdeCdpRelauncher,
  defaultQueryRegistry,
  defaultQueryUninstallRegistry,
  findDarwinRunningAppBundles,
  isIdeUpdaterRunningDarwin,
  isProcessRunningWin,
  memoizeExeWithTtl,

  openIdeWithCdpWin,
  QUIT_POLL_MS,
  QUIT_WAIT_MS,

  quitProcessWin,
  resetDarwinProcessCache,

} from '../../cdp/relaunch-engine.js';
import {
  CURSOR_APP_PATHS_EXES,
  CURSOR_IMAGE_NAME,
  cursorExeCandidates,

  findIdeExe,
} from '../../win-paths.js';
import {
  hasGrokBuildCursorExeWin,
  isGrokBuildCursorInstall,
  resolveLegacyCursorAppBundleDarwin,
} from './presence.js';

const execFile = promisify(execFileCb);

export const DEFAULT_CURSOR_APP_BUNDLE_DARWIN = '/Applications/Cursor.app';

export type ExecFileRunner = (
  file: string,
  args: readonly string[],
  options?: { timeout?: number },
) => Promise<unknown>;

const defaultExecFile: ExecFileRunner = (file, args, options) => execFile(file, [...args], options);

function escapeAppleScriptString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

export interface CursorCdpRelaunchDeps {
  platform: NodeJS.Platform;
  now: () => number;
  isCursorRunning: () => boolean;
  canRelaunch?: () => boolean;
  /** macOS only: ShipIt resident with a staged update → the relauncher must stand down (see `relaunch-engine.ts`). */
  isCursorUpdaterRunning?: () => boolean;
  /** True when the installed Cursor build disabled Electron's `EnableNodeCliInspectArguments` fuse (3.32.4+ stable). */
  isCursorCdpDisabled?: () => boolean;
  quitCursor: () => Promise<boolean>;
  openCursorWithCdp: (port: number) => Promise<void>;
  log: (msg: string) => void;
}

export function createCursorCdpRelauncher(opts: {
  cooldownMs?: number;
  graceMs?: number;
  burstWindowMs?: number;
  burstMax?: number;
  deps: CursorCdpRelaunchDeps;
}): {
  maybeRelaunch: (port: number) => Promise<RelaunchResult>;
  noteConnected: () => void;
} {
  return createIdeCdpRelauncher({
    productName: 'Cursor',
    cooldownMs: opts.cooldownMs,
    graceMs: opts.graceMs,
    burstWindowMs: opts.burstWindowMs,
    burstMax: opts.burstMax,
    deps: {
      platform: opts.deps.platform,
      now: opts.deps.now,
      isRunning: opts.deps.isCursorRunning,
      canRelaunch: opts.deps.canRelaunch,
      isUpdaterRunning: opts.deps.isCursorUpdaterRunning,
      isCdpDisabled: opts.deps.isCursorCdpDisabled,
      quit: opts.deps.quitCursor,
      openWithCdp: opts.deps.openCursorWithCdp,
      log: opts.deps.log,
    },
  });
}

function findLegacyRunningBundlesDarwin(
  deps: Pick<CursorAppBundleDarwinDeps, 'run' | 'now' | 'exists' | 'readFile'> = {},
): string[] {
  return findDarwinRunningAppBundles('Cursor', deps)
    .filter(bundle => !isGrokBuildCursorInstall(bundle, 'darwin', deps));
}

export type CursorRunningDarwinDeps = Pick<CursorAppBundleDarwinDeps, 'run' | 'now' | 'exists' | 'readFile'>;

/**
 * macOS: match only processes whose bundle path is `/Cursor.app/Contents/MacOS/`
 * and whose `product.json` does not identify an in-place upgraded Grok Build install.
 * Never use bare `pgrep -x Cursor` — `Grok Build.app` ships the same
 * `CFBundleExecutable` (`Cursor`), `CFBundleName`, and `CFBundleIdentifier`,
 * so `pgrep -x Cursor` would misidentify a running Grok Build as Cursor.
 */
export function isCursorRunningDarwin(deps: CursorRunningDarwinDeps = {}): boolean {
  return findLegacyRunningBundlesDarwin(deps).length > 0;
}

export interface CursorQuitDarwinDeps extends Pick<CursorAppBundleDarwinDeps, 'run' | 'now' | 'exists' | 'readFile'> {
  findBundle?: () => string | undefined;
  isRunning?: () => boolean;
  runExecFile?: ExecFileRunner;
  pollMs?: number;
  waitMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export async function quitCursorDarwin(deps: CursorQuitDarwinDeps = {}): Promise<boolean> {
  const findBundle = deps.findBundle ?? (() => findLegacyRunningBundlesDarwin(deps)[0]);
  const bundle = findBundle();
  if (!bundle || isGrokBuildCursorInstall(bundle, 'darwin', deps))
    return true;

  const runExecFile = deps.runExecFile ?? defaultExecFile;
  // Invalidate the 5s `ps` snapshot cache on each poll so exit is observed at
  // `QUIT_POLL_MS` latency instead of waiting out `DARWIN_PS_CACHE_MS`.
  const isRunning = deps.isRunning ?? (() => {
    resetDarwinProcessCache();
    return isCursorRunningDarwin(deps);
  });
  const now = deps.now ?? Date.now;
  const waitMs = deps.waitMs ?? QUIT_WAIT_MS;
  const pollMs = Math.max(1, deps.pollMs ?? QUIT_POLL_MS);
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)));

  const escaped = escapeAppleScriptString(bundle);
  // AppleScript requires `as text` to coerce a `POSIX file` specifier into an
  // application target string; without it `osascript` fails with error -1728.
  const script = `tell application (POSIX file "${escaped}" as text) to quit`;
  try {
    await runExecFile('osascript', ['-e', script], { timeout: 10_000 });
  }
  catch {
    /* quit can fail if the app already exited */
  }
  const deadline = now() + waitMs;
  while (now() < deadline) {
    if (!isRunning())
      return true;
    await sleep(pollMs);
  }
  return !isRunning();
}

export interface CursorOpenDarwinDeps {
  resolveBundle?: () => string | undefined;
  runExecFile?: ExecFileRunner;
  log?: (msg: string) => void;
}

export async function openCursorWithCdpDarwin(
  port: number,
  deps: CursorOpenDarwinDeps = {},
): Promise<void> {
  const runExecFile = deps.runExecFile ?? defaultExecFile;
  const target = deps.resolveBundle
    ? (deps.resolveBundle() ?? DEFAULT_CURSOR_APP_BUNDLE_DARWIN)
    : resolveLegacyCursorAppBundleDarwin();
  if (!target) {
    const log = deps.log ?? (m => console.log(`[cdp-bridge] ${m}`));
    log('No legacy Cursor.app bundle found; skipping relaunch');
    return;
  }
  await runExecFile('open', ['-a', target, '--args', `--remote-debugging-port=${port}`], {
    timeout: 10_000,
  });
}

export interface ReopenLegacyCursorDarwinDeps {
  lastQuitBundle?: string;
  resolveLegacyBundle?: () => string | undefined;
  open?: (port: number, deps: CursorOpenDarwinDeps) => Promise<void>;
  runExecFile?: ExecFileRunner;
  log?: (msg: string) => void;
}

/**
 * Reopen a legacy Cursor `.app` bundle on macOS after quitting it.
 * Never falls back to `DEFAULT_CURSOR_APP_BUNDLE_DARWIN` (`/Applications/Cursor.app`),
 * because if legacy Cursor exited/upgraded between `isRunning` and `quit`, that path
 * may now belong to Grok Build or Cursor 3.32.4+.
 */
export async function reopenLegacyCursorDarwin(
  port: number,
  deps: ReopenLegacyCursorDarwinDeps = {},
): Promise<boolean> {
  const resolveLegacyBundle = deps.resolveLegacyBundle ?? resolveLegacyCursorAppBundleDarwin;
  const target = deps.lastQuitBundle ?? resolveLegacyBundle();
  if (!target) {
    const log = deps.log ?? (m => console.log(`[cdp-bridge] ${m}`));
    log('No legacy Cursor.app bundle found; skipping relaunch to avoid launching Grok Build or Cursor 3.32.4+');
    return false;
  }
  const open = deps.open ?? openCursorWithCdpDarwin;
  await open(port, {
    resolveBundle: () => target,
    ...(deps.runExecFile ? { runExecFile: deps.runExecFile } : {}),
    ...(deps.log ? { log: deps.log } : {}),
  });
  return true;
}

export function isCursorRunningWin(deps: WinProcDeps = {}): boolean {
  return isProcessRunningWin(CURSOR_IMAGE_NAME, deps);
}

export interface CursorQuitWinDeps extends QuitDeps {
  hasGrokBuild?: () => boolean;
  log?: (msg: string) => void;
}

export async function quitCursorWin(deps: CursorQuitWinDeps = {}): Promise<boolean> {
  const hasGrokBuild = deps.hasGrokBuild ?? hasGrokBuildCursorExeWin;
  if (hasGrokBuild()) {
    const log = deps.log ?? (m => console.log(`[cdp-bridge] ${m}`));
    log('Grok Build Cursor.exe detected alongside Cursor; NOT running taskkill /IM Cursor.exe');
    return false;
  }
  return quitProcessWin(CURSOR_IMAGE_NAME, deps);
}

export async function openCursorWithCdpWin(port: number, deps: OpenDeps = {}): Promise<void> {
  await openIdeWithCdpWin(CURSOR_IMAGE_NAME, deps.findExe ?? defaultFindCursorExe, port, deps);
}

export interface CursorExeLookupDeps extends ExeLookupDeps {
  readFile?: (path: string) => string;
}

export function defaultFindCursorExe(deps: CursorExeLookupDeps = {}): string | undefined {
  const baseExists = deps.exists ?? existsSync;
  // Omit `exists` when not explicitly injected so `presence.ts` stays in real-host mode
  // and reads `product.json` via `readFileSync`.
  const productCheckDeps = {
    ...(deps.exists ? { exists: deps.exists } : {}),
    ...(deps.readFile ? { readFile: deps.readFile } : {}),
  };
  const isNonGrokBuild = (exe: string): boolean =>
    baseExists(exe) && !isGrokBuildCursorInstall(exe, 'win32', productCheckDeps);
  return findIdeExe(cursorExeCandidates(deps.env), CURSOR_APP_PATHS_EXES, {
    queryRegistry: defaultQueryRegistry,
    queryUninstall: defaultQueryUninstallRegistry,
    ...deps,
    exists: isNonGrokBuild,
  });
}

export interface CursorAppBundleDarwinDeps extends DarwinProcDeps {
  exists?: (path: string) => boolean;
  readFile?: (path: string) => string;
  home?: string;
}

/**
 * Locate a non-Grok-Build Cursor `.app` bundle on macOS: prefer a currently
 * running non-Grok-Build process's actual path (covers custom install dirs / Setapp),
 * falling back to standard `/Applications/Cursor.app` and `~/Applications/Cursor.app`.
 * Deliberately does NOT filter by Electron fuse state so an in-place upgrade to
 * 3.32.4–3.34.x still resolves here and lets `isCursorCdpDisabled` suppress restarts.
 */
export function resolveCursorAppBundleDarwin(deps: CursorAppBundleDarwinDeps = {}): string | undefined {
  const running = findLegacyRunningBundlesDarwin(deps)[0];
  if (running)
    return running;
  const exists = deps.exists ?? existsSync;
  const home = deps.home ?? homedir();
  for (const candidate of ['/Applications/Cursor.app', posix.join(home, 'Applications', 'Cursor.app')]) {
    if (exists(candidate) && !isGrokBuildCursorInstall(candidate, 'darwin', deps))
      return candidate;
  }
  return undefined;
}

export interface CursorCdpDisabledDeps extends ElectronFuseInspectDeps, CursorAppBundleDarwinDeps {
  platform?: NodeJS.Platform;
  findExe?: () => string | undefined;
}

/**
 * Whether the installed Cursor build disables remote debugging (Cursor 3.32.4+
 * stable flips Electron's `EnableNodeCliInspectArguments` fuse to `0` and exits
 * with code 1 when `--remote-debugging-port` is passed).
 *
 * Fail-open: returns `false` if the binary cannot be located or inspected.
 */
export function isCursorCdpDisabled(deps: CursorCdpDisabledDeps = {}): boolean {
  const platform = deps.platform ?? process.platform;
  let targetBinary: string | undefined;
  if (platform === 'darwin') {
    const bundle = resolveCursorAppBundleDarwin(deps);
    targetBinary = bundle ? electronFuseBinaryPath(bundle, 'darwin') : undefined;
  }
  else if (platform === 'win32') {
    const exe = deps.findExe ? deps.findExe() : defaultFindCursorExe(deps);
    targetBinary = exe ? electronFuseBinaryPath(exe, 'win32') : undefined;
  }
  return isElectronInspectArgDisabled(targetBinary, deps);
}

export function defaultCursorCdpRelaunchDeps(opts: { exeTtlMs?: number } = {}): CursorCdpRelaunchDeps {
  const win = process.platform === 'win32';
  const ttlMs = opts.exeTtlMs ?? 60_000;
  const resolveExe = memoizeExeWithTtl(defaultFindCursorExe, ttlMs);
  const hasGrokBuildWinFlag = memoizeExeWithTtl(
    () => (hasGrokBuildCursorExeWin() ? '1' : undefined),
    ttlMs,
  );
  const hasGrokBuildWin = () => hasGrokBuildWinFlag() !== undefined;
  const log = (msg: string) => console.log(`[cdp-bridge] ${msg}`);
  // Remember the exact macOS `.app` bundle we just quit so custom install dirs
  // outside `/Applications` and `~/Applications` reopen from the same path.
  let lastQuitBundleDarwin: string | undefined;
  return {
    platform: process.platform,
    now: () => Date.now(),
    isCursorRunning: win ? isCursorRunningWin : isCursorRunningDarwin,
    // macOS only: on win32 Cursor updates via Squirrel's Update.exe with an image
    // name too generic to attribute ("Update.exe"), so no check there — the
    // macOS race (ShipIt swapping the .app while `open -a` resurrects it) is
    // the measured failure; Windows relaunches go through the resolved exe.
    isCursorUpdaterRunning: win ? undefined : () => isIdeUpdaterRunningDarwin('Cursor'),
    // Both platforms: inspect Electron's `EnableNodeCliInspectArguments` fuse
    // before quitting Cursor (stat-cached per binary, zero restarts on 3.32.4+).
    isCursorCdpDisabled: win
      ? () => isCursorCdpDisabled({ platform: 'win32', findExe: resolveExe })
      : () => isCursorCdpDisabled({ platform: 'darwin' }),
    // Pre-check on win32 only: macOS resolves the running bundle (or `/Applications/Cursor.app`).
    canRelaunch: win ? () => resolveExe() !== undefined : undefined,
    quitCursor: win
      ? () => quitCursorWin({ hasGrokBuild: hasGrokBuildWin, log })
      : () => {
          const bundle = findLegacyRunningBundlesDarwin()[0];
          lastQuitBundleDarwin = bundle;
          return quitCursorDarwin({ findBundle: () => bundle });
        },
    openCursorWithCdp: win
      ? p => openCursorWithCdpWin(p, { findExe: resolveExe, log })
      : async (p) => {
        const bundle = lastQuitBundleDarwin;
        lastQuitBundleDarwin = undefined;
        await reopenLegacyCursorDarwin(p, { lastQuitBundle: bundle, log });
      },
    log,
  };
}
