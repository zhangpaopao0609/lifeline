import type { IdeKind } from '../../../../protocol/src/index.js';
import type { CdpClient } from '../../cdp/client.js';
import type { CdpIdeDriver, ExecutorFactoryContext, ExtractorFactoryContext, LiveSlotHandle } from '../types.js';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { codeBuddyArgvCandidates } from '../../../../cli/src/cdp-argv-file.js';
import { CODEBUDDY_TITLE_SUFFIXES } from '../../cdp/bridge.js';
import { codeBuddyActivePortCandidates, codeBuddyInsidersActivePortCandidates } from '../../cdp/endpoint.js';
import { cdpPortFromUrl, nextReconnectDelay } from '../../cdp/relaunch-engine.js';
import { codeBuddyContentExists, codeBuddyJsonlShardExists, openCodeBuddySource } from '../../content-runtime.js';
import { codeBuddyExeCandidates } from '../../win-paths.js';
import { CodeBuddyExecutor } from './executor.js';
import { CodeBuddyExtractor, pickCodingCopilotTarget } from './extractor.js';
import {
  CODEBUDDY_APP_CANDIDATES,
  CODEBUDDY_INSIDERS_APP_CANDIDATES,
  createCodeBuddyCdpRelauncher,
  defaultCodeBuddyCdpRelaunchDeps,
  resolveCodeBuddyAppName,
} from './relaunch.js';

const LIVE_RETRY_MS = 2000;

/**
 * CodeBuddy: dual-connection strategy — besides workbench CDP, live state
 * (tabs / approvals / input) uses a direct CdpClient to the coding-copilot
 * webview, with generation (gen) and backoff retry self-heal; new-session "+"
 * lives on the workbench, so the executor also holds a workbench client.
 *
 * Live state is **one copy per slot** (the driver is a singleton; state must
 * never hang off the driver instance) — WeakMap keyed by LiveSlotHandle, so
 * tests that create multiple slots of the same kind do not interfere.
 */
interface LiveState {
  gen: number;
  client: CdpClient | null;
  retry: ReturnType<typeof setTimeout> | null;
  delay: number;
}

const liveStates = new WeakMap<LiveSlotHandle, LiveState>();

function liveState(slot: LiveSlotHandle): LiveState {
  let state = liveStates.get(slot);
  if (!state) {
    state = { gen: 0, client: null, retry: null, delay: LIVE_RETRY_MS };
    liveStates.set(slot, state);
  }
  return state;
}

function stopLive(slot: LiveSlotHandle): void {
  const state = liveState(slot);
  state.gen += 1;
  if (state.retry) {
    clearTimeout(state.retry);
    state.retry = null;
  }
  state.delay = LIVE_RETRY_MS;
  slot.extractor.stop();
  slot.executor.setClient(null);
  if (state.client) {
    state.client.disconnect();
    state.client = null;
  }
  slot.stateManager.setLiveIssue(null);
}

function scheduleRetry(slot: LiveSlotHandle, gen: number): void {
  const state = liveState(slot);
  const delay = state.delay;
  state.delay = nextReconnectDelay(delay, { kind: 'no-workbench', max: 10_000 });
  state.retry = slot.schedule(() => {
    liveState(slot).retry = null;
    void attachCodingCopilot(slot, gen);
  }, delay);
}

async function attachCodingCopilot(slot: LiveSlotHandle, gen: number): Promise<void> {
  const state = liveState(slot);
  const targets = await slot.fetchCdpTargets(slot.currentCdpUrl());
  if (gen !== state.gen)
    return;
  const target = pickCodingCopilotTarget(targets, {
    workbenchId: slot.cdp.activeTargetId,
    requireUnique: true,
  });
  if (!target?.webSocketDebuggerUrl) {
    slot.stateManager.setLiveIssue(null);
    scheduleRetry(slot, gen);
    return;
  }
  const client = slot.createLiveClient();
  try {
    await client.connect(target.webSocketDebuggerUrl);
  }
  catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn(`[ide-slot:${slot.kind}] coding-copilot connect failed: ${message}`);
    if (gen !== state.gen)
      return;
    slot.stateManager.setLiveIssue({
      kind: 'attach-failed',
      scope: 'live',
      cdpUrl: slot.currentCdpUrl(),
      port: cdpPortFromUrl(slot.currentCdpUrl()),
      detail: message,
      at: slot.now(),
      endpointSource: slot.endpointSource(),
    });
    scheduleRetry(slot, gen);
    return;
  }
  if (gen !== state.gen) {
    client.disconnect();
    return;
  }
  state.client = client;
  state.delay = LIVE_RETRY_MS;
  slot.stateManager.setLiveIssue(null);
  client.on('disconnected', () => {
    if (gen !== state.gen || state.client !== client)
      return;
    slot.extractor.stop();
    slot.executor.setClient(null);
    state.client = null;
    scheduleRetry(slot, state.gen);
  });
  slot.extractor.start(client, slot.pollIntervalMs);
  slot.executor.setClient(client);
}

