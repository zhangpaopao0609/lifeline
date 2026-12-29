import type { spawnSync } from 'node:child_process';
import type { CursorCdpRelaunchDeps } from '../packages/agent/src/drivers/cursor/relaunch.js';
import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { clearElectronFuseCache } from '../packages/agent/src/cdp/electron-fuses.js';
import {
  cdpPortFromUrl,
  createIdeCdpRelauncher,
  findDarwinRunningAppBundle,
  ideUpdaterPgrepPattern,
  isCdpUnreachable,
  isIdeUpdaterRunningDarwin,
  isProcessRunningWin,
  memoizeExeWithTtl,
  nextReconnectDelay,
  parseTasklistImages,
  quitProcessWin,
  RELAUNCH_PLATFORMS,
  resetDarwinProcessCache,
} from '../packages/agent/src/cdp/relaunch-engine.js';
import { resolveLegacyCursorAppBundleDarwin } from '../packages/agent/src/drivers/cursor/presence.js';
import {
  createCursorCdpRelauncher,
  defaultFindCursorExe,
  isCursorCdpDisabled,
  isCursorRunningDarwin,
  openCursorWithCdpDarwin,
  openCursorWithCdpWin,
  quitCursorDarwin,
  quitCursorWin,
  reopenLegacyCursorDarwin,
} from '../packages/agent/src/drivers/cursor/relaunch.js';
import { canControlIde } from '../packages/agent/src/live-ides.js';

/** Fake `spawnSync`: stdout only, enough for the relaunch layer. */
function fakeRun(stdout: string, seen?: string[][]) {
  return ((cmd: string, args: string[] = []) => {
    seen?.push([cmd, ...args]);
    return { stdout, stderr: '', error: undefined, status: 0 };
  }) as unknown as typeof spawnSync;
}

function fakeDeps(overrides: Partial<CursorCdpRelaunchDeps> & Pick<CursorCdpRelaunchDeps, 'isCursorRunning'>): {
  deps: CursorCdpRelaunchDeps;
  quit: number;
  open: string[];
} {
  const open: string[] = [];
  let quit = 0;
  const deps: CursorCdpRelaunchDeps = {
    platform: 'darwin',
    now: () => 1_000,
    quitCursor: async () => {
      quit += 1;
      return true;
    },
    openCursorWithCdp: async (port) => {
      open.push(String(port));
    },
    log: () => {},
    ...overrides,
  };
  return {
    deps,
    get quit() {
      return quit;
    },
    open,
  };
}

describe('isCdpUnreachable', () => {
  it('is true when the HTTP debug port is down', () => {
    assert.equal(isCdpUnreachable(new Error('fetch failed')), true);
    assert.equal(isCdpUnreachable(new Error('ECONNREFUSED')), true);
  });

  it('is false when our /json fetch timed out — Cursor may already have a live debugger', () => {
    const aborted = new Error('This operation was aborted');
    aborted.name = 'AbortError';
    assert.equal(isCdpUnreachable(aborted), false);
    assert.equal(isCdpUnreachable(new Error('The operation was aborted')), false);
  });

  it('is false when CDP is up but no workbench target exists', () => {
    assert.equal(isCdpUnreachable(new Error('No suitable CDP target found')), false);
  });
});

describe('nextReconnectDelay', () => {
  it('stays short while the debug port is down so a Dock launch is noticed quickly', () => {
    assert.equal(nextReconnectDelay(1000, { unreachable: true, max: 30_000 }), 500);
    assert.equal(nextReconnectDelay(16_000, { unreachable: true, max: 30_000 }), 500);
  });

  it('still backs off when CDP was up and then dropped', () => {
    assert.equal(nextReconnectDelay(1000, { unreachable: false, max: 30_000 }), 2000);
    assert.equal(nextReconnectDelay(16_000, { unreachable: false, max: 30_000 }), 30_000);
  });
});

describe('cdpPortFromUrl', () => {
  it('reads the port from the configured CDP URL', () => {
    assert.equal(cdpPortFromUrl('http://127.0.0.1:9222'), 9222);
  });
});

