import type { CdpClient } from '../packages/agent/src/cdp/client.js';
import type { AgentConfig } from '../packages/agent/src/types.js';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { hubInstalled } from '../packages/agent/src/drivers/antigravity/driver.js';
import { CodeBuddyExecutor } from '../packages/agent/src/drivers/codebuddy/executor.js';
import { CodeBuddyExtractor, pickCodingCopilotTarget } from '../packages/agent/src/drivers/codebuddy/extractor.js';
import { DRIVERS } from '../packages/agent/src/drivers/index.js';
import { createIdeSlot } from '../packages/agent/src/ide-slot.js';
import { shouldParallelExtractLive } from '../packages/agent/src/window-monitor.js';

function dummyConfig(overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    cdpUrl: 'http://127.0.0.1:9222',
    codebuddyCdpUrl: 'http://127.0.0.1:9223',
    vscodeCdpUrl: 'http://127.0.0.1:9225',
    codebuddyInsidersCdpUrl: 'http://127.0.0.1:9226',
    pollIntervalMs: 300,
    debounceMs: 10,
    logLevel: 'error',
    windowTitleQualifier: true,
    dataDir: '/tmp',
    uploadDir: '/tmp',
    remoteUrl: '',
    agentsWindow: true,
    agentToken: '',
    ...overrides,
  };
}

describe('createIdeSlot', () => {
  it('builds a codebuddy slot with CodeBuddy extractor and executor on 9223', () => {
    const config = dummyConfig();
    const slot = createIdeSlot({
      kind: 'codebuddy',
      cdpUrl: config.codebuddyCdpUrl,
      config,
      runtime: null,
      onPatch: () => {},
    });
    assert.equal(slot.kind, 'codebuddy');
    assert.equal(slot.cdpUrl, 'http://127.0.0.1:9223');
    assert.ok(slot.executor instanceof CodeBuddyExecutor);
    assert.ok(slot.extractor instanceof CodeBuddyExtractor);
  });

  it('builds a vscode slot with CodeBuddy extractor and executor on 9225', () => {
    const config = dummyConfig();
    const slot = createIdeSlot({
      kind: 'vscode',
      cdpUrl: config.vscodeCdpUrl,
      config,
      runtime: null,
      onPatch: () => {},
    });
    assert.equal(slot.kind, 'vscode');
    assert.equal(slot.cdpUrl, 'http://127.0.0.1:9225');
    assert.ok(slot.executor instanceof CodeBuddyExecutor);
    assert.ok(slot.extractor instanceof CodeBuddyExtractor);
  });

  it('refuses hub-api drivers (they belong to their own slot factory)', () => {
    for (const kind of ['antigravity', 'grok-build'] as const) {
      assert.throws(
        () => createIdeSlot({
          kind,
          cdpUrl: '',
          config: dummyConfig(),
          runtime: null,
          onPatch: () => {},
        }),
        /hub-api driver; cannot use createIdeSlot/,
      );
    }
  });

  it('keeps contentSource patches on the slot that produced them', () => {
    const config = dummyConfig();
    const vscodePatches: unknown[] = [];
    const buddyPatches: unknown[] = [];
    const vscode = createIdeSlot({
      kind: 'vscode',
      cdpUrl: config.vscodeCdpUrl,
      config,
      runtime: null,
      onPatch: (patch) => {
        vscodePatches.push(patch);
      },
    });
    const buddy = createIdeSlot({
      kind: 'codebuddy',
      cdpUrl: config.codebuddyCdpUrl,
      config,
      runtime: null,
      onPatch: (patch) => {
        buddyPatches.push(patch);
      },
    });

    vscode.stateManager.setContentSource('unavailable');
    buddy.stateManager.setContentSource('unavailable');

    assert.equal(vscode.stateManager.getCurrentState().contentSource, 'unavailable');
    assert.equal(buddy.stateManager.getCurrentState().contentSource, 'unavailable');
    assert.deepEqual(vscodePatches, [{ contentSource: 'unavailable' }]);
    assert.deepEqual(buddyPatches, [{ contentSource: 'unavailable' }]);
  });

  // The vscode slot's CDP port comes from `Code/DevToolsActivePort` (e.g. 52286) while the config default
  // is 9225. The per-window poll must follow the slot's own URL: a frozen `config.cdpUrl` made
  // pollCodeBuddyWindow fetch targets from a dead port, so non-home windows kept zero tabs and the console
  // hid them (measured 2026-11-09: two VS Code windows open, one row shown).
  it('polls per-window targets on the slot\'s own CDP url, not config.cdpUrl', async () => {
    const config = dummyConfig();
    const seen: string[] = [];
    const slot = createIdeSlot({
      kind: 'vscode',
      cdpUrl: 'http://127.0.0.1:9225',
      config,
      runtime: null,
      onPatch: () => {},
      fetchCdpTargets: async (cdpUrl: string) => {
        seen.push(cdpUrl);
        return [];
      },
    });
    const monitor = slot.windowMonitor as unknown as { listTargetsImpl: () => Promise<unknown> };
    await monitor.listTargetsImpl();
    assert.deepEqual(seen, ['http://127.0.0.1:9225']);
    await slot.stop();
  });

  it('tags the CodeBuddy slot with kind codebuddy and CodeBuddy raise app names', () => {
    const config = dummyConfig();
    const slot = createIdeSlot({
      kind: 'codebuddy',
      cdpUrl: config.codebuddyCdpUrl,
      config,
      runtime: null,
      onPatch: () => {},
    });
    assert.equal(slot.windowMonitor.kind, 'codebuddy');
    assert.equal(shouldParallelExtractLive('codebuddy'), true);
    assert.equal(shouldParallelExtractLive('vscode'), true);
    assert.equal(slot.cdp.raiseAppNames.includes('Cursor'), false);
    assert.ok(slot.cdp.raiseAppNames.some(name => name.startsWith('CodeBuddy')));
  });
});

