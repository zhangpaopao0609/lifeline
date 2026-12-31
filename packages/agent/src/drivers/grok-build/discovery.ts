import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { join, posix, win32 } from 'node:path';
import { loadBetterSqlite3 } from '../../load-sqlite.js';
import { cursorExeCandidates, localAppDataDir, programFilesDir, programFilesDirX86 } from '../../win-paths.js';

/** Local IPC endpoint exposed by the Grok Build `grok-agents` daemon. */
export interface GrokBuildEndpoint {
  kind: 'unix' | 'pipe';
  path: string;
}

/** A live Grok Build daemon discovered from `~/.grok/agent-host-daemon/daemon.json`. */
export interface GrokBuildDaemon {
  pid: number;
  cursorVersion: string;
  commit?: string;
  startTime?: string;
  endpoint: GrokBuildEndpoint;
  rootPath: string;
}

/**
 * IO seams so daemon discovery can be unit-tested without touching `~/.grok`.
 * Every override is optional; production uses the `node:fs` / `node:os` / `process` defaults.
 */
export interface DiscoverGrokBuildDeps {
  home?: string;
  platform?: NodeJS.Platform;
  username?: string;
  exists?: (path: string) => boolean;
  readFile?: (path: string) => string;
  isPidAlive?: (pid: number) => boolean;
  /** Low-level signal probe used by the default `isPidAlive` check. */
  kill?: (pid: number, signal?: number) => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

/**
 * `kill(pid, 0)` probes process existence without sending a signal.
 * `EPERM` means the process exists under another user (still alive); `ESRCH`
 * and any other failure mean dead rather than crashing discovery.
 */
function defaultIsPidAlive(
  pid: number,
  kill: (pid: number, signal?: number) => void = (p, signal) => process.kill(p, signal),
): boolean {
  if (!isPositiveInteger(pid))
    return false;
  try {
    kill(pid, 0);
    return true;
  }
  catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

function defaultUsername(): string {
  try {
    return userInfo().username;
  }
  catch {
    return process.env.USERNAME || process.env.USER || '';
  }
}

/**
 * Candidate Windows executable locations for Grok Build desktop.
 * Never includes `Cursor.exe` — legacy CDP Cursor and Grok Build are separate slots.
 */
function grokBuildWinExeCandidates(env: NodeJS.ProcessEnv, home: string): string[] {
  const localAppData = localAppDataDir(env, home);
  return [
    win32.join(localAppData, 'Programs', 'Grok Build', 'Grok Build.exe'),
    win32.join(localAppData, 'Grok Build', 'Grok Build.exe'),
    win32.join(programFilesDir(env), 'Grok Build', 'Grok Build.exe'),
    win32.join(programFilesDirX86(env), 'Grok Build', 'Grok Build.exe'),
  ];
}

/**
 * Root directory of the Grok Build local `grok-agents` daemon (`~/.grok/agent-host-daemon`).
 * Uses platform-specific separators so cross-platform unit tests stay deterministic.
 */
export function grokBuildDaemonRoot(
  home: string = homedir(),
  platform: NodeJS.Platform = process.platform,
): string {
  const pathImpl = platform === 'win32' ? win32 : posix;
  return pathImpl.join(home, '.grok', 'agent-host-daemon');
}

/**
 * Derive the local IPC endpoint for a daemon root:
 * - macOS / Linux: `<root>/daemon.sock`
 * - Windows: `\\.\pipe\grok-build-desktop-<sanitizedUser>-<sha256(root.toLowerCase()).slice(0,12)>`
 */
export function grokBuildEndpointForRoot(
  rootPath: string,
  platform: NodeJS.Platform = process.platform,
  username?: string,
): GrokBuildEndpoint {
  if (platform === 'win32') {
    const rawUser = username !== undefined ? username : defaultUsername();
    const sanitizedUser = rawUser.replace(/[^\w.-]/g, '_') || 'user';
    const hash = createHash('sha256').update(rootPath.toLowerCase()).digest('hex').slice(0, 12);
    return {
      kind: 'pipe',
      path: `\\\\.\\pipe\\grok-build-desktop-${sanitizedUser}-${hash}`,
    };
  }
  return {
    kind: 'unix',
    path: posix.join(rootPath, 'daemon.sock'),
  };
}

/**
 * Read `~/.grok/agent-host-daemon/daemon.json` once and return the live daemon
 * metadata + IPC endpoint, or `null` when absent, corrupt, or stopped.
 *
 * Read-only: never reads secret files (`byok.json`, `hosted-account.json`, etc.),
 * never logs, and never spawns, restarts, or kills the daemon.
 */
export function discoverGrokBuildDaemon(deps: DiscoverGrokBuildDeps = {}): GrokBuildDaemon | null {
  const platform = deps.platform ?? process.platform;
  const home = deps.home ?? homedir();
  const exists = deps.exists ?? existsSync;
  const readFile = deps.readFile ?? (p => readFileSync(p, 'utf8'));
  const isPidAlive = deps.isPidAlive ?? (pid => defaultIsPidAlive(pid, deps.kill));

  const rootPath = grokBuildDaemonRoot(home, platform);
  const pathImpl = platform === 'win32' ? win32 : posix;
  const daemonFile = pathImpl.join(rootPath, 'daemon.json');

  let raw: string;
  try {
    raw = readFile(daemonFile);
  }
  catch {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  }
  catch {
    return null;
  }

  if (!isRecord(parsed))
    return null;

  const { pid, cursorVersion, commit, startTime } = parsed;
  if (!isPositiveInteger(pid) || !isPidAlive(pid))
    return null;

  const endpoint = grokBuildEndpointForRoot(rootPath, platform, deps.username);
  if (endpoint.kind === 'unix' && !exists(endpoint.path))
    return null;

  const daemon: GrokBuildDaemon = {
    pid,
    cursorVersion: typeof cursorVersion === 'string' ? cursorVersion : '',
    endpoint,
    rootPath,
  };
  if (typeof commit === 'string')
    daemon.commit = commit;
  if (typeof startTime === 'string')
    daemon.startTime = startTime;

  return daemon;
}

export function isGrokBuildProductJson(raw: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  }
  catch {
    return false;
  }
  if (!isRecord(parsed))
    return false;
  return parsed.nameDisplay === 'Grok Build'
    || parsed.darwinAppBundleName === 'Grok Build'
    || parsed.cliCommandName === 'grok-build';
}

function hasInPlaceGrokBuildProduct(
  candidates: readonly string[],
  exists: (path: string) => boolean,
  readFile: ((path: string) => string) | null,
): boolean {
  if (readFile === null)
    return false;
  for (const productPath of candidates) {
    if (!exists(productPath))
      continue;
    try {
      if (isGrokBuildProductJson(readFile(productPath)))
        return true;
    }
    catch {
      /* unreadable product.json: try remaining candidates */
    }
  }
  return false;
}

const GROK_BUILD_PLATFORMS: readonly NodeJS.Platform[] = ['darwin', 'win32', 'linux'];

function hasInitializedGrokBuildDaemonDir(
  home: string,
  platform: 'darwin' | 'win32' | 'linux',
  exists: (path: string) => boolean,
): boolean {
  const root = grokBuildDaemonRoot(home, platform);
  const pathImpl = platform === 'win32' ? win32 : posix;
  return exists(pathImpl.join(root, 'daemon.json'))
    || exists(pathImpl.join(root, 'data.sqlite'))
    || (platform !== 'win32' && exists(pathImpl.join(root, 'daemon.sock')));
}

/**
 * Platform-gated existence check for Grok Build (`darwin`, `win32`, `linux`).
 *
 * Recognizes standalone `Grok Build` installs, in-place upgraded `Cursor`
 * installs whose `product.json` identifies Grok Build, already-initialized
 * `~/.grok/agent-host-daemon` directories (including headless Linux Remote-SSH
 * daemons without `LIFELINE_LINUX_CDP=1`), and live discovered daemons.
 * When custom `exists`/`home`/`platform`/`env` are injected without explicit
 * `discover`/`readFile`, skips real-disk probing so unit tests stay isolated
 * from whatever is installed on the host.
 */
export function grokBuildInstalled(
  exists: (path: string) => boolean = existsSync,
  home: string = homedir(),
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  discover?: () => GrokBuildDaemon | null,
  readFile?: (path: string) => string,
): boolean {
  if (!GROK_BUILD_PLATFORMS.includes(platform))
    return false;

  const isRealHost = exists === existsSync
    && home === homedir()
    && platform === process.platform
    && env === process.env;
  const reader: ((path: string) => string) | null = readFile ?? (
    isRealHost ? p => readFileSync(p, 'utf8') : null
  );

  if (platform === 'darwin') {
    if (
      exists('/Applications/Grok Build.app')
      || exists(join(home, 'Applications', 'Grok Build.app'))
      || hasInPlaceGrokBuildProduct([
        '/Applications/Cursor.app/Contents/Resources/app/product.json',
        join(home, 'Applications', 'Cursor.app', 'Contents', 'Resources', 'app', 'product.json'),
      ], exists, reader)
      || hasInitializedGrokBuildDaemonDir(home, 'darwin', exists)
    ) {
      return true;
    }
  }

  if (platform === 'win32') {
    const winProductCandidates = cursorExeCandidates(env, home)
      .map(exe => win32.join(win32.dirname(exe), 'resources', 'app', 'product.json'));
    if (
      grokBuildWinExeCandidates(env, home).some(exists)
      || hasInPlaceGrokBuildProduct(winProductCandidates, exists, reader)
      || hasInitializedGrokBuildDaemonDir(home, 'win32', exists)
    ) {
      return true;
    }
  }

  if (platform === 'linux') {
    if (hasInitializedGrokBuildDaemonDir(home, 'linux', exists))
      return true;
  }

  const probe = discover ?? (isRealHost ? discoverGrokBuildDaemon : () => null);
  return probe() !== null;
}

const MAX_SESSIONS_TO_SCAN_FOR_OWNER = 40;
const SESSION_OWNER_KEY = 'agentHost:owningClientInstanceId';

export interface GrokBuildSessionOwnerMeta {
  owningClientInstanceId?: string;
  workspacePaths?: string[];
}

export interface ResolveGrokBuildClientInstanceIdDeps {
  rootPath?: string;
  home?: string;
  platform?: NodeJS.Platform;
  workspacePaths?: readonly string[];
  exists?: (path: string) => boolean;
  readdir?: (path: string) => string[];
  readFile?: (path: string) => string;
  statMtimeMs?: (path: string) => number | null;
  readSessionOwnerMeta?: (dbPath: string, metaPath: string) => GrokBuildSessionOwnerMeta | null;
}

function normalizeMatchWorkspacePath(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string')
    return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0)
    return undefined;
  if (/^[A-Z]:[\\/]+$/i.test(trimmed))
    return `${trimmed.slice(0, 2)}${trimmed[2]}`;
  const stripped = trimmed.replace(/[\\/]+$/, '');
  return stripped.length > 0 ? stripped : trimmed;
}

