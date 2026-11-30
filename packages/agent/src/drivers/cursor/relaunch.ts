import type { ElectronFuseInspectDeps } from '../../cdp/electron-fuses.js';
import type { DarwinProcDeps, OpenDeps, QuitDeps, RelaunchResult, WinProcDeps } from '../../cdp/relaunch-engine.js';
import type { ExeLookupDeps } from '../../win-paths.js';
/**
 * Cursor CDP relauncher wiring (platform process ops and the shared engine live in `cdp/relaunch-engine.ts`).
 */
import { execFile as execFileCb, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { posix } from 'node:path';
import { promisify } from 'node:util';
import { electronFuseBinaryPath, isElectronInspectArgDisabled } from '../../cdp/electron-fuses.js';
import {
  createIdeCdpRelauncher,
  defaultQueryRegistry,
  defaultQueryUninstallRegistry,
  findDarwinRunningAppBundle,
  isIdeUpdaterRunningDarwin,
  isProcessRunningWin,
  memoizeExeWithTtl,

  openIdeWithCdpWin,
  QUIT_POLL_MS,
  QUIT_WAIT_MS,

  quitProcessWin,

} from '../../cdp/relaunch-engine.js';
import {
  CURSOR_APP_PATHS_EXES,
  CURSOR_IMAGE_NAME,
  cursorExeCandidates,

  findIdeExe,
} from '../../win-paths.js';

const execFile = promisify(execFileCb);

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

export function isCursorRunningDarwin(): boolean {
  try {
    const result = spawnSync('pgrep', ['-x', 'Cursor'], { encoding: 'utf-8' });
    return result.status === 0 && Boolean(result.stdout?.trim());
  }
  catch {
    return false;
  }
}

async function quitCursorDarwin(): Promise<boolean> {
  try {
    await execFile('osascript', ['-e', 'tell application "Cursor" to quit'], { timeout: 10_000 });
  }
  catch {
    /* quit can fail if the app already exited */
  }
  const deadline = Date.now() + QUIT_WAIT_MS;
  while (Date.now() < deadline) {
    if (!isCursorRunningDarwin())
      return true;
    await new Promise(r => setTimeout(r, QUIT_POLL_MS));
  }
  return !isCursorRunningDarwin();
}

async function openCursorWithCdpDarwin(port: number): Promise<void> {
  await execFile('open', ['-a', 'Cursor', '--args', `--remote-debugging-port=${port}`], {
    timeout: 10_000,
  });
}

export function isCursorRunningWin(deps: WinProcDeps = {}): boolean {
  return isProcessRunningWin(CURSOR_IMAGE_NAME, deps);
}

export function quitCursorWin(deps: QuitDeps = {}): Promise<boolean> {
  return quitProcessWin(CURSOR_IMAGE_NAME, deps);
}

export async function openCursorWithCdpWin(port: number, deps: OpenDeps = {}): Promise<void> {
  await openIdeWithCdpWin(CURSOR_IMAGE_NAME, deps.findExe ?? defaultFindCursorExe, port, deps);
}

export function defaultFindCursorExe(deps: ExeLookupDeps = {}): string | undefined {
  return findIdeExe(cursorExeCandidates(), CURSOR_APP_PATHS_EXES, {
    queryRegistry: defaultQueryRegistry,
    queryUninstall: defaultQueryUninstallRegistry,
    ...deps,
  });
}

export interface CursorAppBundleDarwinDeps extends DarwinProcDeps {
  exists?: (path: string) => boolean;
  home?: string;
}

/**
 * Locate Cursor's `.app` bundle on macOS: prefer the currently running process's
 * actual path (covers custom install dirs / Setapp), falling back to standard
 * `/Applications/Cursor.app` and `~/Applications/Cursor.app`.
 */
export function resolveCursorAppBundleDarwin(deps: CursorAppBundleDarwinDeps = {}): string | undefined {
  const running = findDarwinRunningAppBundle('Cursor', deps);
  if (running)
    return running;
  const exists = deps.exists ?? existsSync;
  const home = deps.home ?? homedir();
  for (const candidate of ['/Applications/Cursor.app', posix.join(home, 'Applications', 'Cursor.app')]) {
    if (exists(candidate))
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
    const exe = (deps.findExe ?? defaultFindCursorExe)();
    targetBinary = exe ? electronFuseBinaryPath(exe, 'win32') : undefined;
  }
  return isElectronInspectArgDisabled(targetBinary, deps);
}

export function defaultCursorCdpRelaunchDeps(opts: { exeTtlMs?: number } = {}): CursorCdpRelaunchDeps {
  const win = process.platform === 'win32';
  const resolveExe = memoizeExeWithTtl(defaultFindCursorExe, opts.exeTtlMs ?? 60_000);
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
    // Pre-check on win32 only: macOS uses `open -a Cursor`, LaunchServices resolves the app, there is no "path not found" case.
    canRelaunch: win ? () => resolveExe() !== undefined : undefined,
    quitCursor: win ? quitCursorWin : quitCursorDarwin,
    openCursorWithCdp: win ? p => openCursorWithCdpWin(p, { findExe: resolveExe }) : openCursorWithCdpDarwin,
    log: msg => console.log(`[cdp-bridge] ${msg}`),
  };
}