describe('createCursorCdpRelauncher', () => {
  it('does nothing when Cursor is not running', async () => {
    const ctx = fakeDeps({ isCursorRunning: () => false });
    const relauncher = createCursorCdpRelauncher({ graceMs: 0, deps: ctx.deps });
    assert.equal(await relauncher.maybeRelaunch(9222), 'skipped-not-running');
    assert.equal(ctx.quit, 0);
    assert.deepEqual(ctx.open, []);
  });

  it('waits a short grace so a launch that is about to bind 9222 is not killed', async () => {
    let now = 10_000;
    const ctx = fakeDeps({
      isCursorRunning: () => true,
      now: () => now,
    });
    const relauncher = createCursorCdpRelauncher({ graceMs: 1500, deps: ctx.deps });
    assert.equal(await relauncher.maybeRelaunch(9222), 'skipped-warming-up');
    assert.equal(ctx.quit, 0);
    now = 11_400;
    assert.equal(await relauncher.maybeRelaunch(9222), 'skipped-warming-up');
    now = 11_500;
    assert.equal(await relauncher.maybeRelaunch(9222), 'relaunched');
    assert.equal(ctx.quit, 1);
  });

  it('quits and relaunches with the caller debug port when Cursor is running', async () => {
    const ctx = fakeDeps({ isCursorRunning: () => true });
    const relauncher = createCursorCdpRelauncher({ graceMs: 0, deps: ctx.deps });
    const port = 5555;
    assert.equal(await relauncher.maybeRelaunch(port), 'relaunched');
    assert.equal(ctx.quit, 1);
    assert.deepEqual(ctx.open, [String(port)]);
  });

  it('relaunches with port 0 so Chromium picks the debug port', async () => {
    const ctx = fakeDeps({ isCursorRunning: () => true });
    const relauncher = createCursorCdpRelauncher({ graceMs: 0, deps: ctx.deps });
    assert.equal(await relauncher.maybeRelaunch(0), 'relaunched');
    assert.deepEqual(ctx.open, ['0']);
  });

  // Regression (measured on a real machine): "restart and update" quits Cursor, ShipIt starts
  // swapping the .app, and our self-heal `open -a Cursor` resurrects the old bundle mid-replace →
  // ShipIt aborts ("App Still Running") and the update never lands.
  it('does not quit or relaunch while the updater (ShipIt) is running with a staged update', async () => {
    const logs: string[] = [];
    let updaterRunning = true;
    const ctx = fakeDeps({
      isCursorRunning: () => true,
      isCursorUpdaterRunning: () => updaterRunning,
      log: m => logs.push(m),
    });
    const relauncher = createCursorCdpRelauncher({ graceMs: 0, cooldownMs: 60_000, deps: ctx.deps });
    assert.equal(await relauncher.maybeRelaunch(0), 'skipped-update-in-progress');
    assert.equal(ctx.quit, 0, '绝不能退一个正在被替换的应用');
    assert.deepEqual(ctx.open, [], '绝不能用 open -a 把旧版本拉回来');
    assert.equal(logs.length, 1);

    // Update done (ShipIt exited): the next attempt must NOT slip into the cooldown branch —
    // skipping never consumed cooldown (same invariant as skipped-no-exe).
    updaterRunning = false;
    assert.equal(await relauncher.maybeRelaunch(0), 'relaunched');
    assert.equal(ctx.quit, 1);
  });

  it('logs the update-in-progress reason only once per episode', async () => {
    const logs: string[] = [];
    const ctx = fakeDeps({
      isCursorRunning: () => true,
      isCursorUpdaterRunning: () => true,
      log: m => logs.push(m),
    });
    const relauncher = createCursorCdpRelauncher({ graceMs: 0, deps: ctx.deps });
    await relauncher.maybeRelaunch(0);
    await relauncher.maybeRelaunch(0);
    assert.equal(logs.length, 1, '每 30s 的安静重连不该重复刷同一行');
  });

  it('relaunches normally when the updater is not running', async () => {
    const ctx = fakeDeps({
      isCursorRunning: () => true,
      isCursorUpdaterRunning: () => false,
    });
    const relauncher = createCursorCdpRelauncher({ graceMs: 0, deps: ctx.deps });
    assert.equal(await relauncher.maybeRelaunch(0), 'relaunched');
    assert.equal(ctx.quit, 1);
  });

  // Order lock: the updater check must sit BEFORE the grace branch. If someone moves it after,
  // this returns 'skipped-warming-up' → bridge's setIssue(issue) reports a fault instead of staying quiet.
  it('skips for the updater even inside the warm-up grace window', async () => {
    const ctx = fakeDeps({
      isCursorRunning: () => true,
      isCursorUpdaterRunning: () => true,
    });
    const relauncher = createCursorCdpRelauncher({ graceMs: 1500, deps: ctx.deps });
    assert.equal(await relauncher.maybeRelaunch(0), 'skipped-update-in-progress');
    assert.equal(ctx.quit, 0);
    assert.deepEqual(ctx.open, []);
  });

  it('clears the updater log dedupe after a successful connect', async () => {
    const logs: string[] = [];
    const ctx = fakeDeps({
      isCursorRunning: () => true,
      isCursorUpdaterRunning: () => true,
      log: m => logs.push(m),
    });
    const relauncher = createCursorCdpRelauncher({ graceMs: 0, deps: ctx.deps });
    await relauncher.maybeRelaunch(0);
    await relauncher.maybeRelaunch(0);
    assert.equal(logs.length, 1, '每 30s 的安静重连不该重复刷同一行');
    relauncher.noteConnected();
    await relauncher.maybeRelaunch(0);
    assert.equal(logs.length, 2, '连上过之后重置，问题还在就能再报一次');
  });

  // Regression (measured 2026-11-25, Cursor 3.32.4): release builds flipped Electron's
  // `EnableNodeCliInspectArguments` fuse to 0 and immediately exit(1) on `--remote-debugging-port`.
  // Quitting + relaunching leaves Cursor closed in a loop.
  it('never quits or relaunches when the build disables remote debugging (Electron fuse off)', async () => {
    const logs: string[] = [];
    let cdpDisabled = true;
    const ctx = fakeDeps({
      isCursorRunning: () => true,
      isCursorCdpDisabled: () => cdpDisabled,
      log: m => logs.push(m),
    });
    // Order lock: must report skipped-cdp-disabled immediately even inside warm-up grace (never flash "restarting…").
    const withGrace = createCursorCdpRelauncher({ graceMs: 1500, cooldownMs: 60_000, deps: ctx.deps });
    assert.equal(await withGrace.maybeRelaunch(0), 'skipped-cdp-disabled');
    assert.equal(ctx.quit, 0);

    // Same relauncher instance across disabled → enabled (downgrade) → disabled (upgrade):
    // skipping must never consume cooldown/burst, and log dedupe must re-arm on the next episode.
    logs.length = 0;
    const relauncher = createCursorCdpRelauncher({ graceMs: 0, cooldownMs: 60_000, deps: ctx.deps });
    assert.equal(await relauncher.maybeRelaunch(0), 'skipped-cdp-disabled');
    assert.equal(await relauncher.maybeRelaunch(0), 'skipped-cdp-disabled');
    assert.equal(ctx.quit, 0, '禁用 CDP 的正式版绝不能退');
    assert.deepEqual(ctx.open, []);
    assert.equal(logs.length, 1, '同一 episode 只打一条日志');

    cdpDisabled = false;
    assert.equal(await relauncher.maybeRelaunch(0), 'relaunched');
    assert.equal(ctx.quit, 1);

    cdpDisabled = true;
    assert.equal(await relauncher.maybeRelaunch(0), 'skipped-cdp-disabled');
    assert.equal(ctx.quit, 1);
    assert.equal(logs.filter(l => l.includes('disables remote debugging')).length, 2, '降级后再升级应重新记一条新 episode 日志');
  });

  // Order lock: while ShipIt is mid-swap replacing .app, stay quiet as skipped-update-in-progress
  // instead of inspecting a half-replaced binary or flashing a cdp-disabled warning.
  it('prefers skipped-update-in-progress over skipped-cdp-disabled while ShipIt is running', async () => {
    const ctx = fakeDeps({
      isCursorRunning: () => true,
      isCursorUpdaterRunning: () => true,
      isCursorCdpDisabled: () => true,
    });
    const relauncher = createCursorCdpRelauncher({ graceMs: 0, deps: ctx.deps });
    assert.equal(await relauncher.maybeRelaunch(0), 'skipped-update-in-progress');
    assert.equal(ctx.quit, 0);
  });

  it('does not open a second instance if quit did not finish', async () => {
    const ctx = fakeDeps({
      isCursorRunning: () => true,
      quitCursor: async () => false,
    });
    const relauncher = createCursorCdpRelauncher({ graceMs: 0, deps: ctx.deps });
    assert.equal(await relauncher.maybeRelaunch(9222), 'skipped-quit-pending');
    assert.deepEqual(ctx.open, []);
  });

  it('skips a second attempt inside the cooldown', async () => {
    let now = 10_000;
    const ctx = fakeDeps({
      isCursorRunning: () => true,
      now: () => now,
    });
    const relauncher = createCursorCdpRelauncher({ graceMs: 0, cooldownMs: 60_000, deps: ctx.deps });
    assert.equal(await relauncher.maybeRelaunch(9222), 'relaunched');
    now = 20_000;
    assert.equal(await relauncher.maybeRelaunch(9222), 'skipped-cooldown');
    assert.equal(ctx.quit, 1);
  });

  it('stops after a burst of relaunches inside the window (guards against a kill loop)', async () => {
    let now = 10_000;
    const ctx = fakeDeps({ isCursorRunning: () => true, now: () => now });
    const relauncher = createCursorCdpRelauncher({
      graceMs: 0,
      cooldownMs: 1_000,
      burstWindowMs: 10_000,
      burstMax: 2,
      deps: ctx.deps,
    });
    assert.equal(await relauncher.maybeRelaunch(0), 'relaunched');
    now += 2_000;
    assert.equal(await relauncher.maybeRelaunch(0), 'relaunched');
    now += 2_000;
    assert.equal(await relauncher.maybeRelaunch(0), 'skipped-throttled');
    assert.equal(ctx.quit, 2, '第三次不该真的去退 IDE');
    now += 20_000; // Allow through once past the window
    assert.equal(await relauncher.maybeRelaunch(0), 'relaunched');
  });

  it('does not count a failed quit against the burst guard', async () => {
    let now = 10_000;
    let quitTries = 0;
    // A save dialog is blocking → there was never a real relaunch, so it must not count as "repeated false relaunch".
    // 步进按 quit-pending 的短门限（15s + 1s 余量）走：冷却已不再给失败 quit 计时。
    const ctx = fakeDeps({
      isCursorRunning: () => true,
      now: () => now,
      quitCursor: async () => {
        quitTries += 1;
        return false;
      },
    });
    const relauncher = createCursorCdpRelauncher({
      graceMs: 0,
      burstWindowMs: 120_000,
      burstMax: 1,
      deps: ctx.deps,
    });
    for (let i = 0; i < 4; i++) {
      assert.equal(await relauncher.maybeRelaunch(0), 'skipped-quit-pending');
      now += 16_000;
    }
    assert.equal(quitTries, 4, '每次都试了退出');
    assert.deepEqual(ctx.open, [], '一次都没真拉起 → 不该入账，所以永远不会被 throttle');
  });

  it('retries a failed quit after the short gate instead of the 60s cooldown', async () => {
    let now = 10_000;
    let quitCalls = 0;
    const ctx = fakeDeps({
      isCursorRunning: () => true,
      now: () => now,
      quitCursor: async () => {
        quitCalls += 1;
        return false;
      },
    });
    const relauncher = createCursorCdpRelauncher({ graceMs: 0, cooldownMs: 60_000, deps: ctx.deps });
    assert.equal(await relauncher.maybeRelaunch(9222), 'skipped-quit-pending');
    assert.equal(quitCalls, 1);
    now = 11_000;
    assert.equal(await relauncher.maybeRelaunch(9222), 'skipped-quit-pending');
    assert.equal(quitCalls, 1, '15s 门内不重复动手');
    now = 26_000;
    assert.equal(await relauncher.maybeRelaunch(9222), 'skipped-quit-pending');
    assert.equal(quitCalls, 2, '15s 后重试，不等 60s 冷却');
  });

  // 一次失败的 quit 本身要花 25–35s（osascript + 轮询）。若门限锚在动手前，
  // 返回时门已过期 → 每个重连周期都立刻再 quit。锚必须在 quit 返回时。
  it('paces the quit retry from when the failed quit returned, not when it started', async () => {
    let now = 10_000;
    let quitCalls = 0;
    const ctx = fakeDeps({
      isCursorRunning: () => true,
      now: () => now,
      quitCursor: async () => {
        quitCalls += 1;
        now += 20_000; // 一次失败尝试的真实耗时
        return false;
      },
    });
    const relauncher = createCursorCdpRelauncher({ graceMs: 0, cooldownMs: 60_000, deps: ctx.deps });
    assert.equal(await relauncher.maybeRelaunch(9222), 'skipped-quit-pending'); // now → 30_000
    assert.equal(await relauncher.maybeRelaunch(9222), 'skipped-quit-pending');
    assert.equal(quitCalls, 1, '门限从 quit 返回时起算，不从动手时');
    now = 45_001;
    assert.equal(await relauncher.maybeRelaunch(9222), 'skipped-quit-pending');
    assert.equal(quitCalls, 2);
  });

  it('a failed quit does not consume the relaunch cooldown', async () => {
    let now = 10_000;
    let quitFails = true;
    let quitCalls = 0;
    const ctx = fakeDeps({
      isCursorRunning: () => true,
      now: () => now,
      quitCursor: async () => {
        quitCalls += 1;
        return !quitFails;
      },
    });
    const relauncher = createCursorCdpRelauncher({ graceMs: 0, cooldownMs: 60_000, deps: ctx.deps });
    assert.equal(await relauncher.maybeRelaunch(9222), 'skipped-quit-pending');
    quitFails = false;
    now = 26_000; // 仍在 60s 冷却窗内 —— 没做过动作就不该被冷却拦
    assert.equal(await relauncher.maybeRelaunch(9222), 'relaunched');
    assert.equal(quitCalls, 2);
    assert.deepEqual(ctx.open, ['9222']);
  });

  it('logs a failed quit once per episode, re-arms after noteConnected', async () => {
    const logs: string[] = [];
    let now = 10_000;
    const ctx = fakeDeps({
      isCursorRunning: () => true,
      now: () => now,
      quitCursor: async () => false,
      log: m => logs.push(m),
    });
    const relauncher = createCursorCdpRelauncher({ graceMs: 0, deps: ctx.deps });
    await relauncher.maybeRelaunch(9222);
    now = 30_000; // 出门后的第二次失败
    await relauncher.maybeRelaunch(9222);
    assert.equal(logs.filter(l => l.includes('did not quit')).length, 1, '同一 episode 只报一次');
    // 动手意图那行同样每 episode 一次 —— 保存弹窗卡住期间不得每轮刷两行
    assert.equal(logs.filter(l => l.includes('quitting and relaunching')).length, 1, '动手意图同样每 episode 一次');
    relauncher.noteConnected();
    now = 60_000;
    await relauncher.maybeRelaunch(9222);
    assert.equal(logs.filter(l => l.includes('did not quit')).length, 2, '连上过之后问题还在就能再报');
    assert.equal(logs.filter(l => l.includes('quitting and relaunching')).length, 2);
  });

  it('logs the burst-fuse message once per episode', async () => {
    const logs: string[] = [];
    let now = 10_000;
    const ctx = fakeDeps({ isCursorRunning: () => true, now: () => now, log: m => logs.push(m) });
    const relauncher = createCursorCdpRelauncher({
      graceMs: 0,
      cooldownMs: 1_000,
      burstWindowMs: 120_000,
      burstMax: 1,
      deps: ctx.deps,
    });
    await relauncher.maybeRelaunch(0); // relaunched
    now += 2_000;
    await relauncher.maybeRelaunch(0); // throttled
    now += 2_000;
    await relauncher.maybeRelaunch(0); // throttled again
    assert.equal(logs.filter(l => l.includes('NOT killing it again')).length, 1, '保险丝日志每 episode 一次');
  });

  // 钉住既有语义（前后都应绿）：拉起失败必须吃冷却 —— 那是"杀了没拉起"的最坏场景
  it('still consumes the cooldown when the open fails after a successful quit', async () => {
    let now = 10_000;
    const ctx = fakeDeps({
      isCursorRunning: () => true,
      now: () => now,
      openCursorWithCdp: async () => {
        throw new Error('open failed');
      },
    });
    const relauncher = createCursorCdpRelauncher({ graceMs: 0, cooldownMs: 60_000, deps: ctx.deps });
    await assert.rejects(() => relauncher.maybeRelaunch(9222), /open failed/);
    now = 20_000;
    assert.equal(await relauncher.maybeRelaunch(9222), 'skipped-cooldown');
    assert.equal(ctx.quit, 1);
  });

  it('clears the burst counter once we are connected again', async () => {
    let now = 10_000;
    const ctx = fakeDeps({ isCursorRunning: () => true, now: () => now });
    const relauncher = createCursorCdpRelauncher({
      graceMs: 0,
      cooldownMs: 1_000,
      burstWindowMs: 10_000,
      burstMax: 1,
      deps: ctx.deps,
    });
    assert.equal(await relauncher.maybeRelaunch(0), 'relaunched');
    now += 2_000;
    assert.equal(await relauncher.maybeRelaunch(0), 'skipped-throttled');
    // Dock cold start → self-heal → connected: reset the counter so the next Dock cold start can still self-heal
    relauncher.noteConnected();
    now += 2_000;
    assert.equal(await relauncher.maybeRelaunch(0), 'relaunched');
  });

  it('does not relaunch on non-macOS', async () => {
    const ctx = fakeDeps({ platform: 'linux', isCursorRunning: () => true });
    const relauncher = createCursorCdpRelauncher({ graceMs: 0, deps: ctx.deps });
    assert.equal(await relauncher.maybeRelaunch(9222), 'skipped-platform');
    assert.equal(ctx.quit, 0);
  });

  it('relaunches on win32 too (it used to be skipped-platform)', async () => {
    const ctx = fakeDeps({ platform: 'win32', isCursorRunning: () => true });
    const relauncher = createCursorCdpRelauncher({ graceMs: 0, deps: ctx.deps });
    assert.equal(await relauncher.maybeRelaunch(0), 'relaunched');
    assert.equal(ctx.quit, 1);
    assert.deepEqual(ctx.open, ['0']);
  });

  // "Quit first, then launch" has a trap: failing to launch means you just closed the user's IDE.
  // So **confirm we can launch first**; if we cannot, do not quit.
  it('does not quit when the IDE cannot be relaunched (exe not found)', async () => {
    let quit = 0;
    const logs: string[] = [];
    const relauncher = createIdeCdpRelauncher({
      productName: 'Cursor',
      graceMs: 0,
      deps: {
        platform: 'win32',
        now: () => 1_000,
        isRunning: () => true,
        canRelaunch: () => false,
        quit: async () => {
          quit += 1;
          return true;
        },
        openWithCdp: async () => {},
        log: m => logs.push(m),
      },
    });
    assert.equal(await relauncher.maybeRelaunch(0), 'skipped-no-exe');
    assert.equal(quit, 0, '拉不起来就绝不能退');
    assert.equal(logs.length, 1);
    assert.match(logs[0]!, /NOT quitting it/);
  });

  // Regression: `skipped-no-exe` must **not** consume cooldown. Otherwise the next attempt (after cdp-bridge's quiet reconnect 30s)
  // becomes `skipped-cooldown`, and cdp-bridge's **default branch for that is 500ms fast poll**,
  // producing a periodic "quiet 30s + fast-poll 30s" jitter.
  it('keeps reporting skipped-no-exe across attempts instead of slipping into the cooldown branch', async () => {
    let now = 10_000;
    const relauncher = createIdeCdpRelauncher({
      productName: 'Cursor',
      graceMs: 0,
      cooldownMs: 60_000,
      deps: {
        platform: 'win32',
        now: () => now,
        isRunning: () => true,
        canRelaunch: () => false,
        quit: async () => {
          throw new Error('must not quit');
        },
        openWithCdp: async () => {
          throw new Error('must not open');
        },
        log: () => {},
      },
    });
    assert.equal(await relauncher.maybeRelaunch(0), 'skipped-no-exe');
    now += 30_000; // cdp-bridge quiet-reconnect interval
    assert.equal(await relauncher.maybeRelaunch(0), 'skipped-no-exe');
    now += 300_000;
    assert.equal(await relauncher.maybeRelaunch(0), 'skipped-no-exe');
  });

  // The cost of "does not consume cooldown" above is a hit every 30s reconnect — without dedupe that is two permanent noise lines per minute
  it('logs the missing-exe reason only once until we connect again', async () => {
    const logs: string[] = [];
    let now = 10_000;
    const relauncher = createIdeCdpRelauncher({
      productName: 'Cursor',
      graceMs: 0,
      deps: {
        platform: 'win32',
        now: () => now,
        isRunning: () => true,
        canRelaunch: () => false,
        quit: async () => true,
        openWithCdp: async () => {},
        log: m => logs.push(m),
      },
    });
    await relauncher.maybeRelaunch(0);
    now += 30_000;
    await relauncher.maybeRelaunch(0);
    assert.equal(logs.length, 1, '每 30s 的重连不该重复刷同一行');
    relauncher.noteConnected();
    now += 30_000;
    await relauncher.maybeRelaunch(0);
    assert.equal(logs.length, 2, '连上过之后重置，问题还在就能再报一次');
  });
});

