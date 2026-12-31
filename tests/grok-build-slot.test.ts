import type { ContentLiveRuntime } from '../packages/agent/src/content-runtime.js';
import type {
  GrokBuildAttachEvent,
  GrokBuildClient,
  GrokBuildDaemonInfo,
  GrokBuildGetBlobsResponse,
  GrokBuildListModelsResponse,
  GrokBuildPendingInteraction,
  GrokBuildRequestedModel,
  GrokBuildRespondInteractionResponse,
  GrokBuildSendResponse,
  GrokBuildSessionSummary,
  GrokBuildWatchInteractionsEvent,
  GrokBuildWatchSessionsEvent,
  StreamHandle,
  StreamHandlers,
} from '../packages/agent/src/drivers/grok-build/client.js';
import type { GrokBuildClientLike } from '../packages/agent/src/drivers/grok-build/context.js';
import type { GrokBuildDaemon } from '../packages/agent/src/drivers/grok-build/discovery.js';
import type { AgentConfig, CursorState } from '../packages/agent/src/types.js';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { GrokBuildContext } from '../packages/agent/src/drivers/grok-build/context.js';
import { workspaceWindowId } from '../packages/agent/src/drivers/grok-build/executor.js';
import { createGrokBuildSlot } from '../packages/agent/src/drivers/grok-build/slot.js';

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

function makeDaemon(pid = 5150): GrokBuildDaemon {
  return {
    pid,
    cursorVersion: '3.35.11',
    startTime: 'Tue Dec 22 02:37:30 2026',
    endpoint: { kind: 'unix', path: '/tmp/.grok/agent-host-daemon/daemon.sock' },
    rootPath: '/tmp/.grok/agent-host-daemon',
  };
}

interface ControlledStream<T> {
  closed: boolean;
  handlers: StreamHandlers<T>;
}

class FakeSlotClient implements GrokBuildClientLike {
  readonly daemon = makeDaemon();
  closed = false;
  sessions: GrokBuildSessionSummary[] = [];
  models: GrokBuildListModelsResponse = {
    defaultModelId: 'auto-smart',
    models: [
      { modelId: 'auto-smart', displayName: 'Auto' },
      { modelId: 'grok-4.7', displayName: 'Grok 4.7' },
    ],
  };

  readonly watchStreams: Array<ControlledStream<GrokBuildWatchSessionsEvent>> = [];
  readonly attachStreams: Array<{ sessionId: string; stream: ControlledStream<GrokBuildAttachEvent> }> = [];
  readonly interactionStreams: Array<{ sessionId: string; stream: ControlledStream<GrokBuildWatchInteractionsEvent> }> = [];
  respondResponse: GrokBuildRespondInteractionResponse = { status: 'AGENT_HOST_INTERACTION_RESPONSE_STATUS_ACCEPTED' };
  sendResponse: GrokBuildSendResponse = { turnId: 'turn-1', deliveredAs: 'AGENT_HOST_SEND_DELIVERY_NOW' };
  createCalls: Array<{ sessionId: string; workspacePaths?: string[] }> = [];
  setTitleCalls: Array<{ sessionId: string; title: string }> = [];
  sendCalls: Array<{ sessionId: string; text: string }> = [];
  sentRequestedModels: Array<GrokBuildRequestedModel | undefined> = [];
  respondCalls: Array<Record<string, unknown>> = [];

  currentDaemon(): GrokBuildDaemon {
    return this.daemon;
  }

  async getDaemonInfo(): Promise<GrokBuildDaemonInfo> {
    return { daemonVersion: '3.35.11', processPid: this.daemon.pid };
  }

  async listSessions(): Promise<GrokBuildSessionSummary[]> {
    return [...this.sessions];
  }

  async listModels(): Promise<GrokBuildListModelsResponse> {
    return this.models;
  }

  async getSessionBlobs(): Promise<GrokBuildGetBlobsResponse> {
    return { blobs: [] };
  }

  async createSession(sessionId: string, workspacePaths?: string[]): Promise<void> {
    this.createCalls.push({ sessionId, ...(workspacePaths !== undefined ? { workspacePaths } : {}) });
  }

  async pushSessionPermissions(): Promise<{ accepted?: boolean }> {
    return { accepted: true };
  }

  async setSessionTitle(sessionId: string, title: string): Promise<void> {
    this.setTitleCalls.push({ sessionId, title });
  }

  async sendMessage(req: { sessionId: string; text: string; requestedModel?: GrokBuildRequestedModel }): Promise<GrokBuildSendResponse> {
    this.sendCalls.push({ sessionId: req.sessionId, text: req.text });
    this.sentRequestedModels.push(req.requestedModel);
    return this.sendResponse;
  }

