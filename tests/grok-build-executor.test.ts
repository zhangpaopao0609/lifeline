import type {
  GrokBuildAttachEvent,
  GrokBuildClient,
  GrokBuildDaemonInfo,
  GrokBuildGetBlobsResponse,
  GrokBuildListModelsResponse,
  GrokBuildPendingInteraction,
  GrokBuildPushSessionPermissionsResponse,
  GrokBuildRequestContextDecoration,
  GrokBuildRequestedModel,
  GrokBuildRespondInteractionResponse,
  GrokBuildSendResponse,
  GrokBuildSessionPermissions,
  GrokBuildSessionSummary,
  GrokBuildWatchInteractionsEvent,
  GrokBuildWatchSessionsEvent,
  StreamHandle,
  StreamHandlers,
} from '../packages/agent/src/drivers/grok-build/client.js';
import type { GrokBuildClientLike } from '../packages/agent/src/drivers/grok-build/context.js';
import type { GrokBuildDaemon } from '../packages/agent/src/drivers/grok-build/discovery.js';
import type { HubInteraction, ModelOptionsData, QuestionAnswer } from '../packages/protocol/src/index.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import {
  GrokBuildAuthError,
  GrokBuildNotFoundError,
} from '../packages/agent/src/drivers/grok-build/client.js';
import { GrokBuildContext } from '../packages/agent/src/drivers/grok-build/context.js';
import {
  deriveGrokSessionTitle,
  GrokBuildExecutor,
  normalizeWorkspacePath,
  workspaceWindowId,
} from '../packages/agent/src/drivers/grok-build/executor.js';

const SAMPLE_MODELS: GrokBuildListModelsResponse = {
  defaultModelId: 'auto-smart',
  models: [
    {
      modelId: 'auto-smart',
      displayName: 'Auto',
    },
    {
      modelId: 'grok-4.7',
      displayName: 'Grok 4.7',
      supportsMaxMode: true,
      defaultMaxMode: false,
      parameters: [
        {
          id: 'reasoning_effort',
          defaultValue: 'medium',
          options: [
            { value: 'low', displayName: 'Low' },
            { value: 'medium', displayName: 'Medium' },
            { value: 'high', displayName: 'High' },
          ],
        },
        {
          id: 'fast',
          defaultValue: 'off',
          options: [
            { value: 'off', displayName: 'Off' },
            { value: 'on', displayName: 'On' },
          ],
        },
      ],
    },
  ],
};

function makeDaemon(pid = 4242): GrokBuildDaemon {
  return {
    pid,
    cursorVersion: '3.35.11',
    startTime: 'Tue Dec 22 02:37:30 2026',
    endpoint: { kind: 'unix', path: '/tmp/.grok/agent-host-daemon/daemon.sock' },
    rootPath: '/tmp/.grok/agent-host-daemon',
  };
}

interface RecordedCalls {
  createSession: Array<{ sessionId: string; workspacePaths?: string[]; clientInstanceId?: string }>;
  pushSessionPermissions: Array<{
    sessionId: string;
    clientInstanceId: string;
    permissions?: GrokBuildSessionPermissions;
  }>;
  setSessionTitle: Array<{ sessionId: string; title: string }>;
  sendMessage: Array<{
    sessionId: string;
    text: string;
    modelId?: string;
    requestedModel?: GrokBuildRequestedModel;
    messageId?: string;
  }>;
  sendAction: Array<{
    sessionId: string;
    text: string;
    mode: string;
    messageId: string;
    modelId?: string;
    requestedModel?: GrokBuildRequestedModel;
    requestContextDecoration?: GrokBuildRequestContextDecoration;
  }>;
  interruptTurn: Array<{ sessionId: string; turnId: string; reason?: string }>;
  respondToInteraction: Array<Record<string, unknown>>;
  listModels: Array<{ refresh?: boolean }>;
}

interface ControlledStream<T> {
  closed: boolean;
  handlers: StreamHandlers<T>;
}

class FakeGrokClient implements GrokBuildClientLike {
  readonly daemon = makeDaemon();
  readonly calls: RecordedCalls = {
    createSession: [],
    pushSessionPermissions: [],
    setSessionTitle: [],
    sendMessage: [],
    sendAction: [],
    interruptTurn: [],
    respondToInteraction: [],
    listModels: [],
  };

  readonly watchStreams: Array<ControlledStream<GrokBuildWatchSessionsEvent>> = [];
  readonly attachStreams: Array<{ sessionId: string; stream: ControlledStream<GrokBuildAttachEvent> }> = [];
  readonly interactionStreams: Array<{ sessionId: string; stream: ControlledStream<GrokBuildWatchInteractionsEvent> }> = [];

  initialSessions: GrokBuildSessionSummary[] = [];
  modelsResponse: GrokBuildListModelsResponse = SAMPLE_MODELS;
  createSessionError?: Error;
  pushPermissionsResponse: GrokBuildPushSessionPermissionsResponse = { accepted: true };
  pushPermissionsError?: Error;
  setSessionTitleError?: Error;
  sendResponse: GrokBuildSendResponse = { turnId: 'turn-1', deliveredAs: 'AGENT_HOST_SEND_DELIVERY_NOW' };
  sendError?: Error;
  interruptError?: Error;
  respondResponse: GrokBuildRespondInteractionResponse = { status: 'AGENT_HOST_INTERACTION_RESPONSE_STATUS_ACCEPTED' };
  respondError?: Error;
  listModelsError?: Error;

  currentDaemon(): GrokBuildDaemon {
    return this.daemon;
  }

  async getDaemonInfo(): Promise<GrokBuildDaemonInfo> {
    return { daemonVersion: '3.35.11', processPid: this.daemon.pid };
  }

  async listSessions(): Promise<GrokBuildSessionSummary[]> {
    return [...this.initialSessions];
  }

  async listModels(opts?: { refresh?: boolean }): Promise<GrokBuildListModelsResponse> {
    this.calls.listModels.push({ refresh: opts?.refresh });
    if (this.listModelsError)
      throw this.listModelsError;
    return this.modelsResponse;
  }

  async getSessionBlobs(): Promise<GrokBuildGetBlobsResponse> {
    return { blobs: [] };
  }

  async createSession(
    sessionId: string,
    workspacePaths?: string[],
    opts?: { clientInstanceId?: string },
  ): Promise<void> {
    this.calls.createSession.push({
      sessionId,
      ...(workspacePaths !== undefined ? { workspacePaths } : {}),
      ...(opts?.clientInstanceId !== undefined ? { clientInstanceId: opts.clientInstanceId } : {}),
    });
    if (this.createSessionError)
      throw this.createSessionError;
  }

  async pushSessionPermissions(req: {
    sessionId: string;
    clientInstanceId: string;
    permissions?: GrokBuildSessionPermissions;
  }): Promise<GrokBuildPushSessionPermissionsResponse> {
    this.calls.pushSessionPermissions.push({ ...req });
    if (this.pushPermissionsError)
      throw this.pushPermissionsError;
    return this.pushPermissionsResponse;
  }

  async setSessionTitle(sessionId: string, title: string): Promise<void> {
    this.calls.setSessionTitle.push({ sessionId, title });
    if (this.setSessionTitleError)
      throw this.setSessionTitleError;
  }

  async sendMessage(req: {
    sessionId: string;
    text: string;
    modelId?: string;
    requestedModel?: GrokBuildRequestedModel;
    messageId?: string;
  }): Promise<GrokBuildSendResponse> {
    this.calls.sendMessage.push({ ...req });
    if (this.sendError)
      throw this.sendError;
    return this.sendResponse;
  }

  async sendAction(req: {
    sessionId: string;
    text: string;
    mode: string;
    messageId: string;
    modelId?: string;
    requestedModel?: GrokBuildRequestedModel;
    requestContextDecoration?: GrokBuildRequestContextDecoration;
  }): Promise<GrokBuildSendResponse> {
    this.calls.sendAction.push({ ...req });
    if (this.sendError)
      throw this.sendError;
    return this.sendResponse;
  }

  async interruptTurn(sessionId: string, turnId: string, reason?: string): Promise<{ interrupted?: boolean }> {
    this.calls.interruptTurn.push({ sessionId, turnId, ...(reason !== undefined ? { reason } : {}) });
    if (this.interruptError)
      throw this.interruptError;
    return { interrupted: true };
  }

  async respondToInteraction(req: Record<string, unknown>): Promise<GrokBuildRespondInteractionResponse> {
    this.calls.respondToInteraction.push(structuredClone(req));
    if (this.respondError)
      throw this.respondError;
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

  close(): void {}
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++)
    await Promise.resolve();
}

