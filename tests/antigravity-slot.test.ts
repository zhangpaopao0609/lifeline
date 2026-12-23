import type { ContentLiveRuntime } from '../packages/agent/src/content-runtime.js';
import type { HubClient, HubInteractionPayload, HubStep } from '../packages/agent/src/drivers/antigravity/client.js';
import type { HubContext, HubHeads } from '../packages/agent/src/drivers/antigravity/context.js';
import type { HubDaemon } from '../packages/agent/src/drivers/antigravity/discovery.js';
import type { HubExecutor } from '../packages/agent/src/drivers/antigravity/executor.js';
import type { AgentConfig, CursorState } from '../packages/agent/src/types.js';
import type { HubInteraction, Questionnaire } from '../packages/protocol/src/index.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { HubControls } from '../packages/agent/src/drivers/antigravity/controls.js';
import { createHubSlot, resolveHubInteraction } from '../packages/agent/src/drivers/antigravity/slot.js';
import { emptyCursorState } from '../packages/protocol/src/index.js';

const fixtures = JSON.parse(
  readFileSync(new URL('./fixtures/antigravity/steps.json', import.meta.url), 'utf8'),
) as Record<string, HubStep>;

function agentConfig(overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    cdpUrl: 'http://127.0.0.1:9222',
    codebuddyCdpUrl: 'http://127.0.0.1:9223',
    vscodeCdpUrl: 'http://127.0.0.1:9225',
    codebuddyInsidersCdpUrl: 'http://127.0.0.1:9224',
    pollIntervalMs: 60_000,
    debounceMs: 0,
    selectorsPath: './selectors.json',
    logLevel: 'error',
    windowTitleQualifier: true,
    dataDir: '/tmp',
    uploadDir: '/tmp/uploads',
    remoteUrl: '',
    agentsWindow: true,
    agentToken: '',
    ...overrides,
  };
}

interface FakeHubState {
  heads: HubHeads | null;
  steps: Map<string, HubStep[]>;
  daemon: HubDaemon | null;
  client: HubClient | null;
  discoverCalls: number;
  refreshHeadsCalls: number;
  refreshStepsCalls: Array<{ cid: string; opts?: { tail?: boolean; full?: boolean; force?: boolean } }>;
  invalidateCalls: Array<string | undefined>;
  interactions: Array<{ cascadeId: string; interaction: HubInteractionPayload }>;
}

interface FakeHubOptions {
  heads?: HubHeads | null;
  steps?: Record<string, HubStep[]>;
  daemon?: HubDaemon | null;
  connected?: boolean;
}

function daemon(): HubDaemon {
  return {
    pid: 123,
    httpsPort: 50_347,
    httpPort: 50_348,
    csrfToken: 'tok',
    version: '2.37.0',
    path: '/tmp/hub.json',
  };
}

function conversation(id: string): { id: string; annotations: { title: string } } {
  return { id, annotations: { title: id } };
}

function headsOf(...ids: string[]): HubHeads {
  return {
    conversations: ids.map(conversation),
    summaries: Object.fromEntries(ids.map(id => [id, { stepCount: 1 }])),
  };
}

function createFakeContext(opts: FakeHubOptions = {}): { context: HubContext; state: FakeHubState } {
  const state: FakeHubState = {
    heads: opts.heads ?? null,
    steps: new Map(Object.entries(opts.steps ?? {})),
    daemon: opts.daemon ?? null,
    client: null,
    discoverCalls: 0,
    refreshHeadsCalls: 0,
    refreshStepsCalls: [],
    invalidateCalls: [],
    interactions: [],
  };

  const client = {
    handleInteraction: async (cascadeId: string, interaction: HubInteractionPayload) => {
      state.interactions.push({ cascadeId, interaction });
    },
    getConversation: async (id: string) => {
      const listed = state.heads?.conversations.find(row => row.id === id);
      return listed ?? null;
    },
  } as unknown as HubClient;

  if (opts.connected !== false && opts.daemon !== undefined)
    state.client = client;

  const context: HubContext = {
    refreshHeads: async () => {
      state.refreshHeadsCalls++;
      return state.heads;
    },
    refreshSteps: async (cid, refreshOpts) => {
      state.refreshStepsCalls.push({ cid, opts: refreshOpts });
      return state.steps.get(cid) ?? [];
    },
    invalidate: (cid) => {
      state.invalidateCalls.push(cid);
    },
    markMissing: (cid) => {
      state.steps.delete(cid);
    },
    headsSnapshot: () => state.heads,
    stepsSnapshot: cid => state.steps.get(cid) ?? null,
    signal: () => 0,
    knownMissing: () => new Set<string>(),
    health: () => (state.client === null
      ? { ok: false, rootPath: '/hub/offline', error: 'Antigravity Hub is not running' }
      : { ok: true, rootPath: '/hub/daemon' }),
    discover: () => {
      state.discoverCalls++;
      return state.daemon;
    },
    client: () => state.client,
  };

  return { context, state };
}