  async sendAction(req: { sessionId: string; text: string; requestedModel?: GrokBuildRequestedModel }): Promise<GrokBuildSendResponse> {
    this.sendCalls.push({ sessionId: req.sessionId, text: req.text });
    this.sentRequestedModels.push(req.requestedModel);
    return this.sendResponse;
  }

  async interruptTurn(): Promise<{ interrupted?: boolean }> {
    return { interrupted: true };
  }

  async respondToInteraction(req: Record<string, unknown>): Promise<GrokBuildRespondInteractionResponse> {
    this.respondCalls.push(structuredClone(req));
    return this.respondResponse;
  }

  watchSessions(handlers: StreamHandlers<GrokBuildWatchSessionsEvent>): StreamHandle {
    const stream: ControlledStream<GrokBuildWatchSessionsEvent> = { closed: false, handlers };
    this.watchStreams.push(stream);
    return { close: () => { stream.closed = true; } };
  }

  attachSession(sessionId: string, handlers: StreamHandlers<GrokBuildAttachEvent>): StreamHandle {
    const stream: ControlledStream<GrokBuildAttachEvent> = { closed: false, handlers };
    this.attachStreams.push({ sessionId, stream });
    return { close: () => { stream.closed = true; } };
  }

  watchSessionInteractions(sessionId: string, handlers: StreamHandlers<GrokBuildWatchInteractionsEvent>): StreamHandle {
    const stream: ControlledStream<GrokBuildWatchInteractionsEvent> = { closed: false, handlers };
    this.interactionStreams.push({ sessionId, stream });
    return { close: () => { stream.closed = true; } };
  }

  close(): void {
    this.closed = true;
  }
}

interface FakeRuntimeState {
  active: string | null;
  pauseCalls: number;
  resumeCalls: number;
  setActiveCalls: Array<string | null>;
}

function createFakeRuntime(): { runtime: ContentLiveRuntime; state: FakeRuntimeState } {
  const state: FakeRuntimeState = {
    active: null,
    pauseCalls: 0,
    resumeCalls: 0,
    setActiveCalls: [],
  };
  const runtime = {
    getActiveSession: () => state.active,
    setActiveSession: (id: string | null) => {
      state.active = id;
      state.setActiveCalls.push(id);
    },
    pauseTicks: () => {
      state.pauseCalls += 1;
    },
    resumeTicks: () => {
      state.resumeCalls += 1;
    },
  } as unknown as ContentLiveRuntime;
  return { runtime, state };
}

async function flushMicrotasks(rounds = 10): Promise<void> {
  for (let i = 0; i < rounds; i++)
    await Promise.resolve();
}

describe('createGrokBuildSlot offline & 0-session connected fallback', () => {
  it('starts cleanly when daemon is offline and exposes no CDP surface', async () => {
    const client = new FakeSlotClient();
    const context = new GrokBuildContext({
      discover: () => null,
      createClient: () => client as unknown as GrokBuildClient,
    });
    const patches: Array<Partial<CursorState>> = [];
    const connections: boolean[] = [];

    const slot = createGrokBuildSlot({
      kind: 'antigravity',
      config: agentConfig(),
      runtime: null,
      context,
      onPatch: p => patches.push(p),
      onConnection: c => connections.push(c),
    });

    assert.equal(slot.cdp, undefined);
    assert.equal(slot.cdpUrl, undefined);
    assert.equal(slot.extractor, undefined);
    assert.equal(slot.windowMonitor, undefined);

    await slot.start();
    await flushMicrotasks();

    assert.equal(slot.stateManager.getCurrentState().connected, false);
    assert.equal(await slot.waitUntilReady(), false);
    assert.deepEqual(connections, []);
    assert.deepEqual(patches, []);

    await slot.stop();
  });

  it('emits windows: [{ id: "hub", title: "Grok Build", ... }] and activeWindowId: "hub" on an empty 0-session connected daemon', async () => {
    const client = new FakeSlotClient();
    client.sessions = [];
    const context = new GrokBuildContext({
      discover: () => client.daemon,
      createClient: () => client as unknown as GrokBuildClient,
    });
    const patches: Array<Partial<CursorState>> = [];
    const connections: boolean[] = [];

    const slot = createGrokBuildSlot({
      kind: 'antigravity',
      config: agentConfig(),
      runtime: null,
      context,
      onPatch: p => patches.push(p),
      onConnection: c => connections.push(c),
    });

    await slot.start();
    await flushMicrotasks();
    slot.stateManager.flush();

    const state = slot.stateManager.getCurrentState();
    assert.equal(state.connected, true);
    assert.equal(await slot.waitUntilReady(), true);
    assert.equal(state.activeWindowId, 'hub');
    assert.deepEqual(state.windows, [
      { id: 'hub', title: 'Grok Build', url: '', kind: 'project', chatTabs: [] },
    ]);
    assert.equal(state.activeComposerId, '');
    assert.equal(state.inputAvailable, true);
    assert.equal(state.agentActivityText, null);
    assert.equal(state.permission, null);
    assert.equal(state.mode.current, 'Agent');
    assert.equal(state.mode.currentId, 'agent');
    assert.deepEqual(state.mode.available.map(m => m.label), ['Agent', 'Plan', 'Ask', 'Debug']);
    assert.deepEqual(connections, [true]);
    assert.ok(patches.some(p => p.windows?.[0]?.title === 'Grok Build'));

    await slot.stop();
  });
});