function assertNoClientInstanceId(payload: unknown): void {
  const json = JSON.stringify(payload);
  assert.equal(json.includes('clientInstanceId'), false, `Payload must never include clientInstanceId: ${json}`);
  assert.equal(json.includes('client_instance_id'), false, `Payload must never include client_instance_id: ${json}`);
}

async function setupHarness(opts: {
  connected?: boolean;
  initialSessions?: GrokBuildSessionSummary[];
  activeSessionId?: string | null;
  pendingInteractions?: GrokBuildPendingInteraction[];
  resolveWorkspacePaths?: (windowId: string) => string[] | undefined;
  resolveClientInstanceId?: (workspacePaths: readonly string[], rootPath?: string) => string | undefined;
  readDesktopDefaultModel?: () => GrokBuildRequestedModel | null;
  modelsResponse?: GrokBuildListModelsResponse;
} = {}) {
  const client = new FakeGrokClient();
  client.initialSessions = opts.initialSessions ?? [];
  if (opts.modelsResponse)
    client.modelsResponse = opts.modelsResponse;
  const connected = opts.connected !== false;

  let nowMs = 1_700_000_000_000;
  let seq = 1;
  const context = new GrokBuildContext({
    discover: () => (connected ? client.daemon : null),
    createClient: () => client as unknown as GrokBuildClient,
    now: () => nowMs,
    ...(opts.readDesktopDefaultModel ? { readDesktopDefaultModel: opts.readDesktopDefaultModel } : {}),
  });

  if (connected) {
    context.checkDaemon();
    await flushMicrotasks();
  }

  if (opts.activeSessionId) {
    context.setActiveSession(opts.activeSessionId);
    await flushMicrotasks();
  }

  if (opts.pendingInteractions && opts.activeSessionId) {
    const latest = client.interactionStreams.findLast(s => s.sessionId === opts.activeSessionId);
    assert.ok(latest, 'expected active WatchSessionInteractions stream');
    latest.stream.handlers.onMessage({ snapshot: { interactions: opts.pendingInteractions } });
  }

  let flushCount = 0;
  const createdSessions: string[] = [];
  const runtimeActiveCalls: Array<string | null> = [];
  let runtimeActive: string | null = opts.activeSessionId ?? null;

  const executor = new GrokBuildExecutor({
    context,
    runtime: {
      getActiveSession: () => runtimeActive,
      setActiveSession: (id) => {
        runtimeActive = id;
        runtimeActiveCalls.push(id);
      },
    },
    resolveWorkspacePaths: opts.resolveWorkspacePaths,
    resolveClientInstanceId: opts.resolveClientInstanceId ?? (() => undefined),
    onSessionCreated: sid => createdSessions.push(sid),
    onImmediateFlush: () => {
      flushCount += 1;
    },
    randomId: () => `uuid-${seq++}`,
    now: () => nowMs,
  });

  const cleanup = (): void => {
    context.stop();
  };

  return {
    client,
    context,
    executor,
    getFlushCount: () => flushCount,
    createdSessions,
    runtimeActiveCalls,
    getRuntimeActive: () => runtimeActive,
    advanceNow: (ms: number) => { nowMs += ms; },
    cleanup,
  };
}

describe('workspaceWindowId & normalizeWorkspacePath', () => {
  it('normalizes trailing slashes and hashes into hub:ws:<12-hex>', () => {
    assert.equal(normalizeWorkspacePath('/Users/dev/project/'), '/Users/dev/project');
    assert.equal(normalizeWorkspacePath('/'), '/');
    assert.equal(normalizeWorkspacePath('C:\\Users\\dev\\proj\\'), 'C:\\Users\\dev\\proj');
    assert.equal(normalizeWorkspacePath('C:\\'), 'C:\\');
    assert.equal(normalizeWorkspacePath('   '), undefined);

    const expected = `hub:ws:${createHash('sha256').update('/Users/dev/project').digest('hex').slice(0, 12)}`;
    assert.equal(workspaceWindowId('/Users/dev/project/'), expected);
    assert.equal(workspaceWindowId('/Users/dev/project'), expected);
  });
});