interface FakeRuntimeState {
  active: string | null;
  pauseCalls: number;
  resumeCalls: number;
  setActive: Array<string | null>;
}

function createFakeRuntime(): { runtime: ContentLiveRuntime; state: FakeRuntimeState } {
  const state: FakeRuntimeState = {
    active: null,
    pauseCalls: 0,
    resumeCalls: 0,
    setActive: [],
  };
  const runtime = {
    getActiveSession: () => state.active,
    setActiveSession: (id: string | null) => {
      state.active = id;
      state.setActive.push(id);
    },
    pauseTicks: () => {
      state.pauseCalls++;
    },
    resumeTicks: () => {
      state.resumeCalls++;
    },
  } as unknown as ContentLiveRuntime;
  return { runtime, state };
}

async function wait(ms: number): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = 1_000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs)
      throw new Error('condition not met before timeout');
    await wait(2);
  }
}

function approvalState(): CursorState {
  const interaction: HubInteraction = {
    transport: 'hub',
    conversationId: 'conv-1',
    trajectoryId: 'traj-1',
    stepIndex: 4,
    kind: 'permission',
  };
  return {
    ...emptyCursorState(),
    pendingApprovals: [{
      id: 'hub:conv-1:traj-1:4',
      description: 'run a command',
      actions: [
        { label: '允许', type: 'approve', selectorPath: 'hub:allow' },
        { label: '拒绝', type: 'reject', selectorPath: 'hub:deny' },
      ],
      interaction,
    }],
  };
}

function questionState(): CursorState {
  const interaction: HubInteraction = {
    transport: 'hub',
    conversationId: 'conv-1',
    trajectoryId: 'traj-ask',
    stepIndex: 3,
    kind: 'ask_question',
  };
  const questionnaire: Questionnaire = {
    composerId: 'conv-1',
    questions: [],
    activeIndex: 0,
    totalLabel: '',
    skipSelectorPath: 'hub:skip',
    continueSelectorPath: 'hub:submit',
    continueDisabled: false,
    interaction,
  };
  return { ...emptyCursorState(), questionnaire };
}

describe('createHubSlot offline', () => {
  it('starts without throwing and reports a disconnected empty state', async () => {
    const { context } = createFakeContext();
    const patches: Array<Partial<CursorState>> = [];
    const connections: boolean[] = [];
    const slot = createHubSlot({
      kind: 'antigravity',
      config: agentConfig(),
      runtime: null,
      context,
      onPatch: patch => patches.push(patch),
      onConnection: connected => connections.push(connected),
    });

    await slot.start();
    assert.equal(slot.stateManager.getCurrentState().connected, false);
    assert.equal(slot.stateManager.getCurrentState().activeComposerId, '');
    assert.deepEqual(slot.stateManager.getCurrentState().pendingApprovals, []);
    assert.equal(slot.runtime, null);
    await slot.stop();
    assert.deepEqual(connections, []);
    assert.deepEqual(patches, []);
  });

  it('exposes no CDP surface', () => {
    const { context } = createFakeContext();
    const slot = createHubSlot({
      kind: 'antigravity',
      config: agentConfig(),
      runtime: null,
      context,
      onPatch: () => {},
    });

    assert.equal(slot.cdp, undefined);
    assert.equal(slot.cdpUrl, undefined);
    assert.equal(slot.extractor, undefined);
    assert.equal(slot.windowMonitor, undefined);
  });
});