describe('createGrokBuildSlot virtual windows, subagents, queue & invariants', () => {
  it('clusters sessions into hub:ws:<hash> via resolveBucketTitles, puts ungrouped in hub ("未归属项目"), marks running child subagents, populates composerQueue, and preserves invariants', async () => {
    const wsWork = '/Users/dev/work/app';
    const wsPersonal = '/Users/dev/personal/app';
    const winWork = workspaceWindowId(wsWork);
    const winPersonal = workspaceWindowId(wsPersonal);

    const client = new FakeSlotClient();
    client.sessions = [
      {
        sessionId: 'root-work',
        status: 'IDLE',
        title: 'Work Root',
        updatedAt: '2026-12-22T03:00:00.000Z',
        workspace: { workspacePaths: [wsWork] },
        mode: 'AGENT_MODE_PLAN',
        queuedTurnIds: ['q-1'],
      },
      {
        sessionId: 'child-1',
        status: 'RUNNING',
        title: 'Researcher',
        updatedAt: '2026-12-22T03:01:00.000Z',
        parent: { parentSessionId: 'root-work' },
      },
      {
        sessionId: 'root-personal',
        status: 'IDLE',
        title: 'Personal Chat',
        updatedAt: '2026-12-22T02:00:00.000Z',
        workspace: { workspacePaths: [wsPersonal] },
      },
      {
        sessionId: 'root-ungrouped',
        status: 'IDLE',
        title: 'Scratchpad',
        updatedAt: '2026-12-22T01:00:00.000Z',
      },
    ];

    const context = new GrokBuildContext({
      discover: () => client.daemon,
      createClient: () => client as unknown as GrokBuildClient,
    });
    const { runtime } = createFakeRuntime();
    const slot = createGrokBuildSlot({
      kind: 'antigravity',
      config: agentConfig(),
      runtime,
      context,
      onPatch: () => {},
    });

    await slot.start();
    await flushMicrotasks();

    // Note local text for queued turn so composerQueue carries text + label.
    context.noteQueuedTurn('root-work', 'q-1', 'Next task in queue');
    await slot.refreshState();

    const state = slot.stateManager.getCurrentState();
    assert.equal(state.connected, true);
    assert.equal(state.agentActivityText, null);
    assert.equal(state.permission, null);

    // 3 windows: work/app, personal/app, hub ("未归属项目" at end).
    assert.deepEqual(
      state.windows.map(w => ({ id: w.id, title: w.title })),
      [
        { id: winWork, title: 'work/app' },
        { id: winPersonal, title: 'personal/app' },
        { id: 'hub', title: '未归属项目' },
      ],
    );

    // Child session is excluded from tabs; root-work tab has backgroundRunning & backgroundLabel.
    const workWin = state.windows.find(w => w.id === winWork);
    assert.equal(workWin?.chatTabs?.length, 1);
    const rootTab = workWin?.chatTabs?.[0];
    assert.equal(rootTab?.composerId, 'root-work');
    assert.equal(rootTab?.status, 'generating');
    assert.equal(rootTab?.backgroundRunning, true);
    assert.equal(rootTab?.backgroundLabel, '子 Agent 运行中 · Researcher');

    // root-work is selected as default active (has running subagent), activeWindowId matches its bucket.
    assert.equal(state.activeComposerId, 'root-work');
    assert.equal(state.activeWindowId, winWork);

    // Mode display label is 'Plan' (not raw 'AGENT_MODE_PLAN' or lowercase 'plan').
    assert.equal(state.mode.current, 'Plan');
    assert.equal(state.mode.currentId, 'plan');

    // composerQueue populated from context.queuedTurns().
    assert.deepEqual(state.composerQueue, {
      items: [{ id: 'q-1', text: 'Next task in queue' }],
      queueLabel: '1 Queued',
    });

    // Changing mode via executor updates display label to 'Ask' / 'Debug' / 'Agent'.
    assert.equal((await slot.executor.setMode('m-ask', 'ask')).ok, true);
    assert.equal(slot.stateManager.getCurrentState().mode.current, 'Ask');
    assert.equal((await slot.executor.setMode('m-dbg', 'debug')).ok, true);
    assert.equal(slot.stateManager.getCurrentState().mode.current, 'Debug');

    // Ungrouped-only sessions use explicit 'Grok Build' title (never 'Antigravity Hub').
    client.watchStreams[0].handlers.onMessage({ deleted: 'root-work' });
    client.watchStreams[0].handlers.onMessage({ deleted: 'root-personal' });
    await slot.refreshState();
    const ungroupedOnly = slot.stateManager.getCurrentState();
    assert.equal(ungroupedOnly.windows.length, 1);
    assert.equal(ungroupedOnly.windows[0].id, 'hub');
    assert.equal(ungroupedOnly.windows[0].title, 'Grok Build');

    // Deleting the final session replaces tabs cleanly with empty [] (replaceEmptyTabs: true).
    client.watchStreams[0].handlers.onMessage({ deleted: 'root-ungrouped' });
    await slot.refreshState();
    assert.deepEqual(slot.stateManager.getCurrentState().windows, [
      { id: 'hub', title: 'Grok Build', url: '', kind: 'project', chatTabs: [] },
    ]);

    await slot.stop();
  });

  it('supports rapid newChat(hub:ws:<hash>) -> immediate flush with isDraft:true -> immediate sendMessage (Review Focus #4)', async () => {
    const wsPath = '/Users/dev/alpha';
    const wsWin = workspaceWindowId(wsPath);
    const client = new FakeSlotClient();
    client.sessions = [
      {
        sessionId: 's-old',
        status: 'IDLE',
        title: 'Old',
        updatedAt: '2026-12-22T01:00:00.000Z',
        workspace: { workspacePaths: [wsPath] },
      },
    ];
    const context = new GrokBuildContext({
      discover: () => client.daemon,
      createClient: () => client as unknown as GrokBuildClient,
    });
    const patches: Array<Partial<CursorState>> = [];
    let seq = 1;
    const slot = createGrokBuildSlot({
      kind: 'antigravity',
      config: agentConfig({ debounceMs: 500 }),
      runtime: null,
      context,
      onPatch: p => patches.push(p),
      randomId: () => `new-uuid-${seq++}`,
    });

    await slot.start();
    await flushMicrotasks();
    slot.stateManager.flush();
    patches.length = 0;

    // Even with a 500ms debounce, newChat flushes immediately with composerId + windowId + isDraft: true.
    const res = await slot.executor.newChat('cmd-new', { windowId: wsWin });
    assert.equal(res.ok, true);

    const state = slot.stateManager.getCurrentState();
    assert.equal(state.activeComposerId, 'new-uuid-1');
    assert.equal(state.activeWindowId, wsWin);
    const newTab = state.chatTabs.find(t => t.composerId === 'new-uuid-1');
    assert.ok(newTab, 'expected optimistic new tab immediately in chatTabs');
    assert.equal(newTab.isActive, true);
    assert.equal(newTab.windowId, wsWin);
    assert.equal(newTab.isDraft, true);
    assert.ok(patches.some(p => p.activeComposerId === 'new-uuid-1'), 'expected immediate flush patch');

    // Immediate sendMessage before WatchSessions echoes succeeds against the new session.
    const sendRes = await slot.executor.sendMessage('cmd-send', 'hello draft', { composerId: 'new-uuid-1' });
    assert.equal(sendRes.ok, true);
    assert.deepEqual(client.sendCalls, [{ sessionId: 'new-uuid-1', text: 'hello draft' }]);

    await slot.stop();
  });

  it('newChat sets localActive before optimistic insertion so no intermediate isActive:false / isDraft:false windows patch is emitted', async () => {
    const wsPath = '/Users/dev/alpha';
    const wsWin = workspaceWindowId(wsPath);
    const client = new FakeSlotClient();
    client.sessions = [
      {
        sessionId: 's-old',
        status: 'IDLE',
        title: 'Old',
        updatedAt: '2026-12-22T01:00:00.000Z',
        workspace: { workspacePaths: [wsPath] },
      },
    ];
    const context = new GrokBuildContext({
      discover: () => client.daemon,
      createClient: () => client as unknown as GrokBuildClient,
    });
    const patches: Array<Partial<CursorState>> = [];
    let seq = 1;
    const slot = createGrokBuildSlot({
      kind: 'antigravity',
      config: agentConfig({ debounceMs: 500 }),
      runtime: null,
      context,
      onPatch: p => patches.push(structuredClone(p)),
      randomId: () => `new-uuid-${seq++}`,
    });

    await slot.start();
    await flushMicrotasks();
    slot.stateManager.flush();
    patches.length = 0;

    const res = await slot.executor.newChat('cmd-new', { windowId: wsWin });
    assert.equal(res.ok, true);

    const windowsPatches = patches.filter(p => Array.isArray(p.windows));
    assert.equal(windowsPatches.length, 1, 'expected a single clean windows patch during newChat');

    for (const p of windowsPatches) {
      const win = p.windows!.find(w => w.id === wsWin);
      const tab = win?.chatTabs?.find(t => t.composerId === 'new-uuid-1');
      assert.ok(tab, 'expected new-uuid-1 tab in windows patch');
      assert.equal(tab.isActive, true, 'must never emit intermediate isActive: false');
      assert.equal(tab.isDraft, true, 'must never emit intermediate isDraft: false');
    }

    for (const p of patches) {
      if (!Array.isArray(p.chatTabs))
        continue;
      const tab = p.chatTabs.find(t => t.composerId === 'new-uuid-1');
      if (tab) {
        assert.equal(tab.isActive, true);
        assert.equal(tab.isDraft, true);
      }
    }

    await slot.stop();
  });

  it('handles concurrent approval ALREADY_RESOLVED idempotently via slot executor (Review Focus #5)', async () => {
    const client = new FakeSlotClient();
    client.sessions = [{ sessionId: 's-1', status: 'AWAITING_INPUT', title: 'Approve' }];
    client.respondResponse = { status: 'AGENT_HOST_INTERACTION_RESPONSE_STATUS_ALREADY_RESOLVED' };
    const context = new GrokBuildContext({
      discover: () => client.daemon,
      createClient: () => client as unknown as GrokBuildClient,
    });
    const slot = createGrokBuildSlot({
      kind: 'antigravity',
      config: agentConfig(),
      runtime: null,
      context,
      onPatch: () => {},
    });

    await slot.start();
    await flushMicrotasks();

    const pending: GrokBuildPendingInteraction[] = [
      {
        interactionId: 'int-1',
        sessionId: 's-1',
        execApproval: { operation: { type: 'SHELL', command: 'echo hi' } },
      },
      {
        interactionId: 'int-sw-1',
        sessionId: 's-1',
        interactionQuery: { id: 31, switchModeRequestQuery: { toModeId: 'AGENT_MODE_PLAN' } },
      },
      {
        interactionId: 'int-ask-1',
        sessionId: 's-1',
        interactionQuery: {
          id: 32,
          askQuestionInteractionQuery: {
            args: {
              questions: [{ id: 'q-1', prompt: 'Continue?', options: [{ id: 'yes', label: 'Yes' }] }],
            },
          },
        },
      },
    ];
    client.interactionStreams[0].stream.handlers.onMessage({ snapshot: { interactions: pending } });
    await slot.refreshState();

    const stateBeforeClear = slot.stateManager.getCurrentState();
    const execApproval = stateBeforeClear.pendingApprovals.find(a => a.id === 'int-1');
    const swApproval = stateBeforeClear.pendingApprovals.find(a => a.id === 'int-sw-1');
    const questionnaire = stateBeforeClear.questionnaire;
    assert.ok(execApproval?.interaction);
    assert.ok(swApproval?.interaction);
    assert.ok(questionnaire?.interaction);
    assert.equal(stateBeforeClear.agentStatus, 'waiting_approval');

    // Desktop resolves all 3 first -> WatchSessionInteractions clears pending to [] before remote clicks arrive.
    client.interactionStreams[0].stream.handlers.onMessage({ state: { interactions: [] } });
    await slot.refreshState();
    assert.deepEqual(slot.stateManager.getCurrentState().pendingApprovals, []);
    assert.equal(slot.stateManager.getCurrentState().questionnaire, null);

    const execRes = await slot.executor.clickApproval('cmd-app', 'hub:allow', { interaction: execApproval.interaction });
    assert.deepEqual(execRes, { commandId: 'cmd-app', ok: true });

    const swRes = await slot.executor.clickApproval('cmd-sw', 'hub:allow', { interaction: swApproval.interaction });
    assert.deepEqual(swRes, { commandId: 'cmd-sw', ok: true });

    const askRes = await slot.executor.clickAction('cmd-ask', 'hub:submit', '提交', {
      interaction: questionnaire.interaction,
      answers: [{ question: 'Continue?', selectedOptionIds: ['yes'] }],
    });
    assert.deepEqual(askRes, { commandId: 'cmd-ask', ok: true });

    assert.deepEqual(client.respondCalls, [
      {
        sessionId: 's-1',
        interactionId: 'int-1',
        execApproval: { approved: true, answeredByThePerson: true },
      },
      {
        sessionId: 's-1',
        interactionId: 'int-sw-1',
        interactionResponse: { id: 31, switchModeRequestResponse: { approved: {} } },
      },
      {
        sessionId: 's-1',
        interactionId: 'int-ask-1',
        interactionResponse: {
          id: 32,
          askQuestionInteractionResponse: {
            result: {
              success: {
                answers: [{ questionId: 'q-1', selectedOptionIds: ['yes'], freeformText: '' }],
              },
            },
          },
        },
      },
    ]);

    await slot.stop();
  });
});

