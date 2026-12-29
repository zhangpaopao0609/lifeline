import type { EnsureCdpArgvResult } from './cdp-argv-file.js';
import type { CliConfig } from './config.js';
import { describePortOccupant, probeCdpEndpoint } from '../../agent/src/cdp/probe.js';
import { isLegacyCursorPresent } from '../../agent/src/drivers/cursor/presence.js';
import { isCursorCdpDisabled } from '../../agent/src/drivers/cursor/relaunch.js';
import { canControlIde } from '../../agent/src/live-ides.js';
import {
  cursorArgvPath,
  ensureCodeBuddyCdpArgv,
  ensureCursorCdpArgv,
  isVscodeArgvPath,
  removeCodeBuddyCdpArgv,
  removeCursorCdpArgv,
} from './cdp-argv-file.js';
import { cdpQuitAndReopenHint } from './cdp-status.js';
import { loadCliConfig, saveCliConfig } from './config.js';
import { log } from './ui.js';

/** Returns the hint when the IDE debugging port is not answering yet. */
export async function cdpNotReachable(cdpUrl: string): Promise<string | undefined> {
  const probed = await probeCdpEndpoint(cdpUrl, 'cursor', { lookupOccupant: describePortOccupant });
  return cdpQuitAndReopenHint(probed.kind, { cdpDisabled: isCursorCdpDisabled() });
}

export type CdpArgvState = 'already' | 'wrote' | 'skipped';

export function applyCursorCdpArgv(
  config: CliConfig,
  deps: {
    isLegacyPresent?: () => boolean;
    ensure?: () => EnsureCdpArgvResult;
  } = {},
): { config: CliConfig; state: CdpArgvState } {
  const isLegacyPresent = deps.isLegacyPresent ?? isLegacyCursorPresent;
  if (!isLegacyPresent())
    return { config, state: 'skipped' };
  const ensure = deps.ensure ?? ensureCursorCdpArgv;
  if (ensure() === 'already') {
    return { config: { ...config, managedCdpArgv: config.managedCdpArgv ?? false }, state: 'already' };
  }
  return { config: { ...config, managedCdpArgv: true }, state: 'wrote' };
}

export function applyCodeBuddyCdpArgv(config: CliConfig): {
  config: CliConfig;
  state: CdpArgvState;
  /** Every argv.json managed right now (one per installed host). */
  paths: string[];
  /** The subset actually written this run. */
  written: string[];
} {
  const { state, paths, written } = ensureCodeBuddyCdpArgv();
  if (state === 'skipped')
    return { config, state: 'skipped', paths, written };
  if (state === 'already') {
    return {
      config: { ...config, managedCodebuddyCdpArgv: config.managedCodebuddyCdpArgv ?? false },
      state: 'already',
      paths,
      written,
    };
  }
  return { config: { ...config, managedCodebuddyCdpArgv: true }, state: 'wrote', paths, written };
}

/**
 * Report line + the one thing the user may have to do about it.
 *
 * ⚠️ **Both** hosts read argv.json as of the 2026-11-13 measurement: VSCode
 * applies the key through `app.commandLine.appendSwitch`, and so do CodeBuddy CN
 * and CodeBuddy CN Insiders — but only for a **string** value (a number is
 * silently dropped, see `ensureCodeBuddyCdpArgv`). The earlier "the CodeBuddy IDE
 * ignores it" was measured against the wrong file path, not a different build.
 * Legacy Cursor (< 3.32.4) is still the one IDE measured to ignore it (its
 * `out/main.js` only reads the switch).
 */
export function cdpSummary(
  cursor: CdpArgvState,
  codebuddy: CdpArgvState,
  opts: { codebuddyPaths?: readonly string[] } = {},
): { value: string; notes: string[] } {
  const configured = [
    cursor === 'skipped' ? '' : 'Cursor',
    codebuddy === 'skipped' ? '' : 'CodeBuddy',
  ].filter(Boolean);
  const notes: string[] = [];
  if (!canControlIde()) {
    notes.push('This machine only reads session data (Linux); the debug port is not used here.');
  }
  else {
    // A dual-install machine has one file per host; decide per file, not per product name.
    const paths = opts.codebuddyPaths ?? [];
    const vscodePaths = paths.filter(isVscodeArgvPath);
    const idePaths = paths.filter(path => !isVscodeArgvPath(path));
    if (cursor === 'wrote')
      notes.push('Do NOT restart Cursor by hand: this build ignores argv.json, so lifeline restarts the IDE itself when the debug port is missing.');
    if (codebuddy === 'wrote' && idePaths.length > 0)
      notes.push(`Wrote remote-debugging-port into ${idePaths.join(', ')} — CodeBuddy reads it at startup, so a full quit-and-reopen applies it too.`);
    if (codebuddy === 'wrote' && vscodePaths.length > 0)
      notes.push(`The CodeBuddy plugin runs in VS Code, which also reads ${vscodePaths.join(', ')}: quitting it fully and reopening applies the port. lifeline restarts it when the port is missing.`);
  }
  return {
    value: configured.join(' · ') || 'no CodeBuddy / VS Code install found',
    notes,
  };
}

/** Verbose wording, for `daemon install` and the interactive setup. */
export function cdpArgvLines(name: string, state: CdpArgvState, paths: readonly string[], port: number): string[] {
  if (state === 'skipped')
    return [`${name} not installed; skipped the remote-debugging-port=${port} argv.`];
  if (paths.length === 0)
    return [];
  if (state === 'already')
    return paths.map(path => `${name} already keeps remote-debugging-port=${port} on (${path}).`);
  // One "Wrote" + one note per file. VSCode and the CodeBuddy IDE both apply the
  // key at startup; legacy Cursor does not (measured) — we write it there so
  // uninstall can strip it cleanly.
  return paths.flatMap(path => [
    `Wrote ${path} (remote-debugging-port=${port}).`,
    isVscodeArgvPath(path)
      ? `Note: VSCode reads this key at startup (verified); lifeline also passes the debug flag when it launches the IDE.`
      : name === 'Cursor'
        ? `Note: Cursor ignores this key (verified); lifeline passes the debug flag when it launches the IDE.`
        : `Note: ${name} reads this key at startup as a string (verified); lifeline also passes the debug flag when it launches the IDE.`,
  ]);
}

/** Uninstall-only: cleans up legacy managed Cursor CDP argv written by older Lifeline releases. */
export function revertCursorCdpArgvIfManaged(): void {
  const config = loadCliConfig();
  if (!config?.managedCdpArgv)
    return;
  if (removeCursorCdpArgv()) {
    log(`Removed remote-debugging-port from ${cursorArgvPath()}`);
  }
  saveCliConfig({ ...config, managedCdpArgv: false });
}

export function revertCodeBuddyCdpArgvIfManaged(): void {
  const config = loadCliConfig();
  if (!config?.managedCodebuddyCdpArgv)
    return;
  if (removeCodeBuddyCdpArgv()) {
    log(`Removed remote-debugging-port from CodeBuddy argv.json`);
  }
  saveCliConfig({ ...config, managedCodebuddyCdpArgv: false });
}
