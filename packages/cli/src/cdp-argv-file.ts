import type { CdpPortValueForm } from './cdp-argv.js';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, win32 } from 'node:path';
import { vscodeCodeBuddyPluginInstalled } from '../../agent/src/codebuddy-vscode.js';
import {
  appDataDir,
  cursorArgvPath as winCursorArgvPath,
} from '../../agent/src/win-paths.js';
import {
  removeManagedRemoteDebuggingPort,
  setManagedRemoteDebuggingPort,
} from './cdp-argv.js';

/**
 * Locates the legacy Cursor `argv.json` for gated legacy setup (< 3.32.4) and
 * unconditional uninstall cleanup of `remote-debugging-port` entries.
 *
 * macOS uses `~/.cursor`, Linux uses the XDG userDataDir, **Windows uses Electron's userDataDir**
 * (`%APPDATA%\Cursor` — measured: argv.json and DevToolsActivePort both land there).
 *
 * `platform` / `env` are injectable: otherwise the win32 branch can only run on Windows, and macOS CI cannot cover it.
 * Existing call sites are all no-arg `cursorArgvPath()`; the defaults keep behavior unchanged.
 */
export function cursorArgvPath(
  home: string = homedir(),
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (platform === 'darwin')
    return join(home, '.cursor', 'argv.json');
  if (platform === 'win32')
    return winCursorArgvPath(env, home);
  return join(home, '.config', 'Cursor', 'argv.json');
}

export type EnsureCdpArgvResult = 'added' | 'already' | 'created';

export function ensureCursorCdpArgv(port = 0): EnsureCdpArgvResult {
  const path = cursorArgvPath();
  mkdirSync(dirname(path), { recursive: true });
  if (!existsSync(path)) {
    const { text } = setManagedRemoteDebuggingPort('{\n}\n', port);
    writeFileSync(path, text, 'utf-8');
    return 'created';
  }
  const raw = readFileSync(path, 'utf-8');
  const { text, changed } = setManagedRemoteDebuggingPort(raw, port);
  if (!changed)
    return 'already';
  writeFileSync(path, text, 'utf-8');
  return 'added';
}

/** Uninstall-only: strips a legacy Lifeline-managed `remote-debugging-port` from Cursor's `argv.json`. */
export function removeCursorCdpArgv(
  home: string = homedir(),
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const path = cursorArgvPath(home, platform, env);
  if (!existsSync(path))
    return false;
  const raw = readFileSync(path, 'utf-8');
  const { text, changed } = removeManagedRemoteDebuggingPort(raw);
  if (!changed)
    return false;
  writeFileSync(path, text, 'utf-8');
  return true;
}

export type EnsureCodeBuddyCdpArgvResult = EnsureCdpArgvResult | 'skipped';

/**
 * CodeBuddy's `argv.json` does **not** live in the Electron userDataDir — for
 * these builds it is `<home>/<dataFolderName>/argv.json`, read at startup by
 * `out/main.js` (`join(homedir(), product.dataFolderName, 'argv.json')`).
 *
 * Measured 2026-11-13 on three installed channels:
 *
 * | app | `dataFolderName` | `argv.json` |
 * |---|---|---|
 * | CodeBuddy CN Insiders 1.122.1 | `.codebuddycn-insiders` | `~/.codebuddycn-insiders/argv.json` |
 * | CodeBuddy CN 1.106.1 | `.codebuddycn` | `~/.codebuddycn/argv.json` |
 * | CodeBuddy (intl) | `.codebuddy` | `~/.codebuddy/argv.json` |
 *
 * The previous candidates pointed at `~/Library/Application Support/<product>/`
 * (the **Electron userDataDir**, which only holds `DevToolsActivePort`). Writing
 * there was a silent no-op: the app never read it, and `lifeline setup` still
 * reported the port as written. The userDataDir paths stay in the list **only for
 * uninstall**, so a machine that already has a stale managed key there gets it
 * stripped.
 *
 * The Windows branch keeps using `%APPDATA%\<product>`: Windows CodeBuddy was
 * measured with `--user-data-dir=%APPDATA%\CodeBuddy CN`, and its argv handling
 * reads the same `<home>\.<dataFolderName>` shape — `%USERPROFILE%\.codebuddycn`
 * is listed after the userDataDir so a build that follows the POSIX rule is
 * still reached. This machine cannot measure Windows, so both are kept.
 */