function hasStandaloneApp(
  appCandidates: readonly string[],
  exists: (path: string) => boolean,
  home: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): boolean {
  // Slot split: the VSCode plugin host answers through its own slot's
  // `hasLiveApp`; this predicate is the standalone IDE again (no plugin gate,
  // so nothing here reads the real `homedir()` either).
  if (platform === 'darwin') {
    return appCandidates.some(
      name => exists(`/Applications/${name}.app`) || exists(join(home, 'Applications', `${name}.app`)),
    );
  }
  if (platform === 'win32') {
    // ⚠️ `codeBuddyExeCandidates()` returns **all three** products' exes, so the
    // Insiders slot would claim a stable install as its own (measured: a machine
    // with only CodeBuddy CN installed reported both slots). Filter to this
    // channel's own exe names.
    const own = appCandidates.map(name => `${name}.exe`);
    return codeBuddyExeCandidates(env, home)
      .filter(p => own.some(exe => p.endsWith(`\\${exe}`)))
      .some(exists);
  }
  return false;
}

/**
 * Whether CodeBuddy CN Insiders is present on this machine (installed bundle/exe
 * or explicit `CODEBUDDY_INSIDERS_CDP_URL`), keeping uninstalled machines free of
 * a ghost `codebuddy-insiders` slot.
 */
export function isCodeBuddyInsidersPresent(opts: {
  exists?: (p: string) => boolean;
  home?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
} = {}): boolean {
  const {
    exists = existsSync,
    home = homedir(),
    platform = process.platform,
    env = process.env,
  } = opts;
  return Boolean(env.CODEBUDDY_INSIDERS_CDP_URL?.trim())
    || hasStandaloneApp(CODEBUDDY_INSIDERS_APP_CANDIDATES, exists, home, platform, env);
}

/**
 * Build the driver for **one** standalone CodeBuddy channel.
 *
 * `codebuddy` and `codebuddy-insiders` are separate slots because both can run at
 * the same time (measured 2026-11-13: a shared slot silently drove the stable
 * build while listing the Insiders build's history). Everything that differs
 * between them is a parameter here — port file, argv.json, installed app, relaunch
 * target, config URL; everything that does not (the coding-copilot webview DOM,
 * the extractor/executor, the live-attach state machine) is shared verbatim.
 *
 * ⚠️ The relaunch/quit family must stay **channel-scoped**: the Insiders slot must
 * never quit or reopen the stable app (and vice versa). `appCandidates` is what
 * makes that true — `defaultCodeBuddyCdpRelaunchDeps` and the open/quit helpers
 * all read it.
 */
