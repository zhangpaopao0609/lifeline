import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  choosePostUpdateCommand,
  decideEnsure,
  isServiceInvocation,
  pidfileProbe,
} from '../packages/cli/src/daemon/ensure-decision.js';

describe('decideEnsure', () => {
  const base = {
    installed: true,
    registrationMatches: true,
    running: true,
    versionMatches: true,
  };

  it('returns reinstall when not installed', () => {
    assert.equal(
      decideEnsure({ ...base, installed: false }),
      'reinstall',
    );
    assert.equal(
      decideEnsure({ ...base, installed: false, running: true, registrationMatches: true }),
      'reinstall',
    );
  });

  it('returns reinstall when registration differs', () => {
    assert.equal(
      decideEnsure({ ...base, registrationMatches: false }),
      'reinstall',
    );
    assert.equal(
      decideEnsure({ ...base, registrationMatches: false, running: true, versionMatches: true }),
      'reinstall',
    );
  });

  it('returns noop when installed, registered, running, version matches', () => {
    assert.equal(decideEnsure({ ...base }), 'noop');
    assert.equal(decideEnsure({ ...base, forceRestart: false }), 'noop');
  });

  it('returns restart-in-place when running, version matches, and forceRestart is true', () => {
    assert.equal(
      decideEnsure({ ...base, forceRestart: true }),
      'restart-in-place',
    );
  });

  it('returns restart-in-place when running and version differs', () => {
    assert.equal(
      decideEnsure({ ...base, versionMatches: false }),
      'restart-in-place',
    );
  });

  it('returns start-only when not running', () => {
    assert.equal(
      decideEnsure({ ...base, running: false }),
      'start-only',
    );
    assert.equal(
      decideEnsure({ ...base, running: false, versionMatches: false }),
      'start-only',
    );
    assert.equal(
      decideEnsure({ ...base, running: false, forceRestart: true }),
      'start-only',
    );
  });

  it('still returns reinstall when not installed or registration differs even with forceRestart', () => {
    assert.equal(
      decideEnsure({ ...base, installed: false, forceRestart: true }),
      'reinstall',
    );
    assert.equal(
      decideEnsure({ ...base, registrationMatches: false, forceRestart: true }),
      'reinstall',
    );
  });
});

describe('isServiceInvocation', () => {
  const bareStart = {
    command: 'start' as const,
    foreground: false,
    supervisedEnv: false,
    selfIsLaunchdJob: false,
    systemdInvocationId: false,
    ancestorCommandLines: [] as string[],
  };

  it('is false for bare start with all flags false', () => {
    assert.equal(isServiceInvocation(bareStart), false);
  });

  it('is true for run even when every flag is false', () => {
    assert.equal(
      isServiceInvocation({ ...bareStart, command: 'run' }),
      true,
    );
  });

  it('is true when foreground alone is set', () => {
    assert.equal(isServiceInvocation({ ...bareStart, foreground: true }), true);
  });

  it('is true when supervisedEnv alone is set', () => {
    assert.equal(isServiceInvocation({ ...bareStart, supervisedEnv: true }), true);
  });

  it('is true when selfIsLaunchdJob alone is set', () => {
    assert.equal(isServiceInvocation({ ...bareStart, selfIsLaunchdJob: true }), true);
  });

  it('is true when systemdInvocationId alone is set', () => {
    assert.equal(isServiceInvocation({ ...bareStart, systemdInvocationId: true }), true);
  });

  it('is true when an ancestor command line contains daemon.ps1', () => {
    assert.equal(
      isServiceInvocation({
        ...bareStart,
        ancestorCommandLines: ['powershell.exe -File C:\\Lifeline\\daemon.ps1'],
      }),
      true,
    );
  });

  it('is false when ancestors are unrelated', () => {
    assert.equal(
      isServiceInvocation({
        ...bareStart,
        ancestorCommandLines: ['node.exe C:\\foo\\lifeline.mjs start', 'cmd.exe /c echo hi'],
      }),
      false,
    );
  });
});