describe('createHubSlot online', () => {
  it('feeds one poll into updateWindows + onExtraction and emits patches', async () => {
    const { context, state } = createFakeContext({
      daemon: daemon(),
      heads: headsOf('conv-1'),
      steps: { 'conv-1': [fixtures.userInput] },
    });
    const patches: Array<Partial<CursorState>> = [];
    const connections: boolean[] = [];
    const slot = createHubSlot({
      kind: 'antigravity',
      config: agentConfig(),
      runtime: null,
      context,
      onPatch: patch => patches.push(patch),
      onConnection: connected => connections.push(connected),
    });

    await slot.start();
    await waitFor(() => slot.stateManager.getCurrentState().activeComposerId === 'conv-1');
    slot.stateManager.flush();

    const current = slot.stateManager.getCurrentState();
    assert.equal(state.refreshHeadsCalls, 1);
    assert.equal(current.connected, true);
    assert.equal(current.activeComposerId, 'conv-1');
    // Poller windows must survive onExtraction (which preserves StateManager windows).
    assert.equal(current.windows.length, 1);
    assert.equal(current.windows[0].id, 'hub');
    assert.equal(current.activeWindowId, 'hub');
    assert.deepEqual(connections, [true]);
    assert.ok(patches.some(patch => patch.activeComposerId === 'conv-1'));
    assert.ok(patches.some(patch => patch.windows?.[0]?.id === 'hub'));

    await slot.stop();
  });

  it('mirrors a poller activeComposerId change into the runtime', async () => {
    const { context, state } = createFakeContext({
      daemon: daemon(),
      heads: headsOf('conv-1'),
      steps: { 'conv-1': [fixtures.userInput], 'conv-2': [fixtures.userInput] },
    });
    const { runtime, state: runtimeState } = createFakeRuntime();
    const slot = createHubSlot({
      kind: 'antigravity',
      config: agentConfig(),
      runtime,
      context,
      onPatch: () => {},
    });

    await slot.start();
    await waitFor(() => slot.stateManager.getCurrentState().activeComposerId === 'conv-1');

    state.heads = headsOf('conv-2');
    await slot.refreshState();

    assert.equal(slot.stateManager.getCurrentState().activeComposerId, 'conv-2');
    // The poller reads runtime.getActiveSession() first; without this mirror the
    // next tick would fall back to the stale session the runtime still remembers.
    assert.ok(runtimeState.setActive.includes('conv-2'));
    assert.equal(runtimeState.active, 'conv-2');

    await slot.stop();
  });

  it('pauses the poller and runtime ticks, then resumes both', async () => {
    const { context, state } = createFakeContext({
      daemon: daemon(),
      heads: headsOf('conv-1'),
      steps: { 'conv-1': [fixtures.userInput] },
    });
    const { runtime, state: runtimeState } = createFakeRuntime();
    const slot = createHubSlot({
      kind: 'antigravity',
      config: agentConfig(),
      pollIntervalMs: 5,
      runtime,
      context,
      onPatch: () => {},
    });

    await slot.start();
    await waitFor(() => state.refreshHeadsCalls >= 1);
    await wait(30);
    slot.pauseLive();
    assert.equal(runtimeState.pauseCalls, 1);

    const pausedAt = state.refreshHeadsCalls;
    await wait(40);
    assert.equal(state.refreshHeadsCalls, pausedAt);

    slot.resumeLive();
    assert.equal(runtimeState.resumeCalls, 1);
    await waitFor(() => state.refreshHeadsCalls > pausedAt);
    await slot.stop();
  });

  it('answers waitUntilReady from the Hub client, not from an active session', async () => {
    const online = createFakeContext({ daemon: daemon(), heads: headsOf('conv-1') });
    const onlineSlot = createHubSlot({
      kind: 'antigravity',
      config: agentConfig(),
      runtime: null,
      context: online.context,
      onPatch: () => {},
    });
    assert.equal(await onlineSlot.waitUntilReady(), true);

    const offline = createFakeContext();
    const offlineSlot = createHubSlot({
      kind: 'antigravity',
      config: agentConfig(),
      runtime: null,
      context: offline.context,
      onPatch: () => {},
    });
    assert.equal(await offlineSlot.waitUntilReady(), false);
  });

  it('refreshState polls immediately and flushes the state patch', async () => {
    const { context, state } = createFakeContext({
      daemon: daemon(),
      heads: headsOf('conv-1'),
      steps: { 'conv-1': [fixtures.userInput] },
    });
    const patches: Array<Partial<CursorState>> = [];
    const slot = createHubSlot({
      kind: 'antigravity',
      config: agentConfig(),
      runtime: null,
      context,
      onPatch: patch => patches.push(patch),
    });

    await slot.start();
    await waitFor(() => state.refreshHeadsCalls === 1);

    state.heads = headsOf('conv-2');
    state.steps.set('conv-2', [fixtures.userInput]);
    await slot.refreshState();

    assert.ok(state.refreshHeadsCalls >= 2);
    assert.equal(slot.stateManager.getCurrentState().activeComposerId, 'conv-2');
    assert.ok(patches.some(patch => patch.activeComposerId === 'conv-2'));

    await slot.stop();
  });

  it('resolves a pending approval through the slot executor', async () => {
    const { context, state } = createFakeContext({
      daemon: daemon(),
      heads: headsOf('conv-1'),
      steps: { 'conv-1': [fixtures.permissionWaiting] },
    });
    const slot = createHubSlot({
      kind: 'antigravity',
      config: agentConfig(),
      runtime: null,
      context,
      onPatch: () => {},
    });

    await slot.start();
    await slot.refreshState();

    const approval = slot.stateManager.getCurrentState().pendingApprovals[0];
    assert.equal(approval.id, 'hub:conv-1:traj-permission:4');

    const executor = slot.executor as unknown as HubExecutor;
    const result = await executor.clickApproval('cmd-1', 'hub:allow', { approvalId: approval.id });

    assert.deepEqual(result, { commandId: 'cmd-1', ok: true });
    assert.deepEqual(state.interactions, [{
      cascadeId: 'conv-1',
      interaction: { trajectoryId: 'traj-permission', stepIndex: 4, permission: { allow: true } },
    }]);

    await slot.stop();
  });
});