describe('hub-api slot dispatch', () => {
  it('opens the antigravity driver gates exactly when the hub app is installed', () => {
    const driver = DRIVERS.antigravity;
    assert.equal(driver?.isEnabled?.(), hubInstalled());
    assert.equal(driver?.hasContent?.(), hubInstalled());
  });
});

/**
 * `index.ts` boots `main()` at import, so the slot-dispatch wiring is asserted
 * at the source level (same pattern as agent-startup-order.test.ts). Task 11 is
 * the line between "hub is a registry row" and "hub owns a runtime".
 */
describe('index slot dispatch', () => {
  const source = readFileSync(
    fileURLToPath(new URL('../packages/agent/src/index.ts', import.meta.url)),
    'utf-8',
  );

  it('dispatches hub-api drivers to driver.createSlot and CDP drivers to createIdeSlot', () => {
    assert.match(source, /driver\.transport === 'hub-api'/);
    assert.match(source, /slots\[kind\] = driver\.createSlot\(\{/);
    assert.match(source, /slots\[kind\] = createIdeSlot\(\{/);
  });

  it('runs stop/start/full-state over every live driver, not only the CDP set', () => {
    assert.match(source, /const liveDrivers = drivers\.filter\(\(\{ driver \}\) => canControlSlot\(driver\)\);/);
    assert.match(source, /await Promise\.all\(liveDrivers\.map\(\(\{ kind \}\) => slots\[kind\]!\.stop\(\)\)\)/);
    assert.match(source, /await Promise\.all\(liveDrivers\.map\(\(\{ kind \}\) => slots\[kind\]!\.start\(\)\)\)/);
    const sendFull = source.slice(
      source.indexOf('const sendFullState ='),
      source.indexOf(`uplink.on('connected', sendFullState)`),
    );
    const sendIdx = sendFull.indexOf(`uplink.send('state:full'`);
    assert.ok(sendIdx > 0);
    assert.match(sendFull.slice(0, sendIdx), /of liveDrivers/);
    assert.match(sendFull.slice(sendIdx), /of contentSources/);
    assert.doesNotMatch(sendFull.slice(sendIdx), /of liveDrivers/);
    assert.doesNotMatch(sendFull, /of cdpSlots/);

    // Linux headless startup with local-API live slots (e.g. grok-build) must emit
    // state:full once if uplink already connected before slots were constructed.
    const linuxStartup = source.slice(
      source.indexOf('if (!control && liveDrivers.length > 0)'),
      source.indexOf('else if (!control)'),
    );
    assert.match(linuxStartup, /if \(uplink\.connected\)\s+sendFullState\(\);/);
  });

  // Hub slots have no CDP bridge: command handlers must attach to every live
  // driver and pass `cdpBridge: slot.cdp` (possibly undefined), not assert a
  // bridge. Only the hub-API driver gets an interaction resolver; CDP must not
  // read Hub state.
  it('attaches command handlers to every live driver, not only the CDP set', () => {
    const attach = source.slice(
      source.indexOf('attachIdeCommandHandlers('),
      source.indexOf('const sendFullState'),
    );
    assert.match(attach, /liveDrivers\.map\(\(\{ kind, driver \}\) => \{/);
    assert.doesNotMatch(attach, /cdpSlots\.map/);
    assert.match(attach, /cdpBridge: slot\.cdp,/);
    assert.match(attach, /interactions: driver\.transport === 'hub-api'/);
    assert.match(attach, /: undefined,/);
    assert.doesNotMatch(source, /cdpBridge: slot\.cdp!/);
  });

  // Two overlapping session:get calls share one slot active session: A's hub
  // refresh would poll B's session and then answer a false session:missing for
  // A (cached 5 min by the server). One tail per ide fixes the interleaving.
  it('serializes session:get per ide', () => {
    assert.match(source, /const sessionGetTails = new Map<IdeKind, Promise<void>>\(\)/);
    assert.match(source, /const run = previous\.then\(\(\) => handleSessionGet\(payload, ide\)\)/);
    // The queue must survive a rejected request.
    assert.match(source, /run\.catch\(\(err: unknown\) => \{/);
  });

  it('requires isIdeKind on session:get and never folds missing or retired ide into a default slot', () => {
    const listener = source.slice(source.indexOf(`'session:get'`));
    assert.match(listener, /if \(!isIdeKind\(payload\?\.ide\)\)/);
    assert.doesNotMatch(listener, /parseIde\(/);
  });

  // A failed request must not stay on the runtime as its active session: the
  // content tick would retry it and log HubNotReadyError on every interval.
  it('rolls the runtime active session back before answering missing', () => {
    assert.match(source, /const previousActive = target\.getActiveSession\(\)/);
    assert.match(source, /previousActive === sessionId \? null : previousActive/);
    const rollbacks = source.match(/rollbackActive\(\);\s+uplink\.send\('session:missing'/g) ?? [];
    assert.equal(rollbacks.length, 2, 'both the false and the throw path must restore before missing');
  });
});

interface JsonTarget {
  url: string;
  webSocketDebuggerUrl?: string;
  id?: string;
  parentId?: string;
}

class FakeLiveClient extends EventEmitter {
  constructor(private readonly failWith?: string) {
    super();
  }

  async connect(_wsUrl: string): Promise<void> {
    if (this.failWith)
      throw new Error(this.failWith);
  }

  disconnect(): void {}
  isConnected(): boolean {
    return !this.failWith;
  }
}

async function afterAttach(): Promise<void> {
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
}

function codebuddyLiveSlot(hooks: {
  fetchCdpTargets: () => Promise<JsonTarget[]>;
  createLiveClient?: () => CdpClient;
  now?: () => number;
}): { slot: ReturnType<typeof createIdeSlot>; delays: number[]; fireNext: () => void } {
  const delays: number[] = [];
  const queued: Array<() => void> = [];
  const config = dummyConfig();
  const slot = createIdeSlot({
    kind: 'codebuddy',
    cdpUrl: config.codebuddyCdpUrl,
    config,
    runtime: null,
    onPatch: () => {},
    fetchCdpTargets: hooks.fetchCdpTargets,
    createLiveClient: hooks.createLiveClient,
    now: hooks.now,
    setTimeout: ((fn: () => void, ms?: number) => {
      delays.push(Number(ms));
      queued.push(fn);
      return delays.length as unknown as NodeJS.Timeout;
    }) as typeof setTimeout,
  });
  return {
    slot,
    delays,
    fireNext: () => {
      const next = queued.shift();
      next?.();
    },
  };
}

describe('CodeBuddy coding-copilot liveIssue', () => {
  it('does not set liveIssue when the chat panel is collapsed (no target)', async () => {
    const { slot, delays, fireNext } = codebuddyLiveSlot({
      fetchCdpTargets: async () => [
        { url: 'vscode-file://app/workbench.html', webSocketDebuggerUrl: 'ws://wb', id: 'wb' },
      ],
    });
    slot.cdp.emit('connected');
    await afterAttach();
    assert.equal(slot.stateManager.getCurrentState().liveIssue, null);
    assert.equal(delays[0], 2000);

    fireNext();
    await afterAttach();
    assert.equal(slot.stateManager.getCurrentState().liveIssue, null);
    assert.equal(delays[1], 4000);

    fireNext();
    await afterAttach();
    assert.equal(slot.stateManager.getCurrentState().liveIssue, null);
    assert.equal(delays[2], 8000);

    fireNext();
    await afterAttach();
    assert.equal(delays[3], 10_000);

    fireNext();
    await afterAttach();
    assert.equal(delays[4], 10_000);
    await slot.stop();
  });

  it('reports attach-failed when coding-copilot handshake throws', async () => {
    const { slot, delays } = codebuddyLiveSlot({
      fetchCdpTargets: async () => [
        {
          url: 'vscode-webview://hash/coding-copilot',
          webSocketDebuggerUrl: 'ws://wv',
          id: 'wv',
        },
      ],
      createLiveClient: () => new FakeLiveClient('ws handshake refused') as unknown as CdpClient,
      now: () => 1_700_000_000_000,
    });
    slot.cdp.emit('connected');
    await afterAttach();
    const issue = slot.stateManager.getCurrentState().liveIssue;
    assert.equal(issue?.kind, 'attach-failed');
    assert.equal(issue?.scope, 'live');
    assert.equal(issue?.cdpUrl, 'http://127.0.0.1:9223');
    assert.equal(issue?.port, 9223);
    assert.equal(issue?.detail, 'ws handshake refused');
    assert.equal(issue?.at, 1_700_000_000_000);
    assert.equal(delays[0], 2000);
    await slot.stop();
  });

  it('clears liveIssue when the coding-copilot target disappears after a handshake fail', async () => {
    let includeCopilot = true;
    const { slot, fireNext } = codebuddyLiveSlot({
      fetchCdpTargets: async () => {
        const targets: JsonTarget[] = [
          { url: 'vscode-file://app/workbench.html', webSocketDebuggerUrl: 'ws://wb', id: 'wb' },
        ];
        if (includeCopilot) {
          targets.push({
            url: 'vscode-webview://hash/coding-copilot',
            webSocketDebuggerUrl: 'ws://wv',
            id: 'wv',
          });
        }
        return targets;
      },
      createLiveClient: () => new FakeLiveClient('ws handshake refused') as unknown as CdpClient,
    });
    slot.cdp.emit('connected');
    await afterAttach();
    assert.equal(slot.stateManager.getCurrentState().liveIssue?.kind, 'attach-failed');
    includeCopilot = false;
    fireNext();
    await afterAttach();
    assert.equal(slot.stateManager.getCurrentState().liveIssue, null);
    await slot.stop();
  });

  it('clears liveIssue after a successful coding-copilot attach', async () => {
    let failHandshake = true;
    const { slot, fireNext } = codebuddyLiveSlot({
      fetchCdpTargets: async () => [
        {
          url: 'vscode-webview://hash/coding-copilot',
          webSocketDebuggerUrl: 'ws://wv',
          id: 'wv',
        },
      ],
      createLiveClient: () =>
        new FakeLiveClient(failHandshake ? 'ws handshake refused' : undefined) as unknown as CdpClient,
    });
    slot.cdp.emit('connected');
    await afterAttach();
    assert.equal(slot.stateManager.getCurrentState().liveIssue?.kind, 'attach-failed');
    failHandshake = false;
    fireNext();
    await afterAttach();
    assert.equal(slot.stateManager.getCurrentState().liveIssue, null);
    await slot.stop();
  });

  it('clears liveIssue when the workbench disconnects', async () => {
    const { slot } = codebuddyLiveSlot({
      fetchCdpTargets: async () => [
        {
          url: 'vscode-webview://hash/coding-copilot',
          webSocketDebuggerUrl: 'ws://wv',
          id: 'wv',
        },
      ],
      createLiveClient: () => new FakeLiveClient('ws handshake refused') as unknown as CdpClient,
    });
    slot.cdp.emit('connected');
    await afterAttach();
    assert.equal(slot.stateManager.getCurrentState().liveIssue?.kind, 'attach-failed');
    slot.cdp.emit('disconnected');
    assert.equal(slot.stateManager.getCurrentState().liveIssue, null);
    await slot.stop();
  });
});

/**
 * Heuristic (see pickCodingCopilotTarget): parentId / openerId of the webview
 * equal the active workbench id; else same browserContextId as that workbench;
 * else first coding-copilot with a websocket (single-window fallback).
 */
describe('pickCodingCopilotTarget for the active workbench', () => {
  const twoWindows = [
    {
      id: 'wb-a',
      type: 'page',
      title: 'proj-a - CodeBuddy',
      url: 'vscode-file://app/workbench.html',
      webSocketDebuggerUrl: 'ws://wb-a',
      browserContextId: 'ctx-a',
    },
    {
      id: 'wb-b',
      type: 'page',
      title: 'proj-b - CodeBuddy',
      url: 'vscode-file://app/workbench.html',
      webSocketDebuggerUrl: 'ws://wb-b',
      browserContextId: 'ctx-b',
    },
    {
      id: 'wv-a',
      type: 'iframe',
      title: 'coding-copilot',
      url: 'vscode-webview://hash-a/coding-copilot',
      webSocketDebuggerUrl: 'ws://wv-a',
      parentId: 'wb-a',
      openerId: 'wb-a',
      browserContextId: 'ctx-a',
    },
    {
      id: 'wv-b',
      type: 'iframe',
      title: 'coding-copilot',
      url: 'vscode-webview://hash-b/coding-copilot',
      webSocketDebuggerUrl: 'ws://wv-b',
      parentId: 'wb-b',
      openerId: 'wb-b',
      browserContextId: 'ctx-b',
    },
  ];

  it('picks the webview whose parentId is the active workbench, not the first match', () => {
    const first = pickCodingCopilotTarget(twoWindows);
    assert.equal(first?.id, 'wv-a');
    const forB = pickCodingCopilotTarget(twoWindows, { workbenchId: 'wb-b' });
    assert.equal(forB?.id, 'wv-b');
    const forA = pickCodingCopilotTarget(twoWindows, { workbenchId: 'wb-a' });
    assert.equal(forA?.id, 'wv-a');
  });

  it('falls back to same browserContextId when parentId is missing', () => {
    const noParent = twoWindows.map(({ parentId: _p, openerId: _o, ...rest }) => rest);
    const forB = pickCodingCopilotTarget(noParent, { workbenchId: 'wb-b' });
    assert.equal(forB?.id, 'wv-b');
  });

  it('does not fall back to the first panel when requireUnique is set', () => {
    const noParent = twoWindows.map(({ parentId: _p, openerId: _o, browserContextId: _c, ...rest }) => rest);
    const forB = pickCodingCopilotTarget(noParent, { workbenchId: 'wb-b', requireUnique: true });
    assert.equal(forB, undefined);
  });
});