describe('GrokBuildExecutor newChat & switchTab (Review Focus #4)', () => {
  it('newChat maps hub:ws:<hash> -> workspacePaths, calls CreateSession without clientInstanceId, inserts optimistic session, binds pendingNewSelection, activates, and flushes', async () => {
    const wsPath = '/Users/dev/my-app';
    const wsWinId = workspaceWindowId(wsPath);
    const h = await setupHarness({
      initialSessions: [
        {
          sessionId: 'existing-1',
          status: 'IDLE',
          title: 'Old Chat',
          updatedAt: '2026-12-22T01:00:00.000Z',
          workspace: { workspacePaths: [`${wsPath}/`] },
        },
      ],
    });

    try {
      // Pre-select a model before creating the new chat (pendingNewSelection).
      const setModelRes = await h.executor.setModel('cmd-model', 'grok-4.7::reasoning_effort=high');
      assert.equal(setModelRes.ok, true);
      assert.ok(h.context.modelSelections.newSelection());

      const flushesBefore = h.getFlushCount();
      const res = await h.executor.newChat('cmd-new', { windowId: wsWinId });
      assert.equal(res.ok, true);
      assert.deepEqual(res.data, { sessionId: 'uuid-1' });

      // CreateSession received mapped workspacePaths and zero clientInstanceId.
      assert.equal(h.client.calls.createSession.length, 1);
      assert.deepEqual(h.client.calls.createSession[0], {
        sessionId: 'uuid-1',
        workspacePaths: [wsPath],
      });
      assertNoClientInstanceId(h.client.calls.createSession[0]);

      // Optimistic session is immediately present with matching workspacePaths before WatchSessions echoes.
      const optimistic = h.context.sessionsSnapshot().find(s => s.sessionId === 'uuid-1');
      assert.ok(optimistic, 'expected optimistic session in context');
      assert.deepEqual(optimistic.workspace?.workspacePaths, [wsPath]);
      assert.equal(workspaceWindowId(optimistic.workspace!.workspacePaths![0]), wsWinId);

      // pendingNewSelection was bound to the newly created session and cleared from pending.
      assert.equal(h.context.modelSelections.newSelection(), undefined);
      assert.equal(h.context.modelSelections.selectionFor('uuid-1')?.id, 'grok-4.7::reasoning_effort=high');

      // Session is activated and flushed immediately.
      assert.equal(h.context.activeSessionId(), 'uuid-1');
      assert.equal(h.getRuntimeActive(), 'uuid-1');
      assert.deepEqual(h.createdSessions, ['uuid-1']);
      assert.ok(h.getFlushCount() > flushesBefore, 'expected onImmediateFlush to be called');
    }
    finally {
      h.cleanup();
    }
  });

  it('newChat with hub or omitted windowId falls back to the most recently active workspace and fails explicitly when none exist', async () => {
    const empty = await setupHarness();
    try {
      const rEmptyHub = await empty.executor.newChat('cmd-empty-hub', { windowId: 'hub' });
      assert.equal(rEmptyHub.ok, false);
      assert.match(rEmptyHub.error ?? '', /workspace/i);

      const rEmptyOmitted = await empty.executor.newChat('cmd-empty-omitted');
      assert.equal(rEmptyOmitted.ok, false);
      assert.match(rEmptyOmitted.error ?? '', /workspace/i);
      assert.equal(empty.client.calls.createSession.length, 0);
    }
    finally {
      empty.cleanup();
    }

    const h = await setupHarness({
      initialSessions: [
        {
          sessionId: 'older-ws',
          status: 'IDLE',
          updatedAt: '2026-12-21T01:00:00.000Z',
          workspace: { workspacePaths: ['/Users/dev/older'] },
        },
        {
          sessionId: 'newest-ws',
          status: 'IDLE',
          updatedAt: '2026-12-22T02:00:00.000Z',
          workspace: { workspacePaths: ['/Users/dev/newest/'] },
        },
        {
          sessionId: 'ungrouped',
          status: 'IDLE',
          updatedAt: '2026-12-22T03:00:00.000Z',
        },
      ],
    });
    try {
      const r1 = await h.executor.newChat('cmd-1', { windowId: 'hub' });
      assert.equal(r1.ok, true);
      assert.deepEqual(h.client.calls.createSession[0], {
        sessionId: 'uuid-1',
        workspacePaths: ['/Users/dev/newest'],
      });

      // When active session has its own workspace, omitted windowId prefers the active session's workspace.
      h.context.setActiveSession('older-ws');
      const r2 = await h.executor.newChat('cmd-2');
      assert.equal(r2.ok, true);
      assert.deepEqual(h.client.calls.createSession[1], {
        sessionId: 'uuid-2',
        workspacePaths: ['/Users/dev/older'],
      });
    }
    finally {
      h.cleanup();
    }
  });

  it('newChat rejects stale explicit hub:ws:* windowId with Workspace not found instead of falling back to another workspace', async () => {
    const h = await setupHarness({
      initialSessions: [
        {
          sessionId: 'proj-b',
          status: 'IDLE',
          title: 'Project B Chat',
          updatedAt: '2026-12-22T02:00:00.000Z',
          workspace: { workspacePaths: ['/Users/dev/project-b'] },
        },
        {
          sessionId: 'proj-c',
          status: 'IDLE',
          title: 'Project C Chat',
          updatedAt: '2026-12-22T01:00:00.000Z',
          workspace: { workspacePaths: ['/Users/dev/project-c'] },
        },
      ],
      activeSessionId: 'proj-b',
    });

    try {
      const staleWinId = workspaceWindowId('/Users/dev/evicted-project-a');
      const res = await h.executor.newChat('cmd-stale-ws', { windowId: staleWinId });
      assert.deepEqual(res, { commandId: 'cmd-stale-ws', ok: false, error: 'Workspace not found' });
      assert.equal(h.client.calls.createSession.length, 0, 'must never create session in another workspace');
      assert.equal(h.context.activeSessionId(), 'proj-b');

      // Omitted / hub windowId still falls back to the active workspace.
      const fallbackRes = await h.executor.newChat('cmd-hub-fallback', { windowId: 'hub' });
      assert.equal(fallbackRes.ok, true);
      assert.deepEqual(h.client.calls.createSession, [
        { sessionId: 'uuid-1', workspacePaths: ['/Users/dev/project-b'] },
      ]);
    }
    finally {
      h.cleanup();
    }
  });

  it('switchTab activates even a freshly created session not yet echoed by WatchSessions with zero write RPCs', async () => {
    const h = await setupHarness();
    try {
      const flushesBefore = h.getFlushCount();
      // Session id never seen by WatchSessions or ListSessions.
      const res = await h.executor.switchTab('cmd-sw', 'New Chat', undefined, { composerId: 'fresh-unseen-id' });
      assert.deepEqual(res, {
        commandId: 'cmd-sw',
        ok: true,
        data: { landedComposerId: 'fresh-unseen-id' },
      });
      assert.equal(h.context.activeSessionId(), 'fresh-unseen-id');
      assert.equal(h.getRuntimeActive(), 'fresh-unseen-id');
      assert.ok(h.getFlushCount() > flushesBefore);

      // Zero write RPCs (no SetSessionUnread, CreateSession, SendMessage, etc.).
      assert.equal(h.client.calls.createSession.length, 0);
      assert.equal(h.client.calls.sendMessage.length, 0);
      assert.equal(h.client.calls.sendAction.length, 0);
      assert.equal(h.client.calls.interruptTurn.length, 0);
      assert.equal(h.client.calls.respondToInteraction.length, 0);

      // Missing composerId is rejected.
      const missing = await h.executor.switchTab('cmd-bad', 'Title');
      assert.equal(missing.ok, false);
    }
    finally {
      h.cleanup();
    }
  });

  it('rapid newChat -> immediate switchTab -> sendMessage succeeds before WatchSessions emits added', async () => {
    const h = await setupHarness({
      initialSessions: [
        {
          sessionId: 'seed-ws',
          status: 'IDLE',
          updatedAt: '2026-12-22T01:00:00.000Z',
          workspace: { workspacePaths: ['/Users/dev/rapid-repo'] },
        },
      ],
    });
    try {
      const created = await h.executor.newChat('cmd-new');
      assert.equal(created.ok, true);
      const sid = (created.data as { sessionId: string }).sessionId;

      const switched = await h.executor.switchTab('cmd-sw', '', undefined, { composerId: sid });
      assert.equal(switched.ok, true);

      const sent = await h.executor.sendMessage('cmd-send', 'hello rapid', { composerId: sid });
      assert.equal(sent.ok, true);
      assert.equal(h.client.calls.sendAction.length, 1);
      assert.equal(h.client.calls.sendAction[0].sessionId, sid);
      assert.equal(h.client.calls.sendAction[0].text, 'hello rapid');
      assert.equal(h.client.calls.sendAction[0].mode, 'AGENT_MODE_AGENT');
      assert.deepEqual(h.client.calls.sendAction[0].requestContextDecoration, {
        smartModeClassifierAutoModeEnabled: true,
      });
      assertNoClientInstanceId(h.client.calls.sendAction[0]);
    }
    finally {
      h.cleanup();
    }
  });

  it('newChat binds resolved desktop clientInstanceId, pushes default read-write permissions, and retries once on sendMessage if initial push fails', async () => {
    const h = await setupHarness({
      initialSessions: [
        {
          sessionId: 'ide-existing',
          status: 'IDLE',
          updatedAt: '2026-12-22T01:00:00.000Z',
          workspace: { workspacePaths: ['/Users/dev/my-app'] },
        },
      ],
      resolveClientInstanceId: (paths, root) => (
        paths[0] === '/Users/dev/my-app' && root === '/tmp/.grok/agent-host-daemon'
          ? 'desktop-owner-uuid'
          : undefined
      ),
    });
    try {
      // 1. Existing IDE-created session must NEVER have its permissions overwritten on sendMessage.
      const sentIde = await h.executor.sendMessage('cmd-ide', 'check status', { composerId: 'ide-existing' });
      assert.equal(sentIde.ok, true);
      assert.equal(h.client.calls.pushSessionPermissions.length, 0);
      assert.deepEqual(h.client.calls.sendAction[0].requestContextDecoration, {
        smartModeClassifierAutoModeEnabled: true,
      });

      // 2. Lifeline-created session passes desktop clientInstanceId and pushes default read-write permissions.
      const created = await h.executor.newChat('cmd-new');
      assert.equal(created.ok, true);
      const sid = (created.data as { sessionId: string }).sessionId;
      assert.deepEqual(h.client.calls.createSession[0], {
        sessionId: sid,
        workspacePaths: ['/Users/dev/my-app'],
        clientInstanceId: 'desktop-owner-uuid',
      });
      assert.equal(h.client.calls.pushSessionPermissions.length, 1);
      assert.equal(h.client.calls.pushSessionPermissions[0].sessionId, sid);
      assert.equal(h.client.calls.pushSessionPermissions[0].clientInstanceId, 'desktop-owner-uuid');
      assert.equal(
        h.client.calls.pushSessionPermissions[0].permissions?.userConfiguredPolicy?.type,
        'TYPE_WORKSPACE_READWRITE',
      );
      assert.equal(
        h.client.calls.pushSessionPermissions[0].permissions?.approvalMode,
        'AGENT_EXEC_APPROVAL_MODE_ALLOWLIST',
      );
      assert.equal(h.client.calls.pushSessionPermissions[0].permissions?.replaceLists, false);

      // Accepted push is not repeated on subsequent sendMessage.
      await h.executor.sendMessage('cmd-after-ok', 'run checks', { composerId: sid });
      assert.equal(h.client.calls.pushSessionPermissions.length, 1);

      // 3. When PushAgentHostSessionPermissions fails transiently during newChat, creation still succeeds and retries on first sendMessage.
      h.client.pushPermissionsError = new Error('transient daemon error');
      const createdRetry = await h.executor.newChat('cmd-new-retry');
      assert.equal(createdRetry.ok, true);
      const retrySid = (createdRetry.data as { sessionId: string }).sessionId;
      assert.equal(h.client.calls.pushSessionPermissions.length, 2);

      h.client.pushPermissionsError = undefined;
      h.client.pushPermissionsResponse = { accepted: true };
      const sentRetry = await h.executor.sendMessage('cmd-send-retry', 'hello', { composerId: retrySid });
      assert.equal(sentRetry.ok, true);
      assert.equal(h.client.calls.pushSessionPermissions.length, 3);
      assert.equal(h.client.calls.pushSessionPermissions[2].sessionId, retrySid);
    }
    finally {
      h.cleanup();
    }
  });
});