function defaultStatMtimeMs(filePath: string): number | null {
  try {
    return statSync(filePath).mtimeMs;
  }
  catch {
    return null;
  }
}

function parseJsonStringOrRaw(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (trimmed.length === 0)
    return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed === 'string') {
      const cleaned = parsed.trim();
      return cleaned.length > 0 ? cleaned : undefined;
    }
  }
  catch {
    // Fall back to plain string value when not JSON-quoted.
  }
  return trimmed;
}

interface ReadonlySqliteDb {
  close: () => void;
  pragma: (sql: string) => unknown;
  prepare: (sql: string) => { get: (key: string) => { value?: unknown } | undefined };
}

function readMetaJsonWorkspacePaths(
  metaPath: string,
  readFile: (path: string) => string,
): string[] | undefined {
  try {
    const parsed: unknown = JSON.parse(readFile(metaPath));
    if (isRecord(parsed) && Array.isArray(parsed.workspacePaths)) {
      const paths = parsed.workspacePaths.filter(
        (item): item is string => typeof item === 'string' && item.trim().length > 0,
      );
      return paths.length > 0 ? paths : undefined;
    }
  }
  catch {
    // Missing or unreadable meta.json.
  }
  return undefined;
}

function readSqliteSessionOwner(dbPath: string): string | undefined {
  if (!existsSync(dbPath))
    return undefined;
  let db: ReadonlySqliteDb | null = null;
  try {
    const Database = loadBetterSqlite3();
    const opened = new Database(dbPath, { readonly: true, fileMustExist: true }) as unknown as ReadonlySqliteDb;
    db = opened;
    opened.pragma('busy_timeout = 1000');
    const row = opened
      .prepare('SELECT value FROM ItemTable WHERE key = ?')
      .get(SESSION_OWNER_KEY);
    return typeof row?.value === 'string' ? parseJsonStringOrRaw(row.value) : undefined;
  }
  catch {
    return undefined;
  }
  finally {
    try {
      db?.close();
    }
    catch {
      /* ignore close errors */
    }
  }
}

