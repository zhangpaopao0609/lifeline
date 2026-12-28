export type EnsureAction = 'noop' | 'start-only' | 'restart-in-place' | 'reinstall';

export function decideEnsure(input: {
  installed: boolean;
  registrationMatches: boolean;
  running: boolean;
  versionMatches: boolean;
  forceRestart?: boolean;
}): EnsureAction {
  if (!input.installed || !input.registrationMatches)
    return 'reinstall';
  if (input.running) {
    if (input.versionMatches && !input.forceRestart)
      return 'noop';
    return 'restart-in-place';
  }
  return 'start-only';
}

export function isServiceInvocation(input: {
  command: 'start' | 'run' | 'other';
  foreground: boolean;
  supervisedEnv: boolean;
  selfIsLaunchdJob: boolean;
  systemdInvocationId: boolean;
  ancestorCommandLines: string[];
}): boolean {
  if (input.command === 'run')
    return true;
  if (input.foreground)
    return true;
  if (input.supervisedEnv)
    return true;
  if (input.selfIsLaunchdJob)
    return true;
  if (input.systemdInvocationId)
    return true;
  if (input.ancestorCommandLines.some(line => line.includes('daemon.ps1')))
    return true;
  return false;
}

function commandLineTokens(commandLine: string | null): string[] {
  if (commandLine == null)
    return [];
  return commandLine.split(/[\0\s]+/).filter(Boolean);
}

function tokenIsLifelineMjs(token: string): boolean {
  return token === 'lifeline.mjs'
    || token.endsWith('/lifeline.mjs')
    || token.endsWith('\\lifeline.mjs');
}

function commandLineHasLifelineMjs(commandLine: string | null): boolean {
  return commandLineTokens(commandLine).some(tokenIsLifelineMjs);
}

function commandLineHasRun(commandLine: string | null): boolean {
  return commandLineTokens(commandLine).includes('run');
}

export function pidfileProbe(input: {
  pid: number | null;
  alive: boolean;
  commandLine: string | null;
}): { installed: boolean; running: boolean; registrationMatches: boolean } {
  if (input.pid == null || !input.alive || !commandLineHasLifelineMjs(input.commandLine)) {
    return { installed: false, running: false, registrationMatches: true };
  }
  return {
    installed: true,
    running: true,
    registrationMatches: commandLineHasRun(input.commandLine),
  };
}

export type AgentPidScan = { kind: 'ok'; pids: readonly number[] } | { kind: 'unknown' };

/**
 * Decide whether `lifeline update` should invoke `restart` or `start` on the
 * newly installed bundle.
 *
 * Plain updates and version bumps always use `start` (a changed version already
 * trips `restart-in-place` via `service-version`). Same-version `--force`
 * reinstalls need `restart` ONLY when a pre-swap agent pid actually survived
 * `runInstaller()` — covering both POSIX (where `install.sh`'s `start` noops on
 * matching version) and Windows pidfile fallback (where `stopWindowsDaemon()`
 * exits 0 even without a Scheduled Task), while avoiding a redundant
 * double-restart when the installer already launched or replaced the daemon.
 */
export function choosePostUpdateCommand(input: {
  force: boolean;
  now: string | null;
  before: string | null;
  stoppedForSwap: boolean;
  preSwapScan: AgentPidScan | null;
  postSwapScan: AgentPidScan | null;
}): 'start' | 'restart' {
  if (!input.force || input.now === null || input.now !== input.before)
    return 'start';
  if (input.preSwapScan?.kind === 'ok' && input.postSwapScan?.kind === 'ok') {
    if (input.preSwapScan.pids.length === 0)
      return 'start';
    const post = new Set(input.postSwapScan.pids);
    return input.preSwapScan.pids.some(pid => post.has(pid)) ? 'restart' : 'start';
  }
  return input.stoppedForSwap ? 'start' : 'restart';
}