describe('GrokBuildExecutor sendMessage', () => {
  it('creates a session automatically using the latest workspace when none is active, and fails explicitly when zero workspaces exist', async () => {
    const empty = await setupHarness();
    try {
      const rEmpty = await empty.executor.sendMessage('cmd-empty', 'first message');
      assert.equal(rEmpty.ok, false);
      assert.match(rEmpty.error ?? '', /workspace/i);
      assert.equal(empty.client.calls.createSession.length, 0);
      assert.equal(empty.client.calls.sendAction.length, 0);
    }
    finally {
      empty.cleanup();
    }

    const h = await setupHarness({
      initialSessions: [
        {
          sessionId: 's-existing',
          status: 'IDLE',
          updatedAt: '2026-12-22T01:00:00.000Z',
          workspace: { workspacePaths: ['/Users/dev/default-ws'] },
        },
      ],
    });
    try {
      const res = await h.executor.sendMessage('cmd-1', 'first message');
      assert.equal(res.ok, true);
      assert.equal(h.client.calls.createSession.length, 1);
      assert.deepEqual(h.client.calls.createSession[0], {
        sessionId: 'uuid-1',
        workspacePaths: ['/Users/dev/default-ws'],
      });
      assert.equal(h.client.calls.sendMessage.length, 0);
      assert.equal(h.client.calls.sendAction.length, 1);
      assert.equal(h.client.calls.sendAction[0].sessionId, 'uuid-1');
      assert.equal(h.client.calls.sendAction[0].text, 'first message');
      assert.equal(h.client.calls.sendAction[0].mode, 'AGENT_MODE_AGENT');
      assert.deepEqual(h.client.calls.sendAction[0].requestContextDecoration, {
        smartModeClassifierAutoModeEnabled: true,
      });
      assertNoClientInstanceId(h.client.calls.createSession[0]);
      assertNoClientInstanceId(h.client.calls.sendAction[0]);
    }
    finally {
      h.cleanup();
    }
  });

  it('sends Desktop default requestedModel (or newest session / catalog default) on new/unset sessions so daemon never falls back to Composer 2.5', async () => {
    const desktopModel: GrokBuildRequestedModel = {
      modelId: 'grok-4.7',
      maxMode: true,
      parameters: [
        { id: 'context', value: '500k' },
        { id: 'reasoning_effort', value: 'xhigh' },
        { id: 'fast', value: 'false' },
      ],
    };

    // Case 1: Desktop default model present -> newChat + immediate sendMessage sends full requestedModel via SendAction.
    const hDesktop = await setupHarness({
      initialSessions: [
        {
          sessionId: 's-ws',
          status: 'IDLE',
          updatedAt: '2026-12-22T01:00:00.000Z',
          workspace: { workspacePaths: ['/Users/dev/lifeline'] },
        },
      ],
      readDesktopDefaultModel: () => desktopModel,
    });
    try {
      const created = await hDesktop.executor.newChat('cmd-new');
      assert.equal(created.ok, true);
      const sid = (created.data as { sessionId: string }).sessionId;

      const sent = await hDesktop.executor.sendMessage('cmd-send', 'Hello', { composerId: sid });
      assert.equal(sent.ok, true);
      assert.equal(hDesktop.client.calls.sendMessage.length, 0);
      assert.equal(hDesktop.client.calls.sendAction.length, 1);
      assert.equal(hDesktop.client.calls.sendAction[0].modelId, 'grok-4.7');
      assert.deepEqual(hDesktop.client.calls.sendAction[0].requestedModel, desktopModel);
      assertNoClientInstanceId(hDesktop.client.calls.sendAction[0]);
    }
    finally {
      hDesktop.cleanup();
    }

    // Case 2: Desktop default absent -> falls back to newest root session's requestedModel.
    const recentSessionModel: GrokBuildRequestedModel = {
      modelId: 'grok-4.7',
      parameters: [
        { id: 'reasoning_effort', value: 'high' },
        { id: 'fast', value: 'off' },
      ],
    };
    const hRecent = await setupHarness({
      initialSessions: [
        {
          sessionId: 's-old',
          status: 'IDLE',
          updatedAt: '2026-12-22T01:00:00.000Z',
          workspace: { workspacePaths: ['/Users/dev/lifeline'] },
          requestedModel: { modelId: 'auto-smart' },
        },
        {
          sessionId: 's-new',
          status: 'IDLE',
          updatedAt: '2026-12-22T02:00:00.000Z',
          workspace: { workspacePaths: ['/Users/dev/lifeline'] },
          requestedModel: recentSessionModel,
        },
      ],
    });
    try {
      const created = await hRecent.executor.newChat('cmd-new-recent');
      assert.equal(created.ok, true);
      const sid = (created.data as { sessionId: string }).sessionId;

      const sent = await hRecent.executor.sendMessage('cmd-send-recent', 'Hi', { composerId: sid });
      assert.equal(sent.ok, true);
      assert.equal(hRecent.client.calls.sendAction.length, 1);
      assert.deepEqual(hRecent.client.calls.sendAction[0].requestedModel, recentSessionModel);
    }
    finally {
      hRecent.cleanup();
    }

    // Case 3: Existing session with its own requestedModel preserves it rather than overwriting with Desktop default.
    const existingModel: GrokBuildRequestedModel = {
      modelId: 'auto-smart',
      parameters: [{ id: 'optimize_for', value: 'cost' }],
    };
    const hExisting = await setupHarness({
      initialSessions: [
        {
          sessionId: 's-existing-auto',
          status: 'IDLE',
          updatedAt: '2026-12-22T01:00:00.000Z',
          workspace: { workspacePaths: ['/Users/dev/lifeline'] },
          requestedModel: existingModel,
        },
      ],
      activeSessionId: 's-existing-auto',
      readDesktopDefaultModel: () => desktopModel,
    });
    try {
      const sent = await hExisting.executor.sendMessage('cmd-send-existing', 'keep auto');
      assert.equal(sent.ok, true);
      assert.equal(hExisting.client.calls.sendAction.length, 1);
      assert.equal(hExisting.client.calls.sendAction[0].modelId, 'auto-smart');
      assert.deepEqual(hExisting.client.calls.sendAction[0].requestedModel, existingModel);
    }
    finally {
      hExisting.cleanup();
    }
  });

  it('sends via SendAction with AGENT_MODE_* and requestedModel when non-default mode or model parameters are selected', async () => {
    const h = await setupHarness({
      initialSessions: [{ sessionId: 's-1', status: 'IDLE', title: 'Chat' }],
      activeSessionId: 's-1',
    });

    try {
      const modeRes = await h.executor.setMode('cmd-mode', 'plan');
      assert.equal(modeRes.ok, true);
      const modelRes = await h.executor.setModel('cmd-model', 'grok-4.7::reasoning_effort=high');
      assert.equal(modelRes.ok, true);

      const sendRes = await h.executor.sendMessage('cmd-send', 'make a plan');
      assert.equal(sendRes.ok, true);
      assert.equal(h.client.calls.sendMessage.length, 0);
      assert.equal(h.client.calls.sendAction.length, 1);

      const req = h.client.calls.sendAction[0];
      assert.equal(req.sessionId, 's-1');
      assert.equal(req.text, 'make a plan');
      assert.equal(req.mode, 'AGENT_MODE_PLAN');
      assert.equal(req.modelId, 'grok-4.7');
      assert.deepEqual(req.requestedModel, {
        modelId: 'grok-4.7',
        maxMode: false,
        parameters: [
          { id: 'reasoning_effort', value: 'high' },
          { id: 'fast', value: 'off' },
        ],
      });
      assertNoClientInstanceId(req);

      // Switching back to agent mode with parameterized model still uses SendAction with AGENT_MODE_AGENT + requestedModel.
      await h.executor.setMode('cmd-mode-2', 'agent');
      const sendRes2 = await h.executor.sendMessage('cmd-send-2', 'execute it');
      assert.equal(sendRes2.ok, true);
      assert.equal(h.client.calls.sendAction.length, 2);
      assert.equal(h.client.calls.sendAction[1].mode, 'AGENT_MODE_AGENT');
      assert.equal(h.client.calls.sendAction[1].requestedModel?.modelId, 'grok-4.7');
      assertNoClientInstanceId(h.client.calls.sendAction[1]);
    }
    finally {
      h.cleanup();
    }
  });

  it('sends SendAction with AGENT_MODE_AGENT when switching a PLAN session back to agent without model parameters', async () => {
    const h = await setupHarness({
      initialSessions: [{ sessionId: 's-plan', status: 'IDLE', title: 'Plan Chat', mode: 'AGENT_MODE_PLAN' }],
      activeSessionId: 's-plan',
    });

    try {
      const modeRes = await h.executor.setMode('cmd-agent', 'agent');
      assert.equal(modeRes.ok, true);

      const sendRes = await h.executor.sendMessage('cmd-send', 'now implement it');
      assert.equal(sendRes.ok, true);
      assert.equal(h.client.calls.sendMessage.length, 0);
      assert.equal(h.client.calls.sendAction.length, 1);
      assert.equal(h.client.calls.sendAction[0].sessionId, 's-plan');
      assert.equal(h.client.calls.sendAction[0].mode, 'AGENT_MODE_AGENT');
      assert.equal(h.client.calls.sendAction[0].text, 'now implement it');
      assertNoClientInstanceId(h.client.calls.sendAction[0]);
    }
    finally {
      h.cleanup();
    }
  });

  it('fails explicitly without leaking synthetic :: option IDs when catalog refresh returns null', async () => {
    const h = await setupHarness({
      initialSessions: [{ sessionId: 's-1', status: 'IDLE', title: 'Chat' }],
      activeSessionId: 's-1',
    });

    try {
      // Simulate sticky compound selection preserved across a daemon restart while catalog is null.
      h.context.modelSelections.setSelection('s-1', {
        id: 'grok-4.7::reasoning_effort=high',
        label: 'Grok 4.7 High',
      });
      h.client.listModelsError = new Error('daemon restarting');

      const res = await h.executor.sendMessage('cmd-compound', 'hello');
      assert.equal(res.ok, false);
      assert.ok(res.error && res.error.length > 0);
      assert.equal(h.client.calls.createSession.length, 0);
      assert.equal(h.client.calls.sendMessage.length, 0);
      assert.equal(h.client.calls.sendAction.length, 0);
    }
    finally {
      h.cleanup();
    }
  });

  it('records queued turn when deliveredAs === AGENT_HOST_SEND_DELIVERY_QUEUE while running, but ignores DELIVERY_QUEUE on an idle session', async () => {
    const idleHarness = await setupHarness({
      initialSessions: [
        { sessionId: 's-idle', status: 'IDLE', title: 'Idle' },
      ],
      activeSessionId: 's-idle',
    });
    try {
      idleHarness.client.sendResponse = {
        turnId: 'turn-idle-1',
        deliveredAs: 'AGENT_HOST_SEND_DELIVERY_QUEUE',
      };
      const resIdle = await idleHarness.executor.sendMessage('cmd-idle', 'normal prompt on idle');
      assert.equal(resIdle.ok, true);
      assert.deepEqual(idleHarness.context.queuedTurns('s-idle'), []);
    }
    finally {
      idleHarness.cleanup();
    }

    const h = await setupHarness({
      initialSessions: [
        { sessionId: 's-run', status: 'RUNNING', title: 'Busy', runningTurnId: 'turn-active' },
      ],
      activeSessionId: 's-run',
    });

    try {
      h.client.sendResponse = {
        turnId: 'turn-queued-2',
        deliveredAs: 'AGENT_HOST_SEND_DELIVERY_QUEUE',
      };
      const flushesBefore = h.getFlushCount();
      const res = await h.executor.sendMessage('cmd-q', 'follow-up while running');
      assert.equal(res.ok, true);

      const queued = h.context.queuedTurns('s-run');
      assert.equal(queued.length, 1);
      assert.equal(queued[0].turnId, 'turn-queued-2');
      assert.equal(queued[0].text, 'follow-up while running');
      assert.ok(h.getFlushCount() > flushesBefore);
    }
    finally {
      h.cleanup();
    }
  });

  it('returns explicit error when disconnected or when session is not found', async () => {
    const offline = await setupHarness({ connected: false });
    try {
      const r = await offline.executor.sendMessage('cmd-off', 'hi');
      assert.equal(r.ok, false);
      assert.match(r.error ?? '', /Not connected/i);
    }
    finally {
      offline.cleanup();
    }

    const h = await setupHarness({
      initialSessions: [{ sessionId: 's-gone', status: 'IDLE' }],
      activeSessionId: 's-gone',
    });
    try {
      h.client.sendError = new GrokBuildNotFoundError('gone');
      const r = await h.executor.sendMessage('cmd-404', 'hello');
      assert.equal(r.ok, false);
      assert.equal(r.error, 'session not found');
      assert.equal(h.context.activeSessionId(), null);
    }
    finally {
      h.cleanup();
    }
  });
});