describe('pidfileProbe', () => {
  const stale = {
    installed: false,
    running: false,
    registrationMatches: true,
  };

  it('treats absent pid as stale', () => {
    assert.deepEqual(
      pidfileProbe({ pid: null, alive: false, commandLine: null }),
      stale,
    );
  });

  it('treats dead pid as stale', () => {
    assert.deepEqual(
      pidfileProbe({ pid: 99, alive: false, commandLine: 'node /x/lifeline.mjs run' }),
      stale,
    );
  });

  it('treats alive process without lifeline.mjs token as stale', () => {
    assert.deepEqual(
      pidfileProbe({ pid: 1, alive: true, commandLine: 'node /usr/bin/node' }),
      stale,
    );
  });

  it('recognizes alive lifeline.mjs with run', () => {
    assert.deepEqual(
      pidfileProbe({
        pid: 42,
        alive: true,
        commandLine: 'node /home/u/.lifeline/runtime/lifeline.mjs run',
      }),
      { installed: true, running: true, registrationMatches: true },
    );
  });

  it('does not treat a runtime directory path as the run argument', () => {
    assert.deepEqual(
      pidfileProbe({
        pid: 42,
        alive: true,
        commandLine: 'node /home/u/.lifeline/runtime/lifeline.mjs start',
      }),
      { installed: true, running: true, registrationMatches: false },
    );
  });

  it('parses NUL-separated argv on Windows-style command lines', () => {
    assert.deepEqual(
      pidfileProbe({
        pid: 7,
        alive: true,
        commandLine: 'node.exe\0C:\\Lifeline\\lifeline.mjs\0run',
      }),
      { installed: true, running: true, registrationMatches: true },
    );
  });
});

describe('choosePostUpdateCommand', () => {
  const ok = (...pids: number[]) => ({ kind: 'ok' as const, pids });
  const unknown = { kind: 'unknown' as const };

  it('returns start when force is false or version changed', () => {
    assert.equal(
      choosePostUpdateCommand({
        force: false,
        now: '0.7.5',
        before: '0.7.5',
        stoppedForSwap: false,
        preSwapScan: ok(100),
        postSwapScan: ok(100),
      }),
      'start',
    );
    assert.equal(
      choosePostUpdateCommand({
        force: true,
        now: '0.7.5',
        before: '0.7.4',
        stoppedForSwap: false,
        preSwapScan: ok(100),
        postSwapScan: ok(100),
      }),
      'start',
    );
    assert.equal(
      choosePostUpdateCommand({
        force: true,
        now: null,
        before: null,
        stoppedForSwap: false,
        preSwapScan: ok(100),
        postSwapScan: ok(100),
      }),
      'start',
    );
  });

  it('returns restart on same-version --force when a pre-swap agent pid survived (POSIX or Windows pidfile fallback)', () => {
    // POSIX same-version --force: install.sh's start nooped, old pid still alive.
    assert.equal(
      choosePostUpdateCommand({
        force: true,
        now: '0.7.5',
        before: '0.7.5',
        stoppedForSwap: false,
        preSwapScan: ok(42605),
        postSwapScan: ok(42605),
      }),
      'restart',
    );
    // Windows pidfile fallback: stopWindowsDaemon() exited 0 (stoppedForSwap=true)
    // because no Scheduled Task existed, leaving the detached pidfile agent alive.
    assert.equal(
      choosePostUpdateCommand({
        force: true,
        now: '0.7.5',
        before: '0.7.5',
        stoppedForSwap: true,
        preSwapScan: ok(1001),
        postSwapScan: ok(1001),
      }),
      'restart',
    );
  });

  it('returns start on same-version --force when no pre-swap pid survived (avoiding double-restart)', () => {
    // Daemon was stopped/uninstalled before update --force; install.sh started fresh pid.
    assert.equal(
      choosePostUpdateCommand({
        force: true,
        now: '0.7.5',
        before: '0.7.5',
        stoppedForSwap: false,
        preSwapScan: ok(),
        postSwapScan: ok(50123),
      }),
      'start',
    );
    // POSIX with missing/stale service-version or drifted plist: install.sh already replaced old pid.
    assert.equal(
      choosePostUpdateCommand({
        force: true,
        now: '0.7.5',
        before: '0.7.5',
        stoppedForSwap: false,
        preSwapScan: ok(42605),
        postSwapScan: ok(50123),
      }),
      'start',
    );
    // Windows Scheduled Task: stopWindowsDaemon() killed 1001 and install.ps1 started 2002.
    assert.equal(
      choosePostUpdateCommand({
        force: true,
        now: '0.7.5',
        before: '0.7.5',
        stoppedForSwap: true,
        preSwapScan: ok(1001),
        postSwapScan: ok(2002),
      }),
      'start',
    );
  });

  it('falls back to !stoppedForSwap when either process scan is unknown', () => {
    assert.equal(
      choosePostUpdateCommand({
        force: true,
        now: '0.7.5',
        before: '0.7.5',
        stoppedForSwap: false,
        preSwapScan: unknown,
        postSwapScan: ok(42605),
      }),
      'restart',
    );
    assert.equal(
      choosePostUpdateCommand({
        force: true,
        now: '0.7.5',
        before: '0.7.5',
        stoppedForSwap: false,
        preSwapScan: ok(42605),
        postSwapScan: unknown,
      }),
      'restart',
    );
    assert.equal(
      choosePostUpdateCommand({
        force: true,
        now: '0.7.5',
        before: '0.7.5',
        stoppedForSwap: true,
        preSwapScan: unknown,
        postSwapScan: unknown,
      }),
      'start',
    );
  });
});