/**
 * Best-effort read-only lookup of a real logged-in Grok Build Desktop
 * `clientInstanceId` from `<rootPath>/sessions/<id>/` (`meta.json` for
 * `workspacePaths`, `session.sqlite` `ItemTable['agentHost:owningClientInstanceId']`
 * for the owner UUID), preferring the newest session matching `workspacePaths[0]`,
 * falling back to any recent desktop-owned session, then `<rootPath>/windows/<uuid>`.
 *
 * Never reads secret files (`byok.json`, `hosted-account.json`, etc.) and never
 * synthesizes a fake `clientInstanceId` (which daemon rejects with `signed out`).
 */
export function resolveGrokBuildClientInstanceId(
  deps: ResolveGrokBuildClientInstanceIdDeps = {},
): string | undefined {
  const platform = deps.platform ?? process.platform;
  const pathImpl = platform === 'win32' ? win32 : posix;
  const rootPath = deps.rootPath ?? grokBuildDaemonRoot(deps.home ?? homedir(), platform);
  const exists = deps.exists ?? existsSync;
  const readdir = deps.readdir ?? (dir => readdirSync(dir));
  const readFile = deps.readFile ?? (p => readFileSync(p, 'utf8'));
  const statMtimeMs = deps.statMtimeMs ?? defaultStatMtimeMs;

  const targetWorkspace = normalizeMatchWorkspacePath(deps.workspacePaths?.[0]);
  const sessionsDir = pathImpl.join(rootPath, 'sessions');

  if (exists(sessionsDir)) {
    try {
      const candidates: Array<{ dbPath: string; metaPath: string; mtimeMs: number }> = [];
      for (const entry of readdir(sessionsDir)) {
        const sessionDir = pathImpl.join(sessionsDir, entry);
        const dbPath = pathImpl.join(sessionDir, 'session.sqlite');
        const metaPath = pathImpl.join(sessionDir, 'meta.json');
        const metaMtime = statMtimeMs(metaPath);
        const walMtime = statMtimeMs(`${dbPath}-wal`);
        const dbMtime = statMtimeMs(dbPath);
        const mtimes = [metaMtime, walMtime, dbMtime].filter((v): v is number => v !== null);
        if (mtimes.length > 0 && dbMtime !== null)
          candidates.push({ dbPath, metaPath, mtimeMs: Math.max(...mtimes) });
      }
      candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);

      const recent = candidates.slice(0, MAX_SESSIONS_TO_SCAN_FOR_OWNER);
      let fallbackOwner: string | undefined;

      if (deps.readSessionOwnerMeta) {
        for (const candidate of recent) {
          const meta = deps.readSessionOwnerMeta(candidate.dbPath, candidate.metaPath);
          const owner = meta?.owningClientInstanceId?.trim();
          if (!owner)
            continue;
          if (fallbackOwner === undefined)
            fallbackOwner = owner;
          if (targetWorkspace === undefined)
            return owner;
          const sessionWorkspace = normalizeMatchWorkspacePath(meta?.workspacePaths?.[0]);
          if (sessionWorkspace === targetWorkspace)
            return owner;
        }
      }
      else {
        // Two-pass read: check lightweight meta.json first when a workspace filter
        // is provided so we only open SQLite for matching sessions unless fallback is needed.
        const nonMatching: Array<{ dbPath: string; metaPath: string; mtimeMs: number }> = [];
        for (const candidate of recent) {
          const wsPaths = readMetaJsonWorkspacePaths(candidate.metaPath, readFile);
          const sessionWorkspace = normalizeMatchWorkspacePath(wsPaths?.[0]);
          if (targetWorkspace === undefined || sessionWorkspace === targetWorkspace) {
            const owner = readSqliteSessionOwner(candidate.dbPath);
            if (owner)
              return owner;
          }
          else {
            nonMatching.push(candidate);
          }
        }
        for (const candidate of nonMatching) {
          const owner = readSqliteSessionOwner(candidate.dbPath);
          if (owner) {
            fallbackOwner = owner;
            break;
          }
        }
      }
      if (fallbackOwner !== undefined)
        return fallbackOwner;
    }
    catch {
      /* fall through to windows/ fallback */
    }
  }

  const windowsDir = pathImpl.join(rootPath, 'windows');
  if (exists(windowsDir)) {
    try {
      const windows = readdir(windowsDir)
        .map((name) => {
          const trimmed = name.trim();
          const mtimeMs = trimmed.length > 0 ? statMtimeMs(pathImpl.join(windowsDir, name)) : null;
          return mtimeMs !== null ? { name: trimmed, mtimeMs } : null;
        })
        .filter((item): item is { name: string; mtimeMs: number } => item !== null)
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
      if (windows.length > 0)
        return windows[0].name;
    }
    catch {
      /* ignore unreadable windows dir */
    }
  }

  return undefined;
}