describe('GrokBuildExecutor stop', () => {
  it('calls InterruptTurn with active session runningTurnId and returns Not generating when idle', async () => {
    const h = await setupHarness({
      initialSessions: [
        { sessionId: 's-run', status: 'RUNNING', runningTurnId: 'turn-77' },
        { sessionId: 's-idle', status: 'IDLE' },
      ],
      activeSessionId: 's-run',
    });

    try {
      const okRes = await h.executor.stop('cmd-stop');
      assert.deepEqual(okRes, { commandId: 'cmd-stop', ok: true });
      assert.deepEqual(h.client.calls.interruptTurn, [
        { sessionId: 's-run', turnId: 'turn-77', reason: 'Cancelled from Lifeline' },
      ]);
      assertNoClientInstanceId(h.client.calls.interruptTurn[0]);

      const idleRes = await h.executor.stop('cmd-idle', { composerId: 's-idle' });
      assert.deepEqual(idleRes, { commandId: 'cmd-idle', ok: false, error: 'Not generating' });
      assert.equal(h.client.calls.interruptTurn.length, 1);

      // Falls back to unsettled overlay turnId if WatchSessions hasn't populated runningTurnId yet.
      await h.executor.switchTab('cmd-sw', 'Idle', undefined, { composerId: 's-idle' });
      const attach = h.client.attachStreams.findLast(s => s.sessionId === 's-idle');
      assert.ok(attach);
      attach.stream.handlers.onMessage({ conversationState: { turns: [] } });
      attach.stream.handlers.onMessage({ turnStarted: { turnId: 'turn-overlay-9' } });
      const overlayStop = await h.executor.stop('cmd-stop-overlay');
      assert.deepEqual(overlayStop, { commandId: 'cmd-stop-overlay', ok: true });
      assert.deepEqual(h.client.calls.interruptTurn[1], {
        sessionId: 's-idle',
        turnId: 'turn-overlay-9',
        reason: 'Cancelled from Lifeline',
      });
    }
    finally {
      h.cleanup();
    }
  });
});