describe('resolveHubInteraction', () => {
  it('matches a pending approval by its real id only', () => {
    const state = approvalState();
    const interaction = state.pendingApprovals[0].interaction;

    assert.deepEqual(resolveHubInteraction(state, 'hub:conv-1:traj-1:4'), interaction);
    // Action tokens are shared by every approval (hub:allow / hub:deny): matching
    // by selectorPath would answer whichever approval happens to be first.
    assert.equal(resolveHubInteraction(state, 'hub:allow'), undefined);
    assert.equal(resolveHubInteraction(state, 'hub:deny'), undefined);
    assert.equal(resolveHubInteraction(state, 'hub:conv-1:traj-1:5'), undefined);
  });

  it('does not treat submission tokens or an empty id as a questionnaire', () => {
    const state = questionState();

    assert.equal(resolveHubInteraction(state, 'hub:submit'), undefined);
    assert.equal(resolveHubInteraction(state, 'hub:skip'), undefined);
    assert.equal(resolveHubInteraction(state, ''), undefined);
  });

  it('returns undefined when nothing matches', () => {
    assert.equal(resolveHubInteraction(emptyCursorState(), 'hub:conv-1:traj-1:4'), undefined);
    assert.equal(resolveHubInteraction(emptyCursorState(), ''), undefined);
    assert.equal(resolveHubInteraction(approvalState(), 'unknown'), undefined);
  });
});