// The "relaunch platform set" and "can we control the IDE" must agree: missing one → no-listener fast-polls at 500ms
// forever; an extra one → we kill the user's IDE on a platform that is not supported at all.
describe('RELAUNCH_PLATFORMS', () => {
  it('agrees with canControlIde on every platform we know about', () => {
    for (const p of ['darwin', 'win32', 'linux', 'freebsd'] as const) {
      assert.equal(RELAUNCH_PLATFORMS.includes(p), canControlIde(p), `platform ${p}`);
    }
  });
});

describe('isIdeUpdaterRunningDarwin', () => {
  it('pgreps for the ShipIt binary inside the app bundle', () => {
    const seen: string[][] = [];
    isIdeUpdaterRunningDarwin('Cursor', { run: fakeRun('79766\n', seen) });
    assert.deepEqual(seen[0], [
      'pgrep',
      '-f',
      '(^|/)Cursor\\.app/Contents/Frameworks/Squirrel\\.framework/Resources/ShipIt',
    ]);
  });

  // An unanchored substring would also match some other app whose bundle name ends with ours
  // (`NotCursor.app/…` contains `Cursor.app/…`) → this IDE's self-heal silently suppressed.
  it('anchors the app name so NotCursor.app does not match Cursor', () => {
    assert.doesNotMatch('/Applications/NotCursor.app/Contents/Frameworks/Squirrel.framework/Resources/ShipIt', new RegExp(ideUpdaterPgrepPattern('Cursor')));
    assert.match('/Applications/Cursor.app/Contents/Frameworks/Squirrel.framework/Resources/ShipIt', new RegExp(ideUpdaterPgrepPattern('Cursor')));
    assert.match('/Users/x/Apps/Cursor.app/Contents/Frameworks/Squirrel.framework/Resources/ShipIt', new RegExp(ideUpdaterPgrepPattern('Cursor')));
  });

  it('is true while ShipIt is resident, false once it exits', () => {
    assert.equal(isIdeUpdaterRunningDarwin('Cursor', { run: fakeRun('79766\n') }), true);
    assert.equal(isIdeUpdaterRunningDarwin('Cursor', { run: fakeRun('') }), false);
  });
});