describe('GrokBuildExecutor interactions & ALREADY_RESOLVED (Review Focus #5)', () => {
  it('exec_approval sends execApproval { approved, answeredByThePerson: true } for clickApproval, approveAll, and reject', async () => {
    const pending: GrokBuildPendingInteraction = {
      interactionId: 'int-exec-1',
      sessionId: 's-1',
      execApproval: {
        operation: { type: 'SHELL', command: 'pnpm test' },
      },
    };
    const h = await setupHarness({
      initialSessions: [{ sessionId: 's-1', status: 'AWAITING_INPUT' }],
      activeSessionId: 's-1',
      pendingInteractions: [pending],
    });

    try {
      const interaction: HubInteraction = {
        transport: 'hub',
        conversationId: 's-1',
        trajectoryId: 'int-exec-1',
        stepIndex: 0,
        kind: 'run_command',
      };
      h.executor.setInteractionResolver(id => (id === 'int-exec-1' ? interaction : undefined));

      const rApprove = await h.executor.clickApproval('c1', 'hub:allow', { approvalId: 'int-exec-1' });
      assert.deepEqual(rApprove, { commandId: 'c1', ok: true });

      const rAll = await h.executor.approveAll('c2', 'hub:allow', { approvalId: 'int-exec-1' });
      assert.deepEqual(rAll, { commandId: 'c2', ok: true });

      const rReject = await h.executor.reject('c3', 'hub:deny', { interaction });
      assert.deepEqual(rReject, { commandId: 'c3', ok: true });

      assert.deepEqual(h.client.calls.respondToInteraction, [
        {
          sessionId: 's-1',
          interactionId: 'int-exec-1',
          execApproval: { approved: true, answeredByThePerson: true },
        },
        {
          sessionId: 's-1',
          interactionId: 'int-exec-1',
          execApproval: { approved: true, answeredByThePerson: true },
        },
        {
          sessionId: 's-1',
          interactionId: 'int-exec-1',
          execApproval: { approved: false, answeredByThePerson: true },
        },
      ]);
      for (const req of h.client.calls.respondToInteraction)
        assertNoClientInstanceId(req);
    }
    finally {
      h.cleanup();
    }
  });

  it('ask_question validates answers.length === questions.length, maps answers[i] -> questions[i].id with freeformText & skipped, and hub:skip sends rejected', async () => {
    const pending: GrokBuildPendingInteraction = {
      interactionId: 'int-ask-1',
      sessionId: 's-1',
      interactionQuery: {
        id: 42,
        askQuestionInteractionQuery: {
          args: {
            title: 'Preferences',
            questions: [
              {
                id: 'q-lang',
                prompt: 'Which language?',
                options: [
                  { id: 'opt-ts', label: 'TypeScript' },
                  { id: 'opt-go', label: 'Go' },
                ],
              },
              {
                id: 'q-notes',
                prompt: 'Any notes?',
                allowMultiple: true,
                options: [
                  { id: 'opt-fast', label: 'Fast' },
                ],
              },
              {
                id: 'q-optional',
                prompt: 'Optional step',
                options: [{ id: 'opt-a', label: 'A' }],
              },
            ],
          },
        },
      },
    };
    const h = await setupHarness({
      initialSessions: [{ sessionId: 's-1', status: 'AWAITING_INPUT' }],
      activeSessionId: 's-1',
      pendingInteractions: [pending],
    });

    try {
      const interaction: HubInteraction = {
        transport: 'hub',
        conversationId: 's-1',
        trajectoryId: 'int-ask-1',
        stepIndex: 42,
        kind: 'ask_question',
      };

      // Partial answers fail validation without calling RPC.
      const partial = await h.executor.clickAction('c-part', 'hub:submit', '提交', {
        interaction,
        answers: [{ question: 'Which language?', selectedOptionIds: ['opt-ts'] }],
      });
      assert.equal(partial.ok, false);
      assert.equal(h.client.calls.respondToInteraction.length, 0);

      // Full valid answers (option pick, multi-select + freeformText, per-question skipped).
      const answers: QuestionAnswer[] = [
        { question: 'Which language?', selectedOptionIds: ['opt-ts'], isMultiSelect: false },
        { question: 'Any notes?', selectedOptionIds: ['opt-fast'], isMultiSelect: true, writeInResponse: '  keep it simple  ' },
        { question: 'Optional step', selectedOptionIds: [], skipped: true },
      ];
      const submitRes = await h.executor.clickAction('c-sub', 'hub:submit', '提交', { interaction, answers });
      assert.deepEqual(submitRes, { commandId: 'c-sub', ok: true });

      assert.deepEqual(h.client.calls.respondToInteraction[0], {
        sessionId: 's-1',
        interactionId: 'int-ask-1',
        interactionResponse: {
          id: 42,
          askQuestionInteractionResponse: {
            result: {
              success: {
                answers: [
                  { questionId: 'q-lang', selectedOptionIds: ['opt-ts'], freeformText: '' },
                  { questionId: 'q-notes', selectedOptionIds: ['opt-fast'], freeformText: 'keep it simple' },
                  { questionId: 'q-optional', selectedOptionIds: [], freeformText: '' },
                ],
              },
            },
          },
        },
      });
      assertNoClientInstanceId(h.client.calls.respondToInteraction[0]);

      // hub:skip sends { result: { rejected: {} } }.
      const skipRes = await h.executor.clickAction('c-skip', 'hub:skip', '取消', { interaction });
      assert.deepEqual(skipRes, { commandId: 'c-skip', ok: true });
      assert.deepEqual(h.client.calls.respondToInteraction[1], {
        sessionId: 's-1',
        interactionId: 'int-ask-1',
        interactionResponse: {
          id: 42,
          askQuestionInteractionResponse: {
            result: {
              rejected: {},
            },
          },
        },
      });
      assertNoClientInstanceId(h.client.calls.respondToInteraction[1]);
    }
    finally {
      h.cleanup();
    }
  });

  it('switch_mode, web_search, and web_fetch send matching approved/rejected responses', async () => {
    const pending: GrokBuildPendingInteraction[] = [
      {
        interactionId: 'int-sw',
        sessionId: 's-1',
        interactionQuery: { id: 10, switchModeRequestQuery: { toModeId: 'AGENT_MODE_PLAN' } },
      },
      {
        interactionId: 'int-ws',
        sessionId: 's-1',
        interactionQuery: { id: 11, webSearchRequestQuery: { searchTerm: 'connect rpc' } },
      },
      {
        interactionId: 'int-wf',
        sessionId: 's-1',
        interactionQuery: { id: 12, webFetchRequestQuery: { url: 'https://example.com' } },
      },
    ];
    const h = await setupHarness({
      initialSessions: [{ sessionId: 's-1', status: 'AWAITING_INPUT' }],
      activeSessionId: 's-1',
      pendingInteractions: pending,
    });

    try {
      const mk = (id: string, stepIndex: number): HubInteraction => ({
        transport: 'hub',
        conversationId: 's-1',
        trajectoryId: id,
        stepIndex,
        kind: 'approval',
      });

      assert.equal((await h.executor.clickApproval('c1', 'hub:allow', { interaction: mk('int-sw', 10) })).ok, true);
      assert.equal((await h.executor.reject('c2', 'hub:deny', { interaction: mk('int-sw', 10) })).ok, true);
      assert.equal((await h.executor.clickApproval('c3', 'hub:allow', { interaction: mk('int-ws', 11) })).ok, true);
      assert.equal((await h.executor.reject('c4', 'hub:deny', { interaction: mk('int-ws', 11) })).ok, true);
      assert.equal((await h.executor.clickAction('c5', 'hub:allow', '允许', { interaction: mk('int-wf', 12) })).ok, true);
      assert.equal((await h.executor.clickAction('c6', 'hub:deny', '拒绝', { interaction: mk('int-wf', 12) })).ok, true);

      assert.deepEqual(h.client.calls.respondToInteraction, [
        { sessionId: 's-1', interactionId: 'int-sw', interactionResponse: { id: 10, switchModeRequestResponse: { approved: {} } } },
        { sessionId: 's-1', interactionId: 'int-sw', interactionResponse: { id: 10, switchModeRequestResponse: { rejected: {} } } },
        { sessionId: 's-1', interactionId: 'int-ws', interactionResponse: { id: 11, webSearchRequestResponse: { approved: {} } } },
        { sessionId: 's-1', interactionId: 'int-ws', interactionResponse: { id: 11, webSearchRequestResponse: { rejected: {} } } },
        { sessionId: 's-1', interactionId: 'int-wf', interactionResponse: { id: 12, webFetchRequestResponse: { approved: {} } } },
        { sessionId: 's-1', interactionId: 'int-wf', interactionResponse: { id: 12, webFetchRequestResponse: { rejected: {} } } },
      ]);
    }
    finally {
      h.cleanup();
    }
  });

  it('treats AGENT_HOST_INTERACTION_RESPONSE_STATUS_ALREADY_RESOLVED as idempotent { ok: true } and refreshes state (Review Focus #5)', async () => {
    const pending: GrokBuildPendingInteraction = {
      interactionId: 'int-race',
      sessionId: 's-1',
      execApproval: { operation: { type: 'WRITE', path: 'foo.ts' } },
    };
    const h = await setupHarness({
      initialSessions: [{ sessionId: 's-1', status: 'AWAITING_INPUT' }],
      activeSessionId: 's-1',
      pendingInteractions: [pending],
    });

    try {
      h.client.respondResponse = {
        status: 'AGENT_HOST_INTERACTION_RESPONSE_STATUS_ALREADY_RESOLVED',
      };
      const interaction: HubInteraction = {
        transport: 'hub',
        conversationId: 's-1',
        trajectoryId: 'int-race',
        stepIndex: 0,
        kind: 'permission',
      };

      const flushesBefore = h.getFlushCount();
      const res = await h.executor.clickApproval('cmd-race', 'hub:allow', { interaction });
      assert.deepEqual(res, { commandId: 'cmd-race', ok: true });
      assert.ok(h.getFlushCount() > flushesBefore, 'expected state refresh/flush on ALREADY_RESOLVED');

      // NOT_FOUND still fails cleanly.
      h.client.respondResponse = {
        status: 'AGENT_HOST_INTERACTION_RESPONSE_STATUS_NOT_FOUND',
      };
      const nf = await h.executor.clickApproval('cmd-nf', 'hub:allow', { interaction });
      assert.equal(nf.ok, false);
    }
    finally {
      h.cleanup();
    }
  });

  it('handles ALREADY_RESOLVED for exec_approval, switch_mode, and ask_question submit even after WatchSessionInteractions clears pending (Review Focus #5)', async () => {
    const pendingList: GrokBuildPendingInteraction[] = [
      {
        interactionId: 'int-exec-cleared',
        sessionId: 's-1',
        execApproval: { operation: { type: 'SHELL', command: 'npm test' } },
      },
      {
        interactionId: 'int-sw-cleared',
        sessionId: 's-1',
        interactionQuery: { id: 21, switchModeRequestQuery: { toModeId: 'AGENT_MODE_PLAN' } },
      },
      {
        interactionId: 'int-ask-cleared',
        sessionId: 's-1',
        interactionQuery: {
          id: 22,
          askQuestionInteractionQuery: {
            args: {
              questions: [{ id: 'q-color', prompt: 'Color?', options: [{ id: 'opt-blue', label: 'Blue' }] }],
            },
          },
        },
      },
    ];
    const h = await setupHarness({
      initialSessions: [{ sessionId: 's-1', status: 'AWAITING_INPUT' }],
      activeSessionId: 's-1',
      pendingInteractions: pendingList,
    });

    try {
      h.executor.rememberPendingInteractions('s-1', pendingList);

      // Desktop resolves all interactions first -> local stream clears pendingInteractions to [].
      h.client.interactionStreams[0].stream.handlers.onMessage({ state: { interactions: [] } });
      assert.deepEqual(h.context.pendingInteractions('s-1'), []);

      h.client.respondResponse = {
        status: 'AGENT_HOST_INTERACTION_RESPONSE_STATUS_ALREADY_RESOLVED',
      };

      const execRes = await h.executor.clickApproval('c-exec', 'hub:allow', {
        interaction: { transport: 'hub', conversationId: 's-1', trajectoryId: 'int-exec-cleared', stepIndex: 0, kind: 'run_command' },
      });
      assert.deepEqual(execRes, { commandId: 'c-exec', ok: true });

      const swRes = await h.executor.clickApproval('c-sw', 'hub:allow', {
        interaction: { transport: 'hub', conversationId: 's-1', trajectoryId: 'int-sw-cleared', stepIndex: 21, kind: 'approval' },
      });
      assert.deepEqual(swRes, { commandId: 'c-sw', ok: true });

      const askRes = await h.executor.clickAction('c-ask', 'hub:submit', '提交', {
        interaction: { transport: 'hub', conversationId: 's-1', trajectoryId: 'int-ask-cleared', stepIndex: 22, kind: 'ask_question' },
        answers: [{ question: 'Color?', selectedOptionIds: ['opt-blue'] }],
      });
      assert.deepEqual(askRes, { commandId: 'c-ask', ok: true });

      assert.deepEqual(h.client.calls.respondToInteraction, [
        {
          sessionId: 's-1',
          interactionId: 'int-exec-cleared',
          execApproval: { approved: true, answeredByThePerson: true },
        },
        {
          sessionId: 's-1',
          interactionId: 'int-sw-cleared',
          interactionResponse: { id: 21, switchModeRequestResponse: { approved: {} } },
        },
        {
          sessionId: 's-1',
          interactionId: 'int-ask-cleared',
          interactionResponse: {
            id: 22,
            askQuestionInteractionResponse: {
              result: {
                success: {
                  answers: [{ questionId: 'q-color', selectedOptionIds: ['opt-blue'], freeformText: '' }],
                },
              },
            },
          },
        },
      ]);

      // Truly unseen ask_question submission reports 'approval not found' (not CANNOT_ANSWER).
      const unseen = await h.executor.clickAction('c-unseen', 'hub:submit', '提交', {
        interaction: { transport: 'hub', conversationId: 's-1', trajectoryId: 'int-never-seen', stepIndex: 99, kind: 'ask_question' },
        answers: [{ question: 'Missing?', selectedOptionIds: ['x'] }],
      });
      assert.deepEqual(unseen, { commandId: 'c-unseen', ok: false, error: 'approval not found' });
    }
    finally {
      h.cleanup();
    }
  });

  it('RespondToInteraction Connect-level GrokBuildNotFoundError returns approval not found without clearing active session', async () => {
    const pendingList: GrokBuildPendingInteraction[] = [
      {
        interactionId: 'int-exec-gone',
        sessionId: 's-1',
        execApproval: { operation: { type: 'SHELL', command: 'echo hi' } },
      },
      {
        interactionId: 'int-ask-gone',
        sessionId: 's-1',
        interactionQuery: {
          id: 55,
          askQuestionInteractionQuery: {
            args: {
              questions: [{ id: 'q-1', prompt: 'Proceed?', options: [{ id: 'y', label: 'Yes' }] }],
            },
          },
        },
      },
    ];
    const h = await setupHarness({
      initialSessions: [{ sessionId: 's-1', status: 'AWAITING_INPUT', title: 'Live Session' }],
      activeSessionId: 's-1',
      pendingInteractions: pendingList,
    });

    try {
      h.client.respondError = new GrokBuildNotFoundError('interaction already expired');
      const attachBefore = h.client.attachStreams.findLast(s => s.sessionId === 's-1');
      const interactionsBefore = h.client.interactionStreams.findLast(s => s.sessionId === 's-1');
      assert.ok(attachBefore && interactionsBefore);

      const approvalRes = await h.executor.clickApproval('cmd-app-404', 'hub:allow', {
        interaction: { transport: 'hub', conversationId: 's-1', trajectoryId: 'int-exec-gone', stepIndex: 0, kind: 'run_command' },
      });
      assert.deepEqual(approvalRes, { commandId: 'cmd-app-404', ok: false, error: 'approval not found' });
      assert.equal(h.context.activeSessionId(), 's-1', 'must not deselect active session on interaction not_found');
      assert.equal(h.getRuntimeActive(), 's-1');
      assert.equal(attachBefore.stream.closed, false, 'Stream 2 must stay open');
      assert.equal(interactionsBefore.stream.closed, false, 'Stream 3 must stay open');

      const askRes = await h.executor.clickAction('cmd-ask-404', 'hub:submit', '提交', {
        interaction: { transport: 'hub', conversationId: 's-1', trajectoryId: 'int-ask-gone', stepIndex: 55, kind: 'ask_question' },
        answers: [{ question: 'Proceed?', selectedOptionIds: ['y'] }],
      });
      assert.deepEqual(askRes, { commandId: 'cmd-ask-404', ok: false, error: 'approval not found' });
      assert.equal(h.context.activeSessionId(), 's-1');
      assert.equal(attachBefore.stream.closed, false);
      assert.equal(interactionsBefore.stream.closed, false);
    }
    finally {
      h.cleanup();
    }
  });

  it('rejects unhandled query types, action tokens as approval ids, and unanswered questions without sending RPCs', async () => {
    const pending: GrokBuildPendingInteraction[] = [
      {
        interactionId: 'int-plan',
        sessionId: 's-1',
        interactionQuery: { id: 7, createPlanRequestQuery: { plan: 'step 1' } },
      },
      {
        interactionId: 'int-ask-single',
        sessionId: 's-1',
        interactionQuery: {
          id: 8,
          askQuestionInteractionQuery: {
            args: {
              questions: [{ id: 'q-1', prompt: 'Pick one', options: [{ id: 'a', label: 'A' }] }],
            },
          },
        },
      },
    ];
    const h = await setupHarness({
      initialSessions: [{ sessionId: 's-1', status: 'AWAITING_INPUT' }],
      activeSessionId: 's-1',
      pendingInteractions: pending,
    });

    try {
      const planRes = await h.executor.clickApproval('c-plan', 'hub:allow', {
        interaction: {
          transport: 'hub',
          conversationId: 's-1',
          trajectoryId: 'int-plan',
          stepIndex: 7,
          kind: 'approval',
        },
      });
      assert.equal(planRes.ok, false);

      // Action tokens must never match an arbitrary approval id.
      const tokenRes = await h.executor.clickApproval('c-tok', 'hub:allow');
      assert.equal(tokenRes.ok, false);

      const askInteraction: HubInteraction = {
        transport: 'hub',
        conversationId: 's-1',
        trajectoryId: 'int-ask-single',
        stepIndex: 8,
        kind: 'ask_question',
      };
      // Unanswered non-skipped question fails validation.
      const emptyAns = await h.executor.clickAction('c-empty', 'hub:submit', '提交', {
        interaction: askInteraction,
        answers: [{ question: 'Pick one', selectedOptionIds: [], writeInResponse: '   ' }],
      });
      assert.equal(emptyAns.ok, false);
      assert.equal(h.client.calls.respondToInteraction.length, 0);

      // Single-select write-in sends empty selectedOptionIds + trimmed freeformText.
      const writeIn = await h.executor.clickAction('c-free', 'hub:submit', '提交', {
        interaction: askInteraction,
        answers: [{ question: 'Pick one', selectedOptionIds: ['a'], isMultiSelect: false, writeInResponse: ' custom ' }],
      });
      assert.equal(writeIn.ok, true);
      assert.deepEqual(h.client.calls.respondToInteraction[0], {
        sessionId: 's-1',
        interactionId: 'int-ask-single',
        interactionResponse: {
          id: 8,
          askQuestionInteractionResponse: {
            result: {
              success: {
                answers: [{ questionId: 'q-1', selectedOptionIds: [], freeformText: 'custom' }],
              },
            },
          },
        },
      });
    }
    finally {
      h.cleanup();
    }
  });
});