export const CODEBUDDY_DATA_FOLDERS = [
  { app: 'CodeBuddy CN', folder: '.codebuddycn' },
  { app: 'CodeBuddy', folder: '.codebuddy' },
  { app: 'CodeBuddy CN Insiders', folder: '.codebuddycn-insiders' },
] as const;

/**
 * One product's argv.json, in **preference order**: the path the app actually
 * reads first, then the legacy userDataDir path. `resolve` takes the first
 * existing entry per group, so a machine that still holds only the old location
 * keeps working (and gets cleaned up) without us writing a second file next to it.
 */
export interface CodeBuddyArgvGroup {
  /** Product label, for diagnostics. */
  app: string;
  /** Ordered candidates; index 0 is what the app reads on this platform. */
  paths: string[];
}

export function codeBuddyArgvGroups(
  home = homedir(),
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): CodeBuddyArgvGroup[] {
  return CODEBUDDY_DATA_FOLDERS.map(folder => ({
    app: folder.app,
    paths: orderedPaths(home, platform, env, folder.folder, folder.app),
  }));
}

/**
 * Candidate list: **the paths the app actually reads first**, then the legacy
 * userDataDir paths (uninstall only, see above), then the other platform's
 * layouts.
 *
 * `includeVscode` (default `true` for uninstall safety): append the argv.json
 * of the VSCode **CodeBuddy plugin host**. `ensureCodeBuddyCdpArgv` passes the
 * plugin gate result so we only ever *write* it on plugin machines;
 * `removeCodeBuddyCdpArgv` keeps the default so cleanup never leaves a managed
 * port behind on a machine whose plugin was removed later.
 */
export function codeBuddyArgvCandidates(
  home = homedir(),
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  opts: { includeVscode?: boolean; only?: 'stable' | 'insiders' } = {},
): string[] {
  const allGroups = codeBuddyArgvGroups(home, platform, env);
  // Each slot advertises only its own channels; the full list stays available for
  // ensure/remove (which must touch every installed channel).
  const groups = opts.only === undefined
    ? allGroups
    : allGroups.filter(g => (opts.only === 'insiders'
        ? g.app === 'CodeBuddy CN Insiders'
        : g.app !== 'CodeBuddy CN Insiders'));
  // **Tier-major**, not channel-major: every channel's "the path this platform's
  // build actually reads" (tier 0) comes before any channel's legacy path. The
  // list is consumed by "first readable wins" walks, so "this platform first"
  // must outrank "CN first" — otherwise a Windows machine adopts a POSIX path
  // that happens to exist under a synced home directory.
  const tiers = Math.max(...groups.map(g => g.paths.length));
  const flat: string[] = [];
  for (let tier = 0; tier < tiers; tier++) {
    for (const group of groups) {
      const path = group.paths[tier];
      if (path && !flat.includes(path))
        flat.push(path);
    }
  }
  return withVscodeArgv(flat, home, { ...opts, insertAt: groups.length });
}

/**
 * Ordered candidate paths for **one** channel.
 *
 * Windows keeps `%APPDATA%\<product>\argv.json` first: that is the path the
 * Windows build was measured with (`--user-data-dir=%APPDATA%\CodeBuddy CN`), and
 * Windows Insiders could not be measured here. The POSIX `<home>\.<folder>`
 * shape follows as a fallback.
 *
 * darwin / linux put the native `<home>/<folder>/argv.json` first — that is what
 * those builds actually read (measured 2026-11-13) — and the Electron userDataDir
 * second, so a machine that still holds the old location is cleaned up.
 */
function orderedPaths(
  home: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  folder: string,
  app: string,
): string[] {
  const native = join(home, folder, 'argv.json');
  const darwinLegacy = join(home, 'Library', 'Application Support', app, 'argv.json');
  const linuxLegacy = join(home, '.config', app, 'argv.json');
  if (platform === 'win32') {
    // Always `win32.join` for a Windows layout — the host `join` would emit mixed
    // separators (`C:\u\AppData\Roaming/CodeBuddy CN/argv.json`).
    const winNative = win32.join(appDataDir(env, home), app, 'argv.json');
    return [winNative, win32.join(home, folder, 'argv.json'), linuxLegacy, darwinLegacy];
  }
  if (platform === 'darwin')
    return [native, darwinLegacy, linuxLegacy, winCodeBuddyArgvPath(env, home, app)];
  return [native, linuxLegacy, darwinLegacy, winCodeBuddyArgvPath(env, home, app)];
}

function winCodeBuddyArgvPath(env: NodeJS.ProcessEnv, home: string, app: string): string {
  return win32.join(appDataDir(env, home), app, 'argv.json');
}