describe('parseTasklistImages / isProcessRunningWin', () => {
  it('reads one image name per CSV row', () => {
    const out = [
      '"Cursor.exe","10300","Console","1","378,712 K"',
      '"Cursor.exe","8292","Console","1","131,720 K"',
    ].join('\r\n');
    assert.deepEqual(parseTasklistImages(out), ['Cursor.exe', 'Cursor.exe']);
  });

  it('returns [] for the no-match banner', () => {
    assert.deepEqual(parseTasklistImages('INFO: No tasks are running which match the specified criteria.'), []);
    assert.deepEqual(parseTasklistImages(''), []);
  });

  it('needs the image name to appear', () => {
    assert.equal(isProcessRunningWin('Cursor.exe', { run: fakeRun('"Cursor.exe","1","Console","1","1 K"') }), true);
    assert.equal(
      isProcessRunningWin('Cursor.exe', {
        run: fakeRun('INFO: No tasks are running which match the specified criteria.'),
      }),
      false,
    );
  });

  // includes(imageName) false-positives: 'NotCursor.exe'.includes('Cursor.exe') is true
  it('does not match a different image that merely contains the name', () => {
    assert.equal(isProcessRunningWin('Cursor.exe', { run: fakeRun('"NotCursor.exe","1","Console","1","1 K"') }), false);
  });

  it('treats image names case-insensitively (Windows exe names are)', () => {
    assert.equal(isProcessRunningWin('CodeBuddy CN.exe', { run: fakeRun('"CODEBUDDY CN.EXE","1","Console","1","1 K"') }), true);
  });

  it('asks tasklist for the CSV image column only', () => {
    const seen: string[][] = [];
    isProcessRunningWin('Cursor.exe', { run: fakeRun('', seen) });
    assert.deepEqual(seen[0], ['tasklist', '/FI', 'IMAGENAME eq Cursor.exe', '/NH', '/FO', 'CSV']);
  });
});