describe('GrokBuildExecutor mode, models & unsupported commands', () => {
  it('setMode updates mode override and rejects invalid modes', async () => {
    const h = await setupHarness({
      initialSessions: [{ sessionId: 's-1', status: 'IDLE' }],
      activeSessionId: 's-1',
    });

    try {
      const flushesBefore = h.getFlushCount();
      const ok = await h.executor.setMode('m1', 'debug');
      assert.equal(ok.ok, true);
      assert.equal(h.context.modeOverride('s-1'), 'debug');
      assert.ok(h.getFlushCount() > flushesBefore);

      const bad = await h.executor.setMode('m2', 'turbo-yolo');
      assert.equal(bad.ok, false);
      assert.equal(h.context.modeOverride('s-1'), 'debug');
    }
    finally {
      h.cleanup();
    }

    // Setting mode while no session is active carries onto the newly created session.
    const noActive = await setupHarness({
      initialSessions: [
        {
          sessionId: 'seed-ws',
          status: 'IDLE',
          updatedAt: '2026-12-22T01:00:00.000Z',
          workspace: { workspacePaths: ['/Users/dev/seed'] },
        },
      ],
      activeSessionId: null,
    });
    try {
      assert.equal((await noActive.executor.setMode('m-pre', 'ask')).ok, true);
      assert.equal(noActive.executor.pendingModeOverride(), 'ask');
      const sent = await noActive.executor.sendMessage('cmd-first', 'question');
      assert.equal(sent.ok, true);
      assert.equal(noActive.client.calls.sendAction.length, 1);
      assert.equal(noActive.client.calls.sendAction[0].mode, 'AGENT_MODE_ASK');
      assert.equal(noActive.executor.pendingModeOverride(), undefined);
    }
    finally {
      noActive.cleanup();
    }
  });

  it('getModelOptions & setModel validate against catalog', async () => {
    const h = await setupHarness({
      initialSessions: [{ sessionId: 's-1', status: 'IDLE' }],
      activeSessionId: 's-1',
    });

    try {
      const optsRes = await h.executor.getModelOptions('g1');
      assert.equal(optsRes.ok, true);
      const data = optsRes.data as ModelOptionsData;
      assert.ok(data.options.some(o => o.id === 'grok-4.7::reasoning_effort=high'));
      assert.ok((data.groups?.length ?? 0) >= 2);
      assert.equal(h.client.calls.listModels.at(-1)?.refresh, true);

      const okSet = await h.executor.setModel('sm1', 'grok-4.7::reasoning_effort=high');
      assert.equal(okSet.ok, true);
      assert.equal(h.context.modelSelections.selectionFor('s-1')?.id, 'grok-4.7::reasoning_effort=high');

      const badSet = await h.executor.setModel('sm2', 'nonexistent-model');
      assert.equal(badSet.ok, false);
      assert.match(badSet.error ?? '', /Unknown model/i);

      const emptySet = await h.executor.setModel('sm3', '   ');
      assert.equal(emptySet.ok, false);

      // Auth error on ListModels surfaces explicit failure.
      h.client.listModelsError = new GrokBuildAuthError('signed out');
      const errRes = await h.executor.getModelOptions('g2');
      assert.equal(errRes.ok, false);
    }
    finally {
      h.cleanup();
    }
  });

  it('setPermissionMode, attachFiles, getPlanModelOptions, and setPlanModel return explicit { ok: false, error }', async () => {
    const h = await setupHarness({
      initialSessions: [{ sessionId: 's-1', status: 'IDLE' }],
      activeSessionId: 's-1',
    });

    try {
      const perm = await h.executor.setPermissionMode('p1', 'auto');
      assert.equal(perm.ok, false);
      assert.ok(perm.error && perm.error.length > 0);

      const attach = await h.executor.attachFiles('a1', [{ name: 'a.png', mime: 'image/png', base64: 'AA==' }]);
      assert.equal(attach.ok, false);
      assert.ok(attach.error && attach.error.length > 0);

      const planOpts = await h.executor.getPlanModelOptions('po1', '.sel');
      assert.equal(planOpts.ok, false);
      assert.ok(planOpts.error && planOpts.error.length > 0);

      const planSet = await h.executor.setPlanModel('ps1', '.sel', 'm1');
      assert.equal(planSet.ok, false);
      assert.ok(planSet.error && planSet.error.length > 0);
    }
    finally {
      h.cleanup();
    }
  });

  it('deriveGrokSessionTitle mirrors Molten first-line 48-char truncation and handles emoji safely', () => {
    assert.equal(deriveGrokSessionTitle('  \n  跑跑测试2  \n第二行'), '跑跑测试2');
    assert.equal(deriveGrokSessionTitle('   \n  '), '');
    const exact48 = 'a'.repeat(48);
    assert.equal(deriveGrokSessionTitle(exact48), exact48);
    assert.equal(deriveGrokSessionTitle(`${'a'.repeat(48)}b`), `${'a'.repeat(48)}...`);
    // Surrogate pair straddling index 48 must not produce a lone high surrogate.
    const withEmoji = `${'a'.repeat(47)}🚀tail`;
    const truncated = deriveGrokSessionTitle(withEmoji);
    assert.equal(truncated, `${'a'.repeat(47)}...`);
  });

  it('sendMessage calls SetSessionTitle on untitled/new sessions once, preserves existing titles, skips unknown #501+ sessions, and swallows title errors', async () => {
    const h = await setupHarness({
      initialSessions: [
        {
          sessionId: 's-titled',
          status: 'IDLE',
          title: '已有标题',
          workspace: { workspacePaths: ['/repo/a'] },
          updatedAt: '2026-12-23T02:00:00.000Z',
        },
        {
          sessionId: 's-untitled',
          status: 'IDLE',
          workspace: { workspacePaths: ['/repo/a'] },
          updatedAt: '2026-12-23T01:00:00.000Z',
        },
      ],
      activeSessionId: 's-titled',
    });

    try {
      // 1. Existing titled session must NOT be retitled.
      const resTitled = await h.executor.sendMessage('c1', '继续聊');
      assert.equal(resTitled.ok, true);
      assert.equal(h.client.calls.setSessionTitle.length, 0);

      // 2. Existing untitled session gets titled on first send, and a rapid second send before WatchSessions echoes does not overwrite it.
      const resUntitled1 = await h.executor.sendMessage('c2', '\n第一句作为标题\n补充说明', { composerId: 's-untitled' });
      assert.equal(resUntitled1.ok, true);
      assert.deepEqual(h.client.calls.setSessionTitle, [
        { sessionId: 's-untitled', title: '第一句作为标题' },
      ]);

      const resUntitled2 = await h.executor.sendMessage('c3', '第二句不要覆盖标题', { composerId: 's-untitled' });
      assert.equal(resUntitled2.ok, true);
      assert.equal(h.client.calls.setSessionTitle.length, 1);

      // 3. Unknown historical (#501+) session not in sessionsById must NOT have its title overwritten.
      const resHistorical = await h.executor.sendMessage('c4', '历史会话消息', { composerId: 's-501-unknown' });
      assert.equal(resHistorical.ok, true);
      assert.equal(h.client.calls.setSessionTitle.length, 1);

      // 4. Fresh draft created via newChat gets titled on first send, and SetSessionTitle error never fails sendMessage.
      const created = await h.executor.newChat('nc1');
      assert.equal(created.ok, true);
      const newSid = (created.data as { sessionId: string }).sessionId;
      h.client.setSessionTitleError = new Error('transient title failure');
      const resNew = await h.executor.sendMessage('c5', '新建会话首句', { composerId: newSid });
      assert.equal(resNew.ok, true);
      assert.deepEqual(h.client.calls.setSessionTitle.at(-1), {
        sessionId: newSid,
        title: '新建会话首句',
      });
    }
    finally {
      h.cleanup();
    }
  });
});