describe('createHubSlot stop', () => {
  it('clears the connection monitor and stops the poll timer', async () => {
    const originalSetInterval = globalThis.setInterval;
    const originalClearInterval = globalThis.clearInterval;
    const timers: Array<{ tick: () => void; cleared: boolean }> = [];
    globalThis.setInterval = ((tick: () => void) => {
      const timer = {
        tick,
        cleared: false,
        unref: () => {},
        ref: () => {},
        hasRef: () => true,
      };
      timers.push(timer);
      return timer as unknown as NodeJS.Timeout;
    }) as unknown as typeof setInterval;
    globalThis.clearInterval = ((handle: NodeJS.Timeout) => {
      const timer = timers.find(entry => entry === handle);
      if (timer !== undefined)
        timer.cleared = true;
    }) as typeof clearInterval;

    try {
      const { context, state } = createFakeContext({
        daemon: daemon(),
        heads: headsOf('conv-1'),
        steps: { 'conv-1': [fixtures.userInput] },
      });
      const slot = createHubSlot({
        kind: 'antigravity',
        config: agentConfig(),
        pollIntervalMs: 5,
        runtime: null,
        context,
        onPatch: () => {},
      });

      await slot.start();
      assert.equal(timers.length, 1);
      assert.equal(state.discoverCalls, 1);

      timers[0].tick();
      assert.equal(state.discoverCalls, 2);

      await waitFor(() => state.refreshHeadsCalls >= 1);
      await slot.stop();
      assert.equal(timers[0].cleared, true);

      const polledAtStop = state.refreshHeadsCalls;
      await wait(40);
      assert.equal(state.refreshHeadsCalls, polledAtStop);
      assert.equal(state.discoverCalls, 2);
    }
    finally {
      globalThis.setInterval = originalSetInterval;
      globalThis.clearInterval = originalClearInterval;
    }
  });

  it('does not re-emit connection changes or reset extractorStatus on steady-state 5s connection checks', async () => {
    const originalSetInterval = globalThis.setInterval;
    const originalClearInterval = globalThis.clearInterval;
    const timers: Array<{ tick: () => void; cleared: boolean }> = [];
    globalThis.setInterval = ((tick: () => void) => {
      const timer = { tick, cleared: false, unref: () => {}, ref: () => {}, hasRef: () => true };
      timers.push(timer);
      return timer as unknown as NodeJS.Timeout;
    }) as unknown as typeof setInterval;
    globalThis.clearInterval = ((handle: NodeJS.Timeout) => {
      const timer = timers.find(entry => entry === handle);
      if (timer !== undefined)
        timer.cleared = true;
    }) as typeof clearInterval;

    try {
      const { context } = createFakeContext({
        daemon: daemon(),
        heads: headsOf('conv-1'),
        steps: { 'conv-1': [fixtures.userInput] },
      });
      const patches: Array<Partial<CursorState>> = [];
      const connections: boolean[] = [];
      const slot = createHubSlot({
        kind: 'antigravity',
        config: agentConfig(),
        runtime: null,
        context,
        onPatch: patch => patches.push(patch),
        onConnection: connected => connections.push(connected),
      });

      await slot.start();
      await waitFor(() => slot.stateManager.getCurrentState().extractorStatus === 'ok');
      slot.stateManager.flush();

      const patchCountAfterReady = patches.length;
      assert.deepEqual(connections, [true]);

      // Simulate multiple 5s connection checks while still connected.
      timers[0].tick();
      timers[0].tick();
      timers[0].tick();
      slot.stateManager.flush();

      assert.deepEqual(connections, [true]);
      assert.equal(patches.length, patchCountAfterReady);
      assert.equal(slot.stateManager.getCurrentState().extractorStatus, 'ok');
      await slot.stop();
    }
    finally {
      globalThis.setInterval = originalSetInterval;
      globalThis.clearInterval = originalClearInterval;
    }
  });

  it('marks slot stale and then disconnected after repeated heads failures, clears ghost tabs at 0 sessions, and loads steps via ensureSessionSteps without hijacking activeComposerId', async () => {
    const { context, state } = createFakeContext({
      daemon: daemon(),
      heads: headsOf('conv-1'),
      steps: { 'conv-1': [fixtures.userInput], 'conv-2': [fixtures.userInput] },
    });
    const connections: boolean[] = [];
    const slot = createHubSlot({
      kind: 'antigravity',
      config: agentConfig(),
      runtime: null,
      context,
      onPatch: () => {},
      onConnection: c => connections.push(c),
    });

    await slot.start();
    await waitFor(() => slot.stateManager.getCurrentState().activeComposerId === 'conv-1');

    // ensureSessionSteps reads conv-2 without changing activeComposerId.
    assert.equal(await slot.ensureSessionSteps?.('conv-2'), 'ok');
    assert.equal(slot.stateManager.getCurrentState().activeComposerId, 'conv-1');

    // Deleting the last conversation must clear windows[0].chatTabs to [] (no ghost tabs).
    state.heads = { conversations: [], summaries: {} };
    await slot.refreshState();
    assert.deepEqual(slot.stateManager.getCurrentState().windows[0]?.chatTabs, []);

    // Repeated heads failures transition extractorStatus -> stale and connected -> false.
    state.heads = null;
    await slot.refreshState();
    assert.equal(slot.stateManager.getCurrentState().extractorStatus, 'stale');
    assert.equal(slot.stateManager.getCurrentState().connected, true);
    await slot.refreshState();
    await slot.refreshState();
    assert.equal(slot.stateManager.getCurrentState().connected, false);
    assert.deepEqual(connections, [true, false]);

    // Heads recovering restores connected: true.
    state.heads = headsOf('conv-1');
    await slot.refreshState();
    assert.equal(slot.stateManager.getCurrentState().connected, true);
    assert.deepEqual(connections, [true, false, true]);

    await slot.stop();
  });

  it('rejects partial multi-question answers via slot executor', async () => {
    const { context, state } = createFakeContext({
      daemon: daemon(),
      heads: headsOf('conv-multi'),
      steps: { 'conv-multi': [fixtures.multiAskQuestion] },
    });
    const slot = createHubSlot({
      kind: 'antigravity',
      config: agentConfig(),
      runtime: null,
      context,
      onPatch: () => {},
    });

    await slot.start();
    await slot.refreshState();

    const questionnaire = slot.stateManager.getCurrentState().questionnaire;
    assert.ok(questionnaire?.interaction);
    assert.equal(questionnaire.questions.length, 2);

    const executor = slot.executor as unknown as HubExecutor;
    const partial = await executor.clickAction('cmd-partial', 'hub:submit', '提交', {
      interaction: questionnaire.interaction,
      answers: [{ question: questionnaire.questions[0].text, selectedOptionIds: ['1'], isMultiSelect: false }],
    });
    assert.equal(partial.ok, false);
    assert.equal(state.interactions.length, 0);

    await slot.stop();
  });

  it('tracks the active project windowId in StateManager when conversations belong to projects', async () => {
    const { context, state } = createFakeContext({
      daemon: daemon(),
      heads: {
        conversations: [
          { id: 'c-proj', annotations: { title: 'In Project' }, metadata: { projectId: 'proj-alpha' }, state: { runState: 'RUN_STATE_IDLE' } },
        ],
        summaries: {
          'c-proj': { status: 'CASCADE_RUN_STATUS_IDLE', stepCount: 1, workspaces: [{ workspaceFolderAbsoluteUri: 'file:///Users/dev/lifeline' }] },
        },
      },
      steps: { 'c-proj': [fixtures.userInput] },
    });
    const slot = createHubSlot({
      kind: 'antigravity',
      config: agentConfig(),
      runtime: null,
      context,
      onPatch: () => {},
    });

    await slot.start();
    await slot.refreshState();

    const current = slot.stateManager.getCurrentState();
    assert.equal(current.activeWindowId, 'hub:project:proj-alpha');
    assert.equal(current.windows.length, 1);
    assert.equal(current.windows[0].id, 'hub:project:proj-alpha');
    assert.equal(current.windows[0].title, 'lifeline');
    assert.equal(current.windows[0].workspacePath, '/Users/dev/lifeline');

    // ensureSessionSteps forwards { full: true } for on-demand backfill.
    assert.equal(await slot.ensureSessionSteps?.('c-proj', { full: true }), 'ok');
    assert.deepEqual(
      state.refreshStepsCalls.at(-1),
      { cid: 'c-proj', opts: { full: true } },
    );

    await slot.stop();
  });

  it('shares HubControls between poller and executor and emits permission patches when inherited flips with the same label', async () => {
    const controls = new HubControls();
    const { context, state } = createFakeContext({
      daemon: daemon(),
      heads: {
        conversations: [{ id: 'c1', annotations: { title: 'Chat' }, state: { runState: 'RUN_STATE_IDLE' } }],
        summaries: {
          c1: {
            stepCount: 1,
            status: 'CASCADE_RUN_STATUS_IDLE',
            annotations: { permissionPreset: 'AGENT_PERMISSION_PRESET_AUTO' },
          },
        },
      },
      steps: { c1: [fixtures.userInput] },
    });
    context.controls = controls;
    const clientMock = {
      getConversation: async () => null,
      getCascadeModelConfigData: async () => ({
        clientModelConfigs: [
          { label: 'Gemini 4 Neon (High)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M532' } },
          { label: 'Gemini 4 Neon (XHigh)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M535' } },
        ],
        defaultOverrideModelConfig: { modelOrAlias: { model: 'MODEL_PLACEHOLDER_M532' } },
        groupedModels: {
          'gemini-4-neon': {
            displayName: 'Gemini 4 Neon',
            supportedThinkingLevels: [
              { thinkingSuffix: 'high', thinkingDisplayName: 'High' },
              { thinkingSuffix: 'xhigh', thinkingDisplayName: 'Extra High' },
            ],
          },
        },
      }),
      getPermissionSettings: async () => ({ globalPreset: 'AGENT_PERMISSION_PRESET_AUTO' }),
      updateConversationAnnotations: async () => {
        state.heads = {
          conversations: [{ id: 'c1', annotations: { title: 'Chat' }, state: { runState: 'RUN_STATE_IDLE' } }],
          summaries: { c1: { stepCount: 1, status: 'CASCADE_RUN_STATUS_IDLE', annotations: {} } },
        };
      },
    } as unknown as HubClient;
    state.client = clientMock;

    const patches: Array<Partial<CursorState>> = [];
    const slot = createHubSlot({
      kind: 'antigravity',
      config: agentConfig(),
      runtime: null,
      context,
      onPatch: patch => patches.push(patch),
    });

    await slot.start();
    await new Promise(resolve => setTimeout(resolve, 15));
    await slot.refreshState();

    // Before setModel: default model and explicit Auto override (inherited: false).
    assert.equal(slot.stateManager.getCurrentState().model.currentId, 'MODEL_PLACEHOLDER_M532');
    assert.equal(slot.stateManager.getCurrentState().permission?.current, 'Auto');
    assert.equal(slot.stateManager.getCurrentState().permission?.inherited, false);

    // Executor setModel updates shared controls; refreshState pushes the new model through StateManager.
    const modelRes = await slot.executor.setModel('m1', 'MODEL_PLACEHOLDER_M535');
    assert.equal(modelRes.ok, true);
    await slot.refreshState();
    assert.deepEqual(slot.stateManager.getCurrentState().model, {
      current: 'Gemini 4 Neon Extra High',
      currentId: 'MODEL_PLACEHOLDER_M535',
    });

    // Clearing Auto override -> Auto (inherited: true) keeps the same `current` label ('Auto')
    // but must still emit a state:patch from StateManager!
    patches.length = 0;
    const permRes = await slot.executor.setPermissionMode('p1', 'inherit');
    assert.equal(permRes.ok, true);
    await slot.refreshState();
    assert.equal(slot.stateManager.getCurrentState().permission?.inherited, true);
    assert.ok(patches.some(p => p.permission?.inherited === true));

    await slot.stop();
  });
});