/**
 * ⚠️ VSCode reads argv.json from `~/.vscode/argv.json` on **all** platforms
 * (measured on macOS 2026-11-03; VSCode's own source joins `<home>/.vscode`) —
 * NOT userDataDir like Cursor / CodeBuddy. Inserted right after the current
 * platform's CodeBuddy entries so a dual-install machine still writes CodeBuddy first.
 */
function withVscodeArgv(
  candidates: string[],
  home: string,
  opts: { includeVscode?: boolean; insertAt?: number },
): string[] {
  // Default **false**: every production caller passes the gate explicitly
  // (ensure/resolve = plugin gate, remove = true); a default-true here would
  // make this pure list machine-dependent and write ports into plain-VSCode
  // installs.
  if (opts.includeVscode !== true)
    return candidates;
  const at = opts.insertAt ?? 0;
  return [...candidates.slice(0, at), join(home, '.vscode', 'argv.json'), ...candidates.slice(at)];
}

/**
 * Is this argv.json the **VSCode host's** (`~/.vscode/argv.json`, all platforms)?
 *
 * The distinction decides user-facing copy, not behavior: VSCode reads
 * `remote-debugging-port` from argv.json (its `out/main.js` applies it through
 * `app.commandLine.appendSwitch`). **So does CodeBuddy** — measured 2026-11-13 on
 * both CodeBuddy CN 1.106.1 and CodeBuddy CN Insiders 1.122.1: the switch is in
 * their allowlist and applied, but only when the value is a **string**. The old
 * comment ("the CodeBuddy IDE ignores it") was measured on an older build and is
 * no longer true — see `CODEBUDDY_DATA_FOLDERS` for the path that made it look
 * that way.
 */
export function isVscodeArgvPath(path: string): boolean {
  return /[\\/]\.vscode[\\/]argv\.json$/.test(path);
}

/**
 * **Every** argv.json this machine should manage — one per installed host, not
 * just the first.
 *
 * "First installed product wins" is right for the Chinese vs international
 * CodeBuddy builds (mutually exclusive installs), but **wrong for the VSCode
 * plugin host**: it is a second, simultaneously usable host, not another version.
 * Writing only the standalone IDE's file left `~/.vscode/argv.json` without a
 * port on every dual-install machine, so a VSCode the user started themselves
 * always came up without a debug port and got quit + reopened by the relauncher
 * (see `docs/ide-drivers.md`, the plugin gate).
 *
 * Within one product, `codeBuddyArgvGroups` lists the path the app reads first
 * and then its legacy equivalents; only the **first existing** one per product is
 * taken. That is what keeps an upgraded machine from growing a second managed
 * file next to the stale one: the next `lifeline start` writes the file the app
 * actually reads.
 *
 * The existence criterion is the same one the single-path resolver used (the
 * file, or its product directory, exists), so "what we write" and "what we clean
 * up" see the same set.
 */
export function resolveCodeBuddyArgvPaths(
  exists: (p: string) => boolean = existsSync,
  home = homedir(),
  opts: { includeVscode?: boolean } = {},
): string[] {
  // Default = the plugin gate (`~/.vscode` exists on every machine where VSCode
  // ever ran, plugin or not — an ungated resolve would mark those machines as
  // "CodeBuddy installed" and write the port). Removal passes `true` explicitly
  // so cleanup never misses.
  const includeVscode = opts.includeVscode ?? vscodeCodeBuddyPluginInstalled({ home });
  const out: string[] = [];
  const isInstalled = (path: string): boolean => {
    // The candidate list mixes in paths from **other platforms** (uninstall must strip the other copy too), and the "product directory exists" layer
    // only holds for paths of this platform: a relative form from another platform — e.g. a Windows path from `win-paths` whose
    // `dirname` on POSIX — degenerates to `.`, and `.` always exists, so we falsely hit the current directory,
    // and `ensureCodeBuddyCdpArgv` writes CDP config into a file named `C:\...\argv.json`.
    const dir = dirname(path);
    return exists(path) || (dir !== '.' && exists(dir));
  };
  const push = (path: string): void => {
    // `~/.vscode/argv.json` may not exist yet (VSCode creates it only when the
    // user configures runtime args) — its directory carrying settings.json is
    // enough, and `ensure` creates the file.
    if (!out.includes(path))
      out.push(path);
  };
  for (const group of codeBuddyArgvGroups(home)) {
    for (const path of group.paths) {
      if (isInstalled(path)) {
        push(path);
        break;
      }
    }
  }
  if (includeVscode) {
    const vscodeArgv = join(home, '.vscode', 'argv.json');
    if (isInstalled(vscodeArgv))
      push(vscodeArgv);
  }
  return out;
}