function createCodeBuddyDriver(kind: 'codebuddy' | 'codebuddy-insiders'): CdpIdeDriver {
  const insiders = kind === 'codebuddy-insiders';
  const appCandidates = (): readonly string[] =>
    insiders ? CODEBUDDY_INSIDERS_APP_CANDIDATES : CODEBUDDY_APP_CANDIDATES;
  return {
    kind,

    cdpUrlOf: config => (insiders ? config.codebuddyInsidersCdpUrl : config.codebuddyCdpUrl),
    // Each channel owns **only its own** port file. A shared list made the first
    // readable file win, so with both products running the slot drove the stable
    // build while showing the Insiders build's history (measured 2026-11-13).
    portCandidates: () => (insiders
      ? codeBuddyInsidersActivePortCandidates(homedir(), process.platform, process.env)
      : codeBuddyActivePortCandidates(homedir(), process.platform, process.env)),
    // ⚠️ **Nothing reads this to write a file** (only `tests/drivers.test.ts`
    // shape-checks it). The real write path is `cli/src/cdp-argv-file.ts`
    // (`ensureCodeBuddyCdpArgv`, one file per installed host). Do not read the
    // gate below as "argv writes are gated here" — it gates nothing.
    argvPaths: () => codeBuddyArgvCandidates(
      homedir(),
      process.platform,
      process.env,
      { includeVscode: false, only: insiders ? 'insiders' : 'stable' },
    ),

    hasLiveApp(exists, home, platform, env) {
      return hasStandaloneApp(appCandidates(), exists, home, platform, env);
    },
    ...(insiders ? { isEnabled: () => isCodeBuddyInsidersPresent() } : {}),

    bridgeOptions() {
    // Channel-scoped: the Insiders slot must never resolve/quit/reopen the stable
    // app, and the stable slot must never touch Insiders.
      const apps = appCandidates();
      const resolved = resolveCodeBuddyAppName(undefined, apps);
      const appNames: string[] = resolved
        ? [resolved, ...apps.filter(name => name !== resolved)]
        : [...apps];
      // relauncher 与 quietWake 必须共享同一份 deps——唤醒判据偏离自愈判据就会
      // 出现"醒了却不动手 / 动了却没醒"的分叉。VSCode 固定不参与：分槽后本槽的
      // 自愈绝不碰 VSCode（那归 `vscode` 槽，两槽互杀宿主正是分槽要消灭的）。
      const deps = defaultCodeBuddyCdpRelaunchDeps({ vscodePlugin: false, appCandidates: apps });
      return {
        titleSuffixes: [...CODEBUDDY_TITLE_SUFFIXES],
        appNames,
        relauncher: createCodeBuddyCdpRelauncher({ deps }),
        // 与 relauncher 共享同一份 deps（同一判据）；win32 的 tasklist 同步派生，tick 放宽
        quietWake: {
          isRunning: deps.isCodeBuddyRunning,
          pollMs: process.platform === 'win32' ? 5_000 : undefined,
        },
      };
    },

    // Both storage generations (see `openCodeBuddySource`): the JSONL folder joins
    // only when the attribution db proves it owns sessions, so a CLI-only projects
    // folder never shadows the legacy tree.
    openDiskAdapter: opts => openCodeBuddySource({ ...opts, ide: kind }),
    hasContent: insiders
      ? () => isCodeBuddyInsidersPresent() && codeBuddyJsonlShardExists()
      : () => codeBuddyContentExists(kind),
    capabilities: { getPlanFull: false },

    windowMonitor: { otherWindowsRequireWsUrl: false },

    createExtractor(ctx: ExtractorFactoryContext) {
      return new CodeBuddyExtractor(ctx.onExtraction);
    },

    createExecutor(_ctx: ExecutorFactoryContext) {
      return new CodeBuddyExecutor({ allowNativeChat: true });
    },

    attachLive(slot) {
      stopLive(slot);
      // New-session "+" is on the workbench: the executor holds both workbench and webview clients.
      if (slot.executor instanceof CodeBuddyExecutor) {
        slot.executor.setWorkbenchClient(slot.cdp.getClient());
      }
      void attachCodingCopilot(slot, liveState(slot).gen);
    },

    detachLive(slot) {
      stopLive(slot);
      if (slot.executor instanceof CodeBuddyExecutor) {
        slot.executor.setWorkbenchClient(null);
      }
    },

    async waitUntilReady(slot) {
      const buddy = slot.executor;
      if (!(buddy instanceof CodeBuddyExecutor))
        return true;
      if (typeof buddy.isReady !== 'function')
        return true;
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        if (buddy.isReady())
          return true;
        await new Promise(r => setTimeout(r, 50));
      }
      return buddy.isReady();
    },
  };
}

/** Stable channel: CodeBuddy CN / international (mutually exclusive installs). */
export const codebuddyDriver = createCodeBuddyDriver('codebuddy');
/** Insiders channel: a separate bundle that can run **beside** the stable build. */
export const codebuddyInsidersDriver = createCodeBuddyDriver('codebuddy-insiders');

/**
 * Live attach/detach/wait for the coding-copilot webview, shared by both hosts
 * (the standalone IDE and the `vscode` slot): the webview DOM is the same
 * extension, so the dual-connection state machine (gen / retry / direct webview
 * client) is identical. Each slot still owns its own live state (WeakMap keyed by
 * the slot handle), so the two never share a client.
 */
/** The driver that owns a given slot kind (the live handlers are shared code). */
function driverFor(kind: IdeKind): CdpIdeDriver {
  // Only the two standalone channels reach this helper (the `vscode` slot has its
  // own driver); anything else falls back to the stable channel.
  return kind === 'codebuddy-insiders' ? codebuddyInsidersDriver : codebuddyDriver;
}

export const codeBuddyLiveHandlers = {
  attachLive(slot: LiveSlotHandle): void {
    driverFor(slot.kind).attachLive(slot);
  },
  detachLive(slot: LiveSlotHandle): void {
    driverFor(slot.kind).detachLive(slot);
  },
  waitUntilReady(slot: LiveSlotHandle): Promise<boolean> {
    return driverFor(slot.kind).waitUntilReady(slot);
  },
};