describe('quitProcessWin', () => {
  it('sends /IM <image> and never /F', async () => {
    const seen: string[][] = [];
    await quitProcessWin('CodeBuddy CN.exe', {
      run: fakeRun('', seen),
      isRunning: () => false,
      now: () => 0,
      waitMs: 10,
      pollMs: 1,
      sleep: async () => {},
    });
    assert.deepEqual(seen[0], ['taskkill', '/IM', 'CodeBuddy CN.exe']);
    // "A single image name is issued once": `quitProcessWin` was later generalized to take an array; this guards the degenerate path
    assert.equal(seen.length, 1);
  });

  // Measured: taskkill replies "can only be terminated forcefully" for windowless Electron children,
  // but after the parent exits the children all follow — so **error / exit code are not failure**; only isRunning() counts.
  it('judges success by isRunning(), not by the taskkill result', async () => {
    let t = 0;
    let polls = 0;
    const quit = await quitProcessWin('Cursor.exe', {
      run: (() => ({ stdout: '', stderr: 'ERROR: cannot terminate', error: new Error('boom') })) as unknown as typeof spawnSync,
      isRunning: () => !((++polls) >= 2),
      now: () => (t += 1000),
      waitMs: 5000,
      pollMs: 1,
      sleep: async () => {},
    });
    assert.equal(quit, true, '进程没了就是成功，哪怕 taskkill 报了错');
  });

  it('gives up (false) when the process is still alive after the deadline', async () => {
    let t = 0;
    const quit = await quitProcessWin('Cursor.exe', {
      run: fakeRun(''),
      isRunning: () => true,
      now: () => (t += 1000),
      waitMs: 2000,
      pollMs: 1,
      sleep: async () => {},
    });
    assert.equal(quit, false);
  });

  // Guard: pollMs=0 with a frozen now busy-loops. When waitMs=0 skip the loop and finish on the last verdict.
  it('does not spin when waitMs / pollMs are zero', async () => {
    let running = true;
    const deps = {
      run: fakeRun(''),
      isRunning: () => running,
      now: () => 0,
      waitMs: 0,
      pollMs: 0,
      sleep: async () => {},
    };
    assert.equal(await quitProcessWin('Cursor.exe', deps), false);
    running = false;
    assert.equal(await quitProcessWin('Cursor.exe', deps), true);
  });
});