describe('createHubSlot connection recovery', () => {
  it('gives an HTTP-only daemon a clean connection slate when httpPort changes', async () => {
    const originalSetInterval = globalThis.setInterval;
    const originalClearInterval = globalThis.clearInterval;
    const timers: Array<{ tick: () => void }> = [];
    globalThis.setInterval = ((tick: () => void) => {
      const timer = { tick, unref: () => {}, ref: () => {}, hasRef: () => true };
      timers.push(timer);
      return timer as unknown as NodeJS.Timeout;
    }) as unknown as typeof setInterval;
    globalThis.clearInterval = (() => {}) as typeof clearInterval;

    try {
      const { context, state } = createFakeContext({
        daemon: { ...daemon(), httpsPort: 0, httpPort: 65_311 },
        heads: headsOf('conv-1'),
        steps: { 'conv-1': [fixtures.userInput] },
      });
      const slot = createHubSlot({
        kind: 'antigravity',
        config: agentConfig(),
        runtime: null,
        context,
        onPatch: () => {},
      });

      await slot.start();
      await waitFor(() => slot.stateManager.getCurrentState().connected === true);

      // Drive the slot offline via 3 consecutive heads failures.
      state.heads = null;
      await slot.refreshState();
      await slot.refreshState();
      await slot.refreshState();
      assert.equal(slot.stateManager.getCurrentState().connected, false);

      // Rotate httpPort on the HTTP-only daemon; the 5s connection check must clear apiDown.
      state.daemon = { ...daemon(), httpsPort: 0, httpPort: 65_400 };
      timers[0].tick();
      assert.equal(slot.stateManager.getCurrentState().connected, true);

      await slot.stop();
    }
    finally {
      globalThis.setInterval = originalSetInterval;
      globalThis.clearInterval = originalClearInterval;
    }
  });
});