describe('createGrokBuildSlot pauseLive, resumeLive & stop', () => {
  it('pauseLive() pauses runtime ticks ONLY without closing daemon streams; stop() calls context.stop()', async () => {
    const client = new FakeSlotClient();
    client.sessions = [{ sessionId: 's-1', status: 'IDLE', title: 'Live' }];
    const context = new GrokBuildContext({
      discover: () => client.daemon,
      createClient: () => client as unknown as GrokBuildClient,
    });
    const { runtime, state: runtimeState } = createFakeRuntime();
    const slot = createGrokBuildSlot({
      kind: 'antigravity',
      config: agentConfig(),
      runtime,
      context,
      onPatch: () => {},
    });

    await slot.start();
    await flushMicrotasks();

    assert.equal(client.watchStreams.length, 1);
    assert.equal(client.attachStreams.length, 1);
    assert.equal(client.interactionStreams.length, 1);

    // pauseLive() MUST pause runtime ticks only and leave all daemon streams open.
    slot.pauseLive();
    assert.equal(runtimeState.pauseCalls, 1);
    assert.equal(client.watchStreams[0].closed, false);
    assert.equal(client.attachStreams[0].stream.closed, false);
    assert.equal(client.interactionStreams[0].stream.closed, false);
    assert.equal(client.closed, false);

    // Streams still deliver live events while paused.
    client.watchStreams[0].handlers.onMessage({
      updated: { sessionId: 's-1', status: 'RUNNING', title: 'Live Updated', runningTurnId: 't-1' },
    });
    assert.equal(context.sessionsSnapshot().find(s => s.sessionId === 's-1')?.title, 'Live Updated');

    slot.resumeLive();
    assert.equal(runtimeState.resumeCalls, 1);

    // stop() calls context.stop() which closes all streams and the HTTP/2 client.
    await slot.stop();
    assert.equal(client.watchStreams[0].closed, true);
    assert.equal(client.attachStreams[0].stream.closed, true);
    assert.equal(client.interactionStreams[0].stream.closed, true);
    assert.equal(client.closed, true);
    assert.equal(context.connected(), false);
  });

  it('tracks live agentStatus (thinking/running_tool/generating) with agentActivityText always null, formats multiple running subagents, and ensures steps without hijacking activeComposerId', async () => {
    const client = new FakeSlotClient();
    client.sessions = [
      { sessionId: 's-1', status: 'IDLE', title: 'Primary', updatedAt: '2026-12-22T02:00:00.000Z' },
      { sessionId: 's-2', status: 'IDLE', title: 'Secondary', updatedAt: '2026-12-22T01:00:00.000Z' },
      { sessionId: 'c-1', status: 'RUNNING', title: 'Worker 1', parent: { parentSessionId: 's-2' } },
      { sessionId: 'c-2', status: 'RUNNING', title: 'Worker 2', parent: { parentSessionId: 's-2' } },
    ];
    let online = true;
    const connections: boolean[] = [];
    const context = new GrokBuildContext({
      discover: () => (online ? client.daemon : null),
      createClient: () => client as unknown as GrokBuildClient,
    });
    const slot = createGrokBuildSlot({
      kind: 'antigravity',
      config: agentConfig(),
      runtime: null,
      context,
      onPatch: () => {},
      onConnection: c => connections.push(c),
    });

    await slot.start();
    await flushMicrotasks();

    // s-2 has 2 running subagents -> selected as default active with plural backgroundLabel.
    assert.equal(slot.stateManager.getCurrentState().activeComposerId, 's-2');
    const s2Tab = slot.stateManager.getCurrentState().chatTabs.find(t => t.composerId === 's-2');
    assert.equal(s2Tab?.backgroundRunning, true);
    assert.equal(s2Tab?.backgroundLabel, '2 个子 Agent 运行中');

    // ensureSessionSteps on s-1 does not hijack activeComposerId (s-2).
    const ensurePromise = slot.ensureSessionSteps?.('s-1');
    const s1Short = client.attachStreams.findLast(s => s.sessionId === 's-1');
    assert.ok(s1Short);
    s1Short.stream.handlers.onMessage({ conversationState: { turns: [] } });
    assert.equal(await ensurePromise, 'ok');
    assert.equal(slot.stateManager.getCurrentState().activeComposerId, 's-2');

    // Live overlay drives thinking -> running_tool -> generating while agentActivityText stays null.
    const s2Attach = client.attachStreams.find(s => s.sessionId === 's-2');
    assert.ok(s2Attach);
    s2Attach.stream.handlers.onMessage({ conversationState: { turns: [] } });
    s2Attach.stream.handlers.onMessage({ turnStarted: { turnId: 't-live' } });
    await slot.refreshState();
    assert.equal(slot.stateManager.getCurrentState().agentStatus, 'thinking');
    assert.equal(slot.stateManager.getCurrentState().agentActivityText, null);

    s2Attach.stream.handlers.onMessage({
      interactionUpdate: { toolCallStarted: { toolCallId: 'tc-1', toolName: 'shell', command: 'ls' } },
    });
    await slot.refreshState();
    assert.equal(slot.stateManager.getCurrentState().agentStatus, 'running_tool');
    assert.equal(slot.stateManager.getCurrentState().agentActivityText, null);

    s2Attach.stream.handlers.onMessage({
      interactionUpdate: {
        toolCallCompleted: { toolCallId: 'tc-1', status: 'completed' },
        textDelta: { delta: 'Done!' },
      },
    });
    await slot.refreshState();
    assert.equal(slot.stateManager.getCurrentState().agentStatus, 'generating');
    assert.equal(slot.stateManager.getCurrentState().agentActivityText, null);
    assert.equal(slot.stateManager.getCurrentState().permission, null);

    // Daemon disconnect transitions connected -> false cleanly.
    online = false;
    context.checkDaemon();
    assert.equal(slot.stateManager.getCurrentState().connected, false);
    assert.deepEqual(connections, [true, false]);

    await slot.stop();
  });

  it('displays Desktop default model on unset/new drafts and updates when Desktop default changes', async () => {
    const client = new FakeSlotClient();
    client.models = {
      defaultModelId: 'auto-smart',
      models: [
        {
          modelId: 'auto-smart',
          displayName: 'Auto',
          parameters: [
            {
              id: 'optimize_for',
              options: [
                { value: 'intelligence', displayName: 'Intelligence' },
                { value: 'balanced', displayName: 'Balance' },
              ],
            },
          ],
          variants: [
            { parameters: [{ id: 'optimize_for', value: 'intelligence' }] },
            { parameters: [{ id: 'optimize_for', value: 'balanced' }], isDefaultNonMax: true },
          ],
        },
        {
          modelId: 'grok-4.7',
          displayName: 'Grok 4.7',
          parameters: [
            {
              id: 'reasoning_effort',
              options: [
                { value: 'high', displayName: 'High' },
                { value: 'xhigh', displayName: 'Extra High' },
              ],
            },
          ],
          variants: [
            { parameters: [{ id: 'reasoning_effort', value: 'high' }], isDefaultNonMax: true },
            { parameters: [{ id: 'reasoning_effort', value: 'xhigh' }], isMaxMode: true },
          ],
        },
      ],
    };
    client.sessions = [
      {
        sessionId: 's-unset',
        status: 'IDLE',
        title: 'Untitled',
        updatedAt: '2026-12-22T12:00:00.000Z',
        workspace: { workspacePaths: ['/Users/dev/lifeline'] },
      },
    ];

    let nowMs = 1_700_000_000_000;
    let desktopDefault: { modelId: string; maxMode?: boolean; parameters?: Array<{ id: string; value: string }> } | null = {
      modelId: 'grok-4.7',
      maxMode: true,
      parameters: [{ id: 'reasoning_effort', value: 'xhigh' }],
    };

    const context = new GrokBuildContext({
      discover: () => client.daemon,
      createClient: () => client as unknown as GrokBuildClient,
      now: () => nowMs,
      readDesktopDefaultModel: () => desktopDefault,
      desktopDefaultModelTtlMs: 5_000,
    });
    const slot = createGrokBuildSlot({
      kind: 'grok-build',
      config: agentConfig(),
      runtime: null,
      context,
      onPatch: () => {},
      onConnection: () => {},
    });

    await slot.start();
    await flushMicrotasks();

    assert.deepEqual(slot.stateManager.getCurrentState().model, {
      current: 'Grok 4.7 Extra High',
      currentId: 'grok-4.7::reasoning_effort=xhigh',
    });

    // When Desktop default switches and TTL elapses, next checkDaemon() refreshes the displayed model.
    desktopDefault = null;
    nowMs += 6_000;
    context.checkDaemon();
    await slot.refreshState();

    assert.deepEqual(slot.stateManager.getCurrentState().model, {
      current: 'Auto Balance',
      currentId: 'auto-smart::optimize_for=balanced',
    });

    await slot.stop();
  });

  it('reconciles Web model selection when Desktop sends a turn with a different model and preserves Desktop model on subsequent Web sends', async () => {
    const client = new FakeSlotClient();
    client.models = {
      defaultModelId: 'auto-smart',
      models: [
        {
          modelId: 'grok-4.7',
          displayName: 'Grok 4.7',
          parameters: [
            {
              id: 'reasoning_effort',
              options: [
                { value: 'low', displayName: 'Low' },
                { value: 'xhigh', displayName: 'Extra High' },
              ],
            },
          ],
          variants: [
            { parameters: [{ id: 'reasoning_effort', value: 'low' }], isDefaultNonMax: true },
            { parameters: [{ id: 'reasoning_effort', value: 'xhigh' }], isMaxMode: true },
          ],
        },
      ],
    };
    client.sessions = [
      {
        sessionId: 's-sync',
        status: 'IDLE',
        title: 'Sync Session',
        updatedAt: '2026-12-22T12:00:00.000Z',
        workspace: { workspacePaths: ['/Users/dev/lifeline'] },
        requestedModel: {
          modelId: 'grok-4.7',
          maxMode: true,
          parameters: [{ id: 'reasoning_effort', value: 'xhigh' }],
        },
      },
    ];

    const context = new GrokBuildContext({
      discover: () => client.daemon,
      createClient: () => client as unknown as GrokBuildClient,
    });
    const slot = createGrokBuildSlot({
      kind: 'grok-build',
      config: agentConfig(),
      runtime: null,
      context,
      onPatch: () => {},
      onConnection: () => {},
    });

    await slot.start();
    await flushMicrotasks();

    // 1. Web switches s-sync to Grok 4.7 Low and sends a message.
    const setRes = await slot.executor.setModel('cmd-set', 'grok-4.7::reasoning_effort=low');
    assert.equal(setRes.ok, true);
    assert.deepEqual(slot.stateManager.getCurrentState().model, {
      current: 'Grok 4.7 Low',
      currentId: 'grok-4.7::reasoning_effort=low',
    });

    const send1 = await slot.executor.sendMessage('cmd-send-1', 'from web');
    assert.equal(send1.ok, true);
    assert.equal(client.sentRequestedModels.at(-1)?.parameters?.[0]?.value, 'low');

    // Daemon echoes our Low turn via WatchSessions -> clears sticky selection while keeping Low displayed.
    client.watchStreams[0].handlers.onMessage({
      updated: {
        sessionId: 's-sync',
        status: 'IDLE',
        title: 'Sync Session',
        updatedAt: '2026-12-22T12:01:00.000Z',
        workspace: { workspacePaths: ['/Users/dev/lifeline'] },
        requestedModel: {
          modelId: 'grok-4.7',
          parameters: [{ id: 'reasoning_effort', value: 'low' }],
        },
      },
    });
    await slot.refreshState();
    assert.deepEqual(slot.stateManager.getCurrentState().model, {
      current: 'Grok 4.7 Low',
      currentId: 'grok-4.7::reasoning_effort=low',
    });

    // 2. Desktop sends a turn on s-sync with Grok 4.7 Extra High -> Web immediately displays Extra High.
    client.watchStreams[0].handlers.onMessage({
      updated: {
        sessionId: 's-sync',
        status: 'IDLE',
        title: 'Sync Session',
        updatedAt: '2026-12-22T12:02:00.000Z',
        workspace: { workspacePaths: ['/Users/dev/lifeline'] },
        requestedModel: {
          modelId: 'grok-4.7',
          maxMode: true,
          parameters: [{ id: 'reasoning_effort', value: 'xhigh' }],
        },
      },
    });
    await slot.refreshState();
    assert.deepEqual(slot.stateManager.getCurrentState().model, {
      current: 'Grok 4.7 Extra High',
      currentId: 'grok-4.7::reasoning_effort=xhigh',
    });

    // 3. Subsequent Web send preserves Desktop's Extra High (never reverts back to stale Low).
    const send2 = await slot.executor.sendMessage('cmd-send-2', 'followup from web');
    assert.equal(send2.ok, true);
    assert.equal(client.sentRequestedModels.at(-1)?.maxMode, true);
    assert.equal(client.sentRequestedModels.at(-1)?.parameters?.[0]?.value, 'xhigh');

    // 4. Untitled new draft displays 新建智能体 and auto-sets title on first message.
    const nc = await slot.executor.newChat('cmd-nc');
    assert.equal(nc.ok, true);
    const draftId = (nc.data as { sessionId: string }).sessionId;
    const draftTab = slot.stateManager.getCurrentState().chatTabs.find(t => t.composerId === draftId);
    assert.equal(draftTab?.title, '新建智能体');

    const sendDraft = await slot.executor.sendMessage('cmd-send-draft', '测试标题同步');
    assert.equal(sendDraft.ok, true);
    assert.deepEqual(client.setTitleCalls.at(-1), { sessionId: draftId, title: '测试标题同步' });

    await slot.stop();
  });
});