describe('memoizeExeWithTtl', () => {
  it('caches the result until the TTL expires', () => {
    let calls = 0;
    let now = 0;
    const resolve = memoizeExeWithTtl(
      () => {
        calls += 1;
        return `exe-${calls}`;
      },
      1000,
      () => now,
    );
    assert.equal(resolve(), 'exe-1');
    assert.equal(resolve(), 'exe-1', 'TTL 内不重解析');
    assert.equal(calls, 1);
    now = 1000;
    assert.equal(resolve(), 'exe-2');
    assert.equal(calls, 2);
  });

  // The sentinel is a boolean, not `at === 0`: when the injected clock starts at 0 the latter would misread "resolved" as "not resolved"
  it('still caches when the injected clock starts at 0', () => {
    let calls = 0;
    const resolve = memoizeExeWithTtl(
      () => {
        calls += 1;
        return undefined;
      },
      1000,
      () => 0,
    );
    resolve();
    resolve();
    assert.equal(calls, 1);
  });

  it('remembers a negative result (no exe: do not re-run the registry every reconnect)', () => {
    let calls = 0;
    const resolve = memoizeExeWithTtl(
      () => {
        calls += 1;
        return undefined;
      },
      1000,
      () => 5,
    );
    assert.equal(resolve(), undefined);
    assert.equal(resolve(), undefined);
    assert.equal(calls, 1);
  });
});

describe('openCursorWithCdpWin', () => {
  it('spawns the resolved exe detached with the debug port', async () => {
    const spawned: Array<[string, string[]]> = [];
    await openCursorWithCdpWin(0, {
      findExe: () => 'C:\\prog\\cursor\\Cursor.exe',
      spawnDetached: (exe, args) => spawned.push([exe, args]),
      log: () => {},
    });
    assert.deepEqual(spawned, [['C:\\prog\\cursor\\Cursor.exe', ['--remote-debugging-port=0']]]);
  });

  it('reports a hard failure instead of silently returning when the exe is missing', async () => {
    const spawned: unknown[] = [];
    const logs: string[] = [];
    await openCursorWithCdpWin(0, {
      findExe: () => undefined,
      spawnDetached: (exe, args) => spawned.push([exe, args]),
      log: m => logs.push(m),
    });
    assert.deepEqual(spawned, [], '找不到 exe 时绝不能瞎 spawn');
    assert.equal(logs.length, 1);
    assert.match(logs[0]!, /not found/);
  });
});

