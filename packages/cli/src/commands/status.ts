import { codeBuddyActivePortCandidates, cursorActivePortCandidates, vscodeActivePortCandidates } from '../../../agent/src/cdp/endpoint.js';
import { describePortOccupant, probeCdpEndpoint } from '../../../agent/src/cdp/probe.js';
import { discoverAntigravityHub } from '../../../agent/src/drivers/antigravity/discovery.js';
import { hubInstalled } from '../../../agent/src/drivers/antigravity/driver.js';
import { isLegacyCursorPresent } from '../../../agent/src/drivers/cursor/presence.js';
import { isCursorCdpDisabled } from '../../../agent/src/drivers/cursor/relaunch.js';
import { discoverGrokBuildDaemon, grokBuildInstalled } from '../../../agent/src/drivers/grok-build/discovery.js';
import { canControlIde } from '../../../agent/src/live-ides.js';
import { agentLockPath, readAgentLock } from '../../../agent/src/single-instance.js';
import { BUILD_VERSION as VERSION } from '../build-version.js';
import { formatAntigravityHubStatus, formatCdpDisabledLine, formatCdpStatusLine, formatContentSourceLine, formatGrokBuildStatus, probeStatusCdp } from '../cdp-status.js';
import { cliConfigPath } from '../config.js';
import { pidAlive, processCommandLine, scanAgentPids } from '../daemon/agent-processes.js';
import { agentStatusLines } from '../daemon/agent-status-lines.js';
import { log, requireConfig } from '../ui.js';
import { fetchLatestVersion, updateHint } from '../version.js';
import { daemonProbe, logDaemonStatus } from './daemon.js';

export type StatusCdpIde = 'cursor' | 'codebuddy' | 'vscode';

export function cdpStatusEntries(opts: {
  cursorCdpUrl: string;
  codebuddyCdpUrl: string;
  vscodeCdpUrl: string;
  isLegacyPresent?: () => boolean;
}): Array<{ ide: StatusCdpIde; cdpUrl: string }> {
  const isLegacyPresent = opts.isLegacyPresent ?? isLegacyCursorPresent;
  return [
    ...(isLegacyPresent() ? [{ ide: 'cursor' as const, cdpUrl: opts.cursorCdpUrl }] : []),
    { ide: 'codebuddy' as const, cdpUrl: opts.codebuddyCdpUrl },
    { ide: 'vscode' as const, cdpUrl: opts.vscodeCdpUrl },
  ];
}

export async function cmdStatus(deps?: { isLegacyPresent?: () => boolean }): Promise<void> {
  const config = requireConfig();

  // Fire the release check first so it overlaps the local probes below; a
  // missing manifest resolves to null and prints nothing.
  const latestVersion = fetchLatestVersion(config.serverUrl);

  log(`cli      v${VERSION}`);
  log(`config   ${cliConfigPath()}`);
  log(`server   ${config.serverUrl}`);

  const control = canControlIde();
  // The agent's defaults (packages/agent/src/config.ts); the CLI has no persisted fields
  // for these two hosts, so read the same env names the agent reads.
  const codebuddyCdpUrl = process.env.CODEBUDDY_CDP_URL ?? 'http://127.0.0.1:9223';
  const vscodeCdpUrl = process.env.VSCODE_CDP_URL ?? 'http://127.0.0.1:9225';

  async function logCdpStatus(ide: StatusCdpIde, cdpUrl: string): Promise<void> {
    // Slot = host, so every host gets its own line: the VSCode slot used to be invisible
    // here while the CodeBuddy line (which no longer claims VSCode's port file) could
    // never go green for a plugin-only user.
    const label = ide === 'cursor' ? 'cursor   ' : ide === 'codebuddy' ? 'codebuddy ' : 'vscode   ';
    const candidates = ide === 'cursor'
      ? cursorActivePortCandidates()
      : ide === 'codebuddy' ? codeBuddyActivePortCandidates() : vscodeActivePortCandidates();
    // Skip the probe only when "this machine does not control the IDE" (Linux = content source).
    // Do **not** skip based on "is it in the app inventory": that would label machines with a non-standard
    // install path as "no GUI", while the agent still probes — CLI and the web page would contradict each other (review Q8).
    if (!control) {
      log(`${label}${formatContentSourceLine()}`);
      return;
    }
    const { probed, source } = await probeStatusCdp({
      ide,
      configuredUrl: cdpUrl,
      probe: probeCdpEndpoint,
      candidates,
      lookupOccupant: describePortOccupant,
    });
    if (ide === 'cursor' && probed.kind === 'no-listener' && isCursorCdpDisabled()) {
      log(`${label}${formatCdpDisabledLine('Cursor')}`);
      return;
    }
    log(`${label}${formatCdpStatusLine(probed, source)}`);
  }

  for (const entry of cdpStatusEntries({
    cursorCdpUrl: config.cdpUrl,
    codebuddyCdpUrl,
    vscodeCdpUrl,
    isLegacyPresent: deps?.isLegacyPresent,
  })) {
    await logCdpStatus(entry.ide, entry.cdpUrl);
  }

  // The Hub is a local JSON API (HTTPS or loopback HTTP on 2.43+), not a CDP host: read the app bundle + daemon
  // file only. Never probe a debug port here (a healthy Hub would show "down").
  // A live daemon file is install evidence too — the bundle gate only knows the
  // macOS default paths, while Homebrew / Windows / Linux installs still run.
  const hub = discoverAntigravityHub();
  log(`antigravity ${formatAntigravityHubStatus(hubInstalled() || hub !== null, hub)}`);

  // Grok Build speaks Connect-RPC over a local Unix socket / named pipe (no CDP
  // port) and is gated on controllable desktop platforms (`canControlIde()`).
  const grokBuild = control ? discoverGrokBuildDaemon() : null;
  log(`grok-build  ${formatGrokBuildStatus(grokBuild !== null || grokBuildInstalled(), grokBuild)}`);

  const daemon = daemonProbe();
  logDaemonStatus(daemon);

  // Who owns this machine locally. Reads the lock file and the process list only: this diagnosis has
  // to work when the server — or the network — is the thing that is broken, so no request is added.
  // The pid probes are lazy: `processCommandLine` spawns `ps` (or a CIM query on Windows), so it runs
  // only for a lock that is present and whose pid is alive.
  const lockPath = agentLockPath();
  const lock = readAgentLock(lockPath);
  const holderPid = lock.kind === 'ok' ? lock.lock.pid : null;
  const holderAlive = holderPid != null && pidAlive(holderPid);
  for (const line of agentStatusLines({
    lock,
    probe: {
      alive: holderAlive,
      commandLine: holderAlive && holderPid != null ? processCommandLine(holderPid) : null,
    },
    instances: scanAgentPids(),
    daemonRunning: daemon.running,
    lockPath,
  })) {
    log(line);
  }

  try {
    const res = await fetch(`${config.serverUrl}/healthz`, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) {
      log(`remote   NOT reachable — HTTP ${res.status}`);
    }
    else {
      log(`remote   ok`);
    }
  }
  catch (err) {
    log(`remote   NOT reachable — ${err instanceof Error ? err.message : String(err)}`);
  }

  const hint = updateHint(await latestVersion, VERSION);
  if (hint)
    log(`update   ${hint}`);
}