/** Primary argv.json (first installed host). Kept for callers that only need one. */
export function resolveCodeBuddyArgvPath(
  exists: (p: string) => boolean = existsSync,
  home = homedir(),
  opts: { includeVscode?: boolean } = {},
): string | null {
  return resolveCodeBuddyArgvPaths(exists, home, opts)[0] ?? null;
}

export interface EnsureCodeBuddyCdpArgvOutcome {
  /** Strongest action taken: `created` > `added` > `already`; `skipped` = no host installed. */
  state: EnsureCodeBuddyCdpArgvResult;
  /** Every argv.json managed right now (one per installed host). */
  paths: string[];
  /** The subset actually written this run. */
  written: string[];
}

/**
 * Write the port into **every** installed host's argv.json.
 *
 * Writing more than one file is the point: a dual-install machine must not leave
 * the VSCode side without a port, or every self-started VSCode triggers the
 * quit-and-reopen self-heal. `setManagedRemoteDebuggingPort` inserts a marked
 * key without re-serializing JSON and leaves an unmarked user-owned
 * `remote-debugging-port` alone, so touching VSCode's own file is safe.
 *
 * The **value form differs per host**: VSCode's argv.json schema types this key as a
 * string (a number is dropped silently — measured 2026-11-09 on VS Code 1.144), while
 * Cursor / the CodeBuddy IDE keep the numeric form this CLI has always written. A
 * rewrite also repairs the form, so machines that already hold the broken numeric
 * value in `~/.vscode/argv.json` are fixed by the next `lifeline start`.
 */
export function ensureCodeBuddyCdpArgv(
  port = 0,
  opts: { includeVscode?: boolean; home?: string } = {},
): EnsureCodeBuddyCdpArgvOutcome {
  const paths = resolveCodeBuddyArgvPaths(existsSync, opts.home ?? homedir(), { includeVscode: opts.includeVscode });
  if (paths.length === 0)
    return { state: 'skipped', paths, written: [] };

  let state: EnsureCodeBuddyCdpArgvResult = 'already';
  const written: string[] = [];
  for (const path of paths) {
    // **Every** CodeBuddy channel needs the port as a **string**, not a number.
    //
    // Measured 2026-11-13 on CodeBuddy CN 1.106.1 and CodeBuddy CN Insiders
    // 1.122.1: `out/main.js` applies the switch as
    //   `if (l === true || l === 'true') … else if (typeof l === 'string' && l) …`
    // so a JSON number falls through both branches and is dropped **silently** —
    // the IDE starts with no port and no port file. Confirmed end-to-end: with
    // `"9444"` the port and `DevToolsActivePort` appear; with `9444` neither does.
    // This used to be VSCode-only, which is why every CodeBuddy machine kept
    // re-launching its IDE on every connect.
    const form: CdpPortValueForm = 'string';
    if (!existsSync(path)) {
      const { text } = setManagedRemoteDebuggingPort('{\n}\n', port, form);
      writeFileSync(path, text, 'utf-8');
      written.push(path);
      state = 'created';
      continue;
    }
    const raw = readFileSync(path, 'utf-8');
    const { text, changed } = setManagedRemoteDebuggingPort(raw, port, form);
    if (!changed)
      continue;
    writeFileSync(path, text, 'utf-8');
    written.push(path);
    if (state !== 'created')
      state = 'added';
  }
  return { state, paths, written };
}

export function removeCodeBuddyCdpArgv(home = homedir()): boolean {
  let removed = false;
  // includeVscode: true — cleanup must cover every layout we may have written,
  // including a machine whose plugin (and with it the gate) was removed later.
  for (const path of codeBuddyArgvCandidates(home, process.platform, process.env, { includeVscode: true })) {
    if (!existsSync(path))
      continue;
    const raw = readFileSync(path, 'utf-8');
    // A previous version wrote AgentRemote CDP into the file; not recognizing it means we can never strip it, and the CDP port stays after uninstall.
    if (!raw.includes('Lifeline CDP') && !raw.includes('AgentRemote CDP'))
      continue;
    const { text, changed } = removeManagedRemoteDebuggingPort(raw);
    if (!changed)
      continue;
    writeFileSync(path, text, 'utf-8');
    removed = true;
  }
  return removed;
}