describe('Cursor.app vs Grok Build.app coexistence on macOS', () => {
  beforeEach(() => {
    resetDarwinProcessCache();
  });

  it('returns false when only Grok Build.app is running (same CFBundleExecutable "Cursor")', () => {
    const psOut = [
      '53467 /Applications/Grok Build.app/Contents/MacOS/Cursor',
      '53468 /Applications/Grok Build.app/Contents/Frameworks/Cursor Helper.app/Contents/MacOS/Cursor Helper',
    ].join('\n');
    assert.equal(isCursorRunningDarwin({ run: fakeRun(`${psOut}\n`) }), false);
  });

  it('returns true when Cursor.app is running (alone or alongside Grok Build.app)', () => {
    assert.equal(
      isCursorRunningDarwin({
        run: fakeRun('60231 /Applications/Cursor.app/Contents/MacOS/Cursor\n'),
        exists: () => false,
      }),
      true,
    );

    resetDarwinProcessCache();
    const both = [
      '53467 /Applications/Grok Build.app/Contents/MacOS/Cursor',
      '60231 /Applications/Cursor.app/Contents/MacOS/Cursor',
    ].join('\n');
    assert.equal(
      isCursorRunningDarwin({
        run: fakeRun(`${both}\n`),
        exists: () => false,
      }),
      true,
    );
  });

  it('quits only the resolved Cursor.app bundle via POSIX file and never bare "Cursor"', async () => {
    const calls: Array<{ file: string; args: readonly string[] }> = [];
    let polls = 0;
    const ok = await quitCursorDarwin({
      findBundle: () => '/Applications/Cursor.app',
      isRunning: () => ++polls < 2,
      runExecFile: async (file, args) => {
        calls.push({ file, args });
      },
      now: () => 0,
      waitMs: 1000,
      pollMs: 1,
      sleep: async () => {},
    });
    assert.equal(ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.file, 'osascript');
    assert.equal(calls[0]!.args[0], '-e');
    assert.ok(
      calls[0]!.args[1]!.includes('POSIX file "/Applications/Cursor.app"'),
      `expected POSIX file target, got: ${calls[0]!.args[1]}`,
    );
    assert.ok(
      !calls[0]!.args[1]!.includes('tell application "Cursor"'),
      `must never use bare Cursor app name, got: ${calls[0]!.args[1]}`,
    );
  });

  it('makes zero osascript calls and returns true when only Grok Build.app is running', async () => {
    const calls: Array<{ file: string; args: readonly string[] }> = [];
    const ok = await quitCursorDarwin({
      findBundle: () =>
        findDarwinRunningAppBundle('Cursor', {
          run: fakeRun('53467 /Applications/Grok Build.app/Contents/MacOS/Cursor\n'),
        }),
      isRunning: () => {
        throw new Error('isRunning should not be polled when Cursor.app is not running');
      },
      runExecFile: async (file, args) => {
        calls.push({ file, args });
      },
    });
    assert.equal(ok, true);
    assert.deepEqual(calls, []);
  });

  it('escapes quotes and backslashes in custom bundle paths and returns false on quit timeout', async () => {
    const calls: Array<{ file: string; args: readonly string[] }> = [];
    let t = 0;
    const ok = await quitCursorDarwin({
      findBundle: () => '/Users/a\\b/"Apps"/Cursor.app',
      isRunning: () => true,
      runExecFile: async (file, args) => {
        calls.push({ file, args });
      },
      now: () => (t += 1000),
      waitMs: 2000,
      pollMs: 1,
      sleep: async () => {},
    });
    assert.equal(ok, false);
    assert.equal(calls.length, 1);
    assert.ok(calls[0]!.args[1]!.includes('POSIX file "/Users/a\\\\b/\\"Apps\\"/Cursor.app"'));
  });

  it('still returns true if osascript throws after Cursor already exited', async () => {
    const ok = await quitCursorDarwin({
      findBundle: () => '/Applications/Cursor.app',
      isRunning: () => false,
      runExecFile: async () => {
        throw new Error('Application isn’t running');
      },
      now: () => 0,
      waitMs: 1000,
      pollMs: 1,
      sleep: async () => {},
    });
    assert.equal(ok, true);
  });

  it('launches Cursor via its resolved bundle path (or /Applications/Cursor.app fallback), never bare "Cursor"', async () => {
    const calls: Array<{ file: string; args: readonly string[] }> = [];
    await openCursorWithCdpDarwin(9222, {
      resolveBundle: () => '/Applications/Cursor.app',
      runExecFile: async (file, args) => {
        calls.push({ file, args });
      },
    });
    assert.deepEqual(calls[0], {
      file: 'open',
      args: ['-a', '/Applications/Cursor.app', '--args', '--remote-debugging-port=9222'],
    });

    await openCursorWithCdpDarwin(9222, {
      resolveBundle: () => undefined,
      runExecFile: async (file, args) => {
        calls.push({ file, args });
      },
    });
    assert.deepEqual(calls[1], {
      file: 'open',
      args: ['-a', '/Applications/Cursor.app', '--args', '--remote-debugging-port=9222'],
    });

    await openCursorWithCdpDarwin(0, {
      resolveBundle: () => '/Users/alice/My Apps/Cursor.app',
      runExecFile: async (file, args) => {
        calls.push({ file, args });
      },
    });
    assert.deepEqual(calls[2], {
      file: 'open',
      args: ['-a', '/Users/alice/My Apps/Cursor.app', '--args', '--remote-debugging-port=0'],
    });
  });

  it('ignores an in-place upgraded Grok Build /Applications/Cursor.app across running check, quit, and fuse check', async () => {
    clearElectronFuseCache();
    const grokProductPath = '/Applications/Cursor.app/Contents/Resources/app/product.json';
    const grokProduct = JSON.stringify({ nameDisplay: 'Grok Build', darwinAppBundleName: 'Grok Build' });
    const psOut = '53467 /Applications/Cursor.app/Contents/MacOS/Cursor\n';
    const fsDeps = {
      exists: (p: string) => p === '/Applications/Cursor.app' || p === grokProductPath,
      readFile: (p: string) => (p === grokProductPath ? grokProduct : '{}'),
    };

    assert.equal(isCursorRunningDarwin({ run: fakeRun(psOut), ...fsDeps }), false);

    const calls: Array<{ file: string; args: readonly string[] }> = [];
    const ok = await quitCursorDarwin({
      run: fakeRun(psOut),
      ...fsDeps,
      isRunning: () => {
        throw new Error('isRunning must not be polled when only Grok Build Cursor.app is running');
      },
      runExecFile: async (file, args) => {
        calls.push({ file, args });
      },
    });
    assert.equal(ok, true);
    assert.deepEqual(calls, []);

    let fuseReads = 0;
    assert.equal(
      isCursorCdpDisabled({
        platform: 'darwin',
        home: '/Users/alice',
        run: fakeRun(psOut),
        ...fsDeps,
        stat: () => ({ mtimeMs: 1, size: 1 }),
        readWire: () => {
          fuseReads += 1;
          return Buffer.from('101000001', 'ascii');
        },
      }),
      false,
    );
    assert.equal(fuseReads, 0, 'Grok Build Cursor.app fuse must not be treated as legacy Cursor CDP disabled');
  });

  it('targets only legacy ~/Applications/Cursor.app when Grok Build /Applications/Cursor.app is also running', async () => {
    clearElectronFuseCache();
    const grokBundle = '/Applications/Cursor.app';
    const legacyBundle = '/Users/alice/Applications/Cursor.app';
    const grokProductPath = `${grokBundle}/Contents/Resources/app/product.json`;
    const legacyProductPath = `${legacyBundle}/Contents/Resources/app/product.json`;
    const psOut = [
      `53467 ${grokBundle}/Contents/MacOS/Cursor`,
      `60231 ${legacyBundle}/Contents/MacOS/Cursor`,
    ].join('\n');
    const fsDeps = {
      exists: (p: string) => [grokBundle, legacyBundle, grokProductPath, legacyProductPath].includes(p),
      readFile: (p: string) => (
        p === grokProductPath
          ? JSON.stringify({ nameDisplay: 'Grok Build' })
          : JSON.stringify({ nameDisplay: 'Cursor' })
      ),
    };

    const calls: Array<{ file: string; args: readonly string[] }> = [];
    let polls = 0;
    const quitOk = await quitCursorDarwin({
      run: fakeRun(psOut),
      ...fsDeps,
      isRunning: () => ++polls < 2,
      runExecFile: async (file, args) => {
        calls.push({ file, args });
      },
      now: () => 0,
      waitMs: 1000,
      pollMs: 1,
      sleep: async () => {},
    });
    assert.equal(quitOk, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.file, 'osascript');
    assert.ok(calls[0]!.args[1]!.includes(`POSIX file "${legacyBundle}"`));
    assert.ok(!calls[0]!.args[1]!.includes(`POSIX file "${grokBundle}"`));

    const resolvedLegacy = resolveLegacyCursorAppBundleDarwin({
      findBundles: () => [grokBundle, legacyBundle],
      home: '/Users/alice',
      ...fsDeps,
      inspectFuse: bin => (bin.startsWith(legacyBundle) ? 'enabled' : 'disabled'),
    });
    assert.equal(resolvedLegacy, legacyBundle);

    await openCursorWithCdpDarwin(9222, {
      resolveBundle: () => resolvedLegacy,
      runExecFile: async (file, args) => {
        calls.push({ file, args });
      },
    });
    assert.deepEqual(calls[1], {
      file: 'open',
      args: ['-a', legacyBundle, '--args', '--remote-debugging-port=9222'],
    });
  });

  it('does not launch /Applications/Cursor.app when legacy Cursor exits between isRunning and quit', async () => {
    const grokBundle = '/Applications/Cursor.app';
    const grokProductPath = `${grokBundle}/Contents/Resources/app/product.json`;
    const grokOnlyFsDeps = {
      exists: (p: string) => p === grokBundle || p === grokProductPath,
      readFile: (p: string) => (
        p === grokProductPath
          ? JSON.stringify({ nameDisplay: 'Grok Build' })
          : '{}'
      ),
    };
    const openCalls: Array<{ file: string; args: readonly string[] }> = [];
    const logs: string[] = [];
    let lastQuitBundleDarwin: string | undefined;

    const relauncher = createCursorCdpRelauncher({
      graceMs: 0,
      deps: {
        platform: 'darwin',
        now: () => 1_000,
        // Legacy Cursor was running when isRunning checked...
        isCursorRunning: () => true,
        // ...then exited / upgraded away before quit ran, leaving only Grok Build.
        quitCursor: () => {
          lastQuitBundleDarwin = undefined;
          return quitCursorDarwin({
            run: fakeRun(`53467 ${grokBundle}/Contents/MacOS/Cursor\n`),
            ...grokOnlyFsDeps,
            runExecFile: async (file, args) => {
              openCalls.push({ file, args });
            },
          });
        },
        openCursorWithCdp: async (port) => {
          const bundle = lastQuitBundleDarwin;
          lastQuitBundleDarwin = undefined;
          const opened = await reopenLegacyCursorDarwin(port, {
            lastQuitBundle: bundle,
            resolveLegacyBundle: () => resolveLegacyCursorAppBundleDarwin({
              findBundles: () => [grokBundle],
              home: '/Users/alice',
              ...grokOnlyFsDeps,
              inspectFuse: () => 'disabled',
            }),
            runExecFile: async (file, args) => {
              openCalls.push({ file, args });
            },
            log: m => logs.push(m),
          });
          assert.equal(opened, false);
        },
        log: m => logs.push(m),
      },
    });

    assert.equal(await relauncher.maybeRelaunch(9222), 'relaunched');
    assert.deepEqual(openCalls, [], 'must not invoke osascript or open -a /Applications/Cursor.app');
    assert.ok(logs.some(m => m.includes('skipping relaunch')));
  });

  it('stands down with skipped-cdp-disabled when legacy /Applications/Cursor.app upgrades in place to 3.32.4–3.34.x', async () => {
    clearElectronFuseCache();
    const bundle = '/Applications/Cursor.app';
    const productPath = `${bundle}/Contents/Resources/app/product.json`;
    const psOut = `60231 ${bundle}/Contents/MacOS/Cursor\n`;
    let mtimeMs = 1000;
    let fuseBits = '101100011'; // enabled (< 3.32.4)
    const fuseDeps = {
      platform: 'darwin' as const,
      home: '/Users/alice',
      run: fakeRun(psOut),
      exists: (p: string) => p === bundle || p === productPath,
      readFile: () => JSON.stringify({ nameDisplay: 'Cursor' }),
      stat: () => ({ mtimeMs, size: 100 }),
      readWire: () => Buffer.from(fuseBits, 'ascii'),
    };

    assert.equal(isCursorCdpDisabled(fuseDeps), false);

    // In-place upgrade to 3.32.4–3.34.x (still non-Grok-Build product.json, fuse disabled, new mtimeMs)
    mtimeMs = 2000;
    fuseBits = '101000001';
    assert.equal(isCursorCdpDisabled(fuseDeps), true);

    const ctx = fakeDeps({
      platform: 'darwin',
      isCursorRunning: () => true,
      isCursorCdpDisabled: () => isCursorCdpDisabled(fuseDeps),
    });
    const relauncher = createCursorCdpRelauncher({ graceMs: 0, deps: ctx.deps });
    assert.equal(await relauncher.maybeRelaunch(0), 'skipped-cdp-disabled');
    assert.equal(ctx.quit, 0);
    assert.deepEqual(ctx.open, []);
  });

  it('windows: skips Grok Build Cursor.exe in defaultFindCursorExe and refuses taskkill when Grok Build coexists', async () => {
    const stdExe = 'C:\\Users\\a\\AppData\\Local\\Programs\\cursor\\Cursor.exe';
    const stdProduct = 'C:\\Users\\a\\AppData\\Local\\Programs\\cursor\\resources\\app\\product.json';
    const regExe = 'D:\\Apps\\LegacyCursor\\Cursor.exe';
    const regProduct = 'D:\\Apps\\LegacyCursor\\resources\\app\\product.json';
    const env = {
      'LOCALAPPDATA': 'C:\\Users\\a\\AppData\\Local',
      'ProgramFiles': 'C:\\Program Files',
      'ProgramFiles(x86)': 'C:\\Program Files (x86)',
    };
    const existing = new Set([stdExe, stdProduct, regExe, regProduct]);
    const files = new Map([
      [stdProduct, JSON.stringify({ nameDisplay: 'Grok Build' })],
      [regProduct, JSON.stringify({ nameDisplay: 'Cursor' })],
    ]);

    const found = defaultFindCursorExe({
      env,
      exists: p => existing.has(p),
      readFile: p => files.get(p) ?? '',
      queryRegistry: key => (
        key.includes('HKCU\\') && key.endsWith('\\Cursor.exe')
          ? `HKEY_CURRENT_USER\\...\n    (Default)    REG_SZ    ${regExe}\n`
          : undefined
      ),
      queryUninstall: () => undefined,
    });
    assert.equal(found, regExe);

    const seen: string[][] = [];
    const logs: string[] = [];
    const quitOk = await quitCursorWin({
      hasGrokBuild: () => true,
      run: fakeRun('', seen),
      log: m => logs.push(m),
    });
    assert.equal(quitOk, false);
    assert.deepEqual(seen, [], 'must not call taskkill /IM Cursor.exe when Grok Build Cursor.exe coexists');
    assert.equal(logs.length, 1);
    assert.match(logs[0]!, /Grok Build/);
  });
});
