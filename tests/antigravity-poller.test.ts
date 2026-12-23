import type { ContentLiveRuntime } from '../packages/agent/src/content-runtime.js';
import type { HubClient, HubConversation, HubStep, HubTrajectorySummary } from '../packages/agent/src/drivers/antigravity/client.js';
import type { HubContext, HubHeads } from '../packages/agent/src/drivers/antigravity/context.js';
import type { HubDaemon } from '../packages/agent/src/drivers/antigravity/discovery.js';
import type { CursorState } from '../packages/protocol/src/index.js';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { HubControls } from '../packages/agent/src/drivers/antigravity/controls.js';
import { HubPoller } from '../packages/agent/src/drivers/antigravity/poller.js';

interface FakeHubState {
  heads: HubHeads | null;
  steps: Map<string, HubStep[]>;
  /** Conversations whose steps read behaves like the Hub marked them missing. */
  missing: Set<string>;
  /** Conversations whose steps read fails without marking them missing. */
  stepsUnavailable: Set<string>;
  /** Each STEPS request consumes one gate and waits for it before responding. */
  stepGates: Array<Promise<void>>;
  daemon: HubDaemon | null;
  client: HubClient | null;
  refreshHeadsCalls: number;
  refreshStepsCalls: Array<{ cid: string; tail: boolean }>;
}

function createFakeContext(init: {
  heads?: HubHeads | null;
  daemon?: HubDaemon | null;
  client?: HubClient | null;
} = {}): { context: HubContext; state: FakeHubState } {
  const state: FakeHubState = {
    heads: init.heads ?? null,
    steps: new Map(),
    missing: new Set(),
    stepsUnavailable: new Set(),
    stepGates: [],
    daemon: init.daemon ?? null,
    client: init.client ?? null,
    refreshHeadsCalls: 0,
    refreshStepsCalls: [],
  };

  const context: HubContext = {
    refreshHeads: async () => {
      state.refreshHeadsCalls++;
      return state.heads;
    },
    refreshSteps: async (cid, opts) => {
      state.refreshStepsCalls.push({ cid, tail: opts?.tail === true });
      const gate = state.stepGates.shift();
      if (gate !== undefined)
        await gate;
      if (state.missing.has(cid)) {
        state.steps.delete(cid);
        return null;
      }
      if (state.stepsUnavailable.has(cid))
        return null;
      const steps = state.steps.get(cid) ?? [];
      state.steps.set(cid, steps);
      return steps;
    },
    invalidate: () => {},
    markMissing: (cid) => {
      state.missing.add(cid);
      state.steps.delete(cid);
    },
    headsSnapshot: () => state.heads,
    stepsSnapshot: cid => state.steps.get(cid) ?? null,
    signal: () => 0,
    knownMissing: () => state.missing,
    health: () => ({ ok: true, rootPath: '/hub/daemon' }),
    discover: () => state.daemon,
    client: () => state.client,
  };

  return { context, state };
}

function createRuntime(initial: string | null = null): {
  runtime: Pick<ContentLiveRuntime, 'getActiveSession'>;
  set: (id: string | null) => void;
} {
  let active = initial;
  return {
    runtime: { getActiveSession: () => active },
    set: (id) => {
      active = id;
    },
  };
}

function daemon(httpsPort = 50_347): HubDaemon {
  return {
    pid: 123,
    httpsPort,
    httpPort: httpsPort + 1,
    csrfToken: 'tok',
    version: '2.37.0',
    path: '/tmp/hub.json',
  };
}

function fakeClient(get: (id: string) => Promise<HubConversation | null>): HubClient {
  return { getConversation: get } as unknown as HubClient;
}

function conversation(id: string, overrides: Partial<HubConversation> = {}): HubConversation {
  return { id, ...overrides };
}

function heads(
  conversations: HubConversation[],
  summaries: Record<string, HubTrajectorySummary> = {},
): HubHeads {
  return { conversations, summaries };
}

function userStep(text: string): HubStep {
  return {
    type: 'CORTEX_STEP_TYPE_USER_INPUT',
    status: 'CORTEX_STEP_STATUS_DONE',
    userInput: { items: [{ text }] },
  };
}

function plannerStep(text: string, status = 'CORTEX_STEP_STATUS_DONE'): HubStep {
  return {
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status,
    plannerResponse: { modifiedResponse: text },
  };
}

function askStep(question: string, options: string[] = ['A', 'B']): HubStep {
  return {
    type: 'CORTEX_STEP_TYPE_ASK_QUESTION',
    status: 'CORTEX_STEP_STATUS_WAITING',
    requestedInteraction: {
      askQuestion: {
        questions: [{
          question,
          options: options.map((text, index) => ({ id: String(index + 1), text })),
        }],
      },
    },
  };
}

function permissionStep(description = '需要授权'): HubStep {
  return {
    type: 'CORTEX_STEP_TYPE_CODE_ACTION',
    status: 'CORTEX_STEP_STATUS_WAITING',
    requestedInteraction: { permission: { actionDescription: description } },
  };
}

function runningToolStep(): HubStep {
  return {
    type: 'CORTEX_STEP_TYPE_RUN_COMMAND',
    status: 'CORTEX_STEP_STATUS_RUNNING',
    runCommand: { commandLine: 'pnpm test' },
  };
}

function systemStep(): HubStep {
  return {
    type: 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE',
    status: 'CORTEX_STEP_STATUS_DONE',
  };
}

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
}

function defer(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = 500): Promise<void> {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs)
      throw new Error('timed out waiting for condition');
    await delay(5);
  }
}

describe('HubPoller interactions', () => {
  it('maps RUNNING + waiting ask_question to waiting_approval', async () => {
    const { context, state } = createFakeContext({
      heads: heads([conversation('conv-1', { state: { runState: 'RUN_STATE_RUNNING' } })]),
    });
    state.steps.set('conv-1', [userStep('帮我选一个'), askStep('今天选 A 还是 B？')]);
    const poller = new HubPoller({ context, runtime: createRuntime().runtime, now: () => 1 });
    poller.setConnected(true);

    await poller.pollOnce('conv-1');

    const current = poller.state();
    assert.equal(current.agentStatus, 'waiting_approval');
    assert.equal(current.questionnaire?.questions[0].text, '今天选 A 还是 B？');
    assert.deepEqual(current.pendingApprovals, []);
    assert.equal(current.inputAvailable, false);
    assert.ok(state.refreshStepsCalls.some(call => call.cid === 'conv-1' && call.tail));
  });

  it('maps RUNNING + waiting permission to waiting_approval with approvals', async () => {
    const { context, state } = createFakeContext({
      heads: heads([conversation('conv-1', { state: { runState: 'RUN_STATE_RUNNING' } })]),
    });
    state.steps.set('conv-1', [userStep('跑一下'), permissionStep('执行 pnpm test')]);
    const poller = new HubPoller({ context, runtime: createRuntime().runtime, now: () => 1 });
    poller.setConnected(true);

    await poller.pollOnce('conv-1');

    const current = poller.state();
    assert.equal(current.agentStatus, 'waiting_approval');
    assert.equal(current.pendingApprovals.length, 1);
    assert.equal(current.pendingApprovals[0].interaction?.kind, 'permission');
    assert.equal(current.questionnaire, null);
    // Only a questionnaire blocks the composer; a permission card does not.
    assert.equal(current.inputAvailable, true);
  });

  it('maps IDLE to idle and clears stale approvals and questionnaire', async () => {
    const { context, state } = createFakeContext({
      heads: heads([conversation('conv-1', { state: { runState: 'RUN_STATE_RUNNING' } })]),
    });
    state.steps.set('conv-1', [userStep('跑一下'), permissionStep()]);
    const poller = new HubPoller({ context, runtime: createRuntime().runtime, now: () => 1 });
    poller.setConnected(true);

    await poller.pollOnce('conv-1');
    assert.equal(poller.state().agentStatus, 'waiting_approval');

    state.heads = heads([conversation('conv-1', { state: { runState: 'RUN_STATE_IDLE' } })]);
    state.steps.set('conv-1', [userStep('跑一下'), plannerStep('完成了')]);
    await poller.pollOnce('conv-1');

    const current = poller.state();
    assert.equal(current.agentStatus, 'idle');
    assert.deepEqual(current.pendingApprovals, []);
    assert.equal(current.questionnaire, null);
    assert.equal(current.inputAvailable, true);
  });
});

describe('HubPoller chat tabs', () => {
  it('maps conversations and summaries-only rows to chatTabs', async () => {
    const { context, state } = createFakeContext({
      heads: heads([
        conversation('conv-1', {
          annotations: { title: 'Fix the bug' },
          state: { summary: 'ignored summary', runState: 'RUN_STATE_RUNNING' },
        }),
        conversation('conv-2', {
          state: { summary: 'Second line\nmore text', runState: 'RUN_STATE_IDLE' },
        }),
        conversation('conv-3', { state: { runState: 'RUN_STATE_DONE' } }),
        conversation('long', { annotations: { title: 'x'.repeat(200) } }),
      ], {
        'conv-old': { status: 'CASCADE_RUN_STATUS_IDLE', stepCount: 7 },
      }),
    });
    state.steps.set('conv-1', [userStep('hello')]);
    const poller = new HubPoller({ context, runtime: createRuntime().runtime, now: () => 1 });

    await poller.pollOnce('conv-1');

    const tabs = poller.state().chatTabs;
    assert.deepEqual(tabs.map(tab => tab.composerId), ['conv-1', 'conv-2', 'conv-3', 'long', 'conv-old']);
    assert.equal(tabs[0].title, 'Fix the bug');
    assert.equal(tabs[0].status, 'generating');
    assert.equal(tabs[0].isActive, true);
    assert.equal(tabs[0].windowId, 'hub');
    assert.equal(tabs[0].selectorPath, '');
    assert.equal(tabs[1].title, 'Second line');
    assert.equal(tabs[1].status, 'idle');
    assert.equal(tabs[1].isActive, false);
    assert.equal(tabs[2].status, 'unknown');
    assert.equal(tabs[3].title.length, 120);
    assert.equal(tabs[4].title, 'Untitled Conversation');
    assert.equal(tabs[4].status, 'idle');
  });

  it('reads trajectory summary title for summary-only rows and falls back to Untitled Conversation instead of raw UUID', async () => {
    const { context, state } = createFakeContext({
      heads: heads([
        conversation('ecab3050-5139-4f83-a46e-9a732caf448d', {
          annotations: {},
          state: { runState: 'RUN_STATE_IDLE' },
        }),
      ], {
        'cf615282-f552-4b22-87a7-b6808ebbc59a': {
          status: 'CASCADE_RUN_STATUS_IDLE',
          stepCount: 424,
          summary: 'Niche Website Market Research And Monetization',
        },
      }),
    });
    state.steps.set('ecab3050-5139-4f83-a46e-9a732caf448d', [userStep('hello')]);
    const poller = new HubPoller({ context, runtime: createRuntime().runtime, now: () => 1 });

    await poller.pollOnce('ecab3050-5139-4f83-a46e-9a732caf448d');

    const tabs = poller.state().chatTabs;
    assert.equal(tabs.find(t => t.composerId === 'ecab3050-5139-4f83-a46e-9a732caf448d')?.title, 'Untitled Conversation');
    assert.equal(
      tabs.find(t => t.composerId === 'cf615282-f552-4b22-87a7-b6808ebbc59a')?.title,
      'Niche Website Market Research And Monetization',
    );
  });

  it('filters subagent conversations and trajectories, skips running subagents in defaultActive, and still learns workspace from subagent summaries', async () => {
    const { context, state } = createFakeContext({
      daemon: daemon(),
      heads: heads([
        conversation('sub-page', {
          state: { summary: 'subagent prompt', runState: 'RUN_STATE_RUNNING' },
          metadata: { projectId: 'proj-1', rootConversationId: 'root-1' },
        }),
        conversation('root-1', {
          annotations: { title: 'Main Task' },
          state: { runState: 'RUN_STATE_IDLE' },
          metadata: { projectId: 'proj-1', rootConversationId: 'root-1' },
        }),
      ], {
        'sub-traj': {
          status: 'CASCADE_RUN_STATUS_RUNNING',
          workspaces: [{ workspaceFolderAbsoluteUri: 'file:///Users/dev/my-awesome-skills' }],
          trajectoryMetadata: {
            projectId: 'proj-1',
            parentConversationId: 'root-1',
            rootConversationId: 'root-1',
            nestingDepth: 1,
            subagentSpec: { role: 'Helper' },
          },
        },
      }),
    });
    state.steps.set('root-1', [userStep('hello')]);
    const poller = new HubPoller({ context, runtime: createRuntime().runtime, now: () => 1 });

    await poller.pollOnce();

    // Must not default-select a running subagent.
    assert.equal(poller.active(), 'root-1');
    const wins = poller.windows();
    assert.equal(wins.length, 1);
    assert.equal(wins[0].id, 'hub:project:proj-1');
    // Still learned workspace name from subagent trajectory metadata!
    assert.equal(wins[0].title, 'my-awesome-skills');
    assert.deepEqual(wins[0].chatTabs?.map(t => t.composerId), ['root-1']);
  });

  it('surfaces running descendant subagents as backgroundRunning tabs with role/count labels and clears on completion', async () => {
    const { context, state } = createFakeContext({
      daemon: daemon(),
      heads: heads([
        conversation('root-1', {
          annotations: { title: 'Main Task' },
          state: { runState: 'RUN_STATE_IDLE' },
          metadata: { projectId: 'proj-1', rootConversationId: 'root-1' },
        }),
        conversation('root-other', {
          annotations: { title: 'Other Project' },
          state: { runState: 'RUN_STATE_IDLE' },
          metadata: { projectId: 'proj-2', rootConversationId: 'root-other' },
        }),
      ], {
        'root-1': { status: 'CASCADE_RUN_STATUS_IDLE' },
        'root-other': { status: 'CASCADE_RUN_STATUS_IDLE' },
        'sub-1': {
          status: 'CASCADE_RUN_STATUS_RUNNING',
          trajectoryMetadata: {
            projectId: 'proj-1',
            parentConversationId: 'root-1',
            rootConversationId: 'root-1',
            nestingDepth: 1,
            subagentSpec: { typeName: 'research', role: 'Code Reviewer' },
          },
        },
        'sub-other': {
          status: 'CASCADE_RUN_STATUS_RUNNING',
          trajectoryMetadata: {
            projectId: 'proj-2',
            parentConversationId: 'root-other',
            rootConversationId: 'root-other',
            nestingDepth: 1,
            subagentSpec: { typeName: 'research', role: 'Background Helper' },
          },
        },
      }),
    });
    state.steps.set('root-1', [userStep('hello'), plannerStep('dispatched')]);
    const poller = new HubPoller({ context, runtime: createRuntime().runtime, now: () => 1 });

    await poller.pollOnce('root-1');
    const activeTab = poller.state().chatTabs.find(t => t.composerId === 'root-1');
    assert.equal(activeTab?.status, 'generating');
    assert.equal(activeTab?.backgroundRunning, true);
    assert.equal(activeTab?.backgroundLabel, '子 Agent 运行中 · Code Reviewer');
    assert.equal(poller.state().agentStatus, 'idle');

    // Non-active project windows also show their running-subagent tabs as generating.
    const otherTab = poller.windows()
      .flatMap(w => w.chatTabs ?? [])
      .find(t => t.composerId === 'root-other');
    assert.equal(otherTab?.status, 'generating');
    assert.equal(otherTab?.backgroundRunning, true);
    assert.equal(otherTab?.backgroundLabel, '子 Agent 运行中 · Background Helper');

    // Two concurrent running subagents summarize by count.
    state.heads = heads([
      conversation('root-1', {
        annotations: { title: 'Main Task' },
        state: { runState: 'RUN_STATE_IDLE' },
        metadata: { projectId: 'proj-1', rootConversationId: 'root-1' },
      }),
    ], {
      'root-1': { status: 'CASCADE_RUN_STATUS_IDLE' },
      'sub-1': {
        status: 'CASCADE_RUN_STATUS_RUNNING',
        trajectoryMetadata: { parentConversationId: 'root-1', rootConversationId: 'root-1', nestingDepth: 1, subagentSpec: { role: 'Code Reviewer' } },
      },
      'sub-2': {
        status: 'CASCADE_RUN_STATUS_RUNNING',
        trajectoryMetadata: { parentConversationId: 'root-1', rootConversationId: 'root-1', nestingDepth: 1, subagentSpec: { role: 'Test Runner' } },
      },
    });
    await poller.pollOnce('root-1');
    const multiTab = poller.state().chatTabs.find(t => t.composerId === 'root-1');
    assert.equal(multiTab?.status, 'generating');
    assert.equal(multiTab?.backgroundRunning, true);
    assert.equal(multiTab?.backgroundLabel, '2 个子 Agent 运行中');

    // When the parent itself is RUNNING, it is directly running (not background-only).
    state.heads = heads([
      conversation('root-1', {
        annotations: { title: 'Main Task' },
        state: { runState: 'RUN_STATE_RUNNING' },
        metadata: { projectId: 'proj-1', rootConversationId: 'root-1' },
      }),
    ], {
      'root-1': { status: 'CASCADE_RUN_STATUS_RUNNING' },
      'sub-1': {
        status: 'CASCADE_RUN_STATUS_RUNNING',
        trajectoryMetadata: { parentConversationId: 'root-1', rootConversationId: 'root-1', nestingDepth: 1, subagentSpec: { role: 'Code Reviewer' } },
      },
    });
    await poller.pollOnce('root-1');
    const ownRunningTab = poller.state().chatTabs.find(t => t.composerId === 'root-1');
    assert.equal(ownRunningTab?.status, 'generating');
    assert.equal(ownRunningTab?.backgroundRunning, undefined);
    assert.equal(ownRunningTab?.backgroundLabel, undefined);

    // Once all subagents finish and parent is idle, tab returns to idle.
    state.heads = heads([
      conversation('root-1', {
        annotations: { title: 'Main Task' },
        state: { runState: 'RUN_STATE_IDLE' },
        metadata: { projectId: 'proj-1', rootConversationId: 'root-1' },
      }),
    ], {
      'root-1': { status: 'CASCADE_RUN_STATUS_IDLE' },
      'sub-1': {
        status: 'CASCADE_RUN_STATUS_IDLE',
        trajectoryMetadata: { parentConversationId: 'root-1', rootConversationId: 'root-1', nestingDepth: 1 },
      },
    });
    await poller.pollOnce('root-1');
    const doneTab = poller.state().chatTabs.find(t => t.composerId === 'root-1');
    assert.equal(doneTab?.status, 'idle');
    assert.equal(doneTab?.backgroundRunning, undefined);
    assert.equal(doneTab?.backgroundLabel, undefined);
  });
});

describe('HubPoller active selection', () => {
  it('defaults to the first RUNNING conversation', async () => {
    const { context, state } = createFakeContext({
      heads: heads([
        conversation('conv-1', { state: { runState: 'RUN_STATE_IDLE' } }),
        conversation('conv-2', { state: { runState: 'RUN_STATE_RUNNING' } }),
        conversation('conv-3', { state: { runState: 'RUN_STATE_IDLE' } }),
      ]),
    });
    state.steps.set('conv-2', [userStep('hello')]);
    const poller = new HubPoller({ context, runtime: createRuntime().runtime, now: () => 1 });

    await poller.pollOnce();

    assert.equal(poller.active(), 'conv-2');
    assert.equal(poller.state().activeComposerId, 'conv-2');
  });

  it('defaults to a root conversation with a running subagent when no root itself is running', async () => {
    const { context, state } = createFakeContext({
      heads: heads([
        conversation('conv-1', { state: { runState: 'RUN_STATE_IDLE' } }),
        conversation('conv-2', { state: { runState: 'RUN_STATE_IDLE' } }),
      ], {
        'sub-of-2': {
          status: 'CASCADE_RUN_STATUS_RUNNING',
          trajectoryMetadata: {
            parentConversationId: 'conv-2',
            rootConversationId: 'conv-2',
            nestingDepth: 1,
          },
        },
      }),
    });
    state.steps.set('conv-2', [userStep('hello')]);
    const poller = new HubPoller({ context, runtime: createRuntime().runtime, now: () => 1 });

    await poller.pollOnce();

    assert.equal(poller.active(), 'conv-2');
    assert.equal(poller.state().activeComposerId, 'conv-2');
  });

  it('falls back to the first conversation when none are RUNNING', async () => {
    const { context, state } = createFakeContext({
      heads: heads([
        conversation('conv-1', { state: { runState: 'RUN_STATE_IDLE' } }),
        conversation('conv-2', { state: { runState: 'RUN_STATE_DONE' } }),
      ]),
    });
    state.steps.set('conv-1', [userStep('hello')]);
    const poller = new HubPoller({ context, runtime: createRuntime().runtime, now: () => 1 });

    await poller.pollOnce();

    assert.equal(poller.active(), 'conv-1');
  });

  it('prefers the runtime active over a local selection', async () => {
    const { context, state } = createFakeContext({
      heads: heads([
        conversation('conv-1', { state: { runState: 'RUN_STATE_IDLE' } }),
        conversation('conv-runtime', { state: { runState: 'RUN_STATE_IDLE' } }),
      ]),
    });
    state.steps.set('conv-1', [userStep('local')]);
    state.steps.set('conv-runtime', [userStep('runtime')]);
    const { runtime } = createRuntime('conv-runtime');
    const poller = new HubPoller({ context, runtime, now: () => 1 });
    poller.setActive('conv-1');

    assert.equal(poller.active(), 'conv-runtime');

    await poller.pollOnce('conv-1');

    assert.equal(poller.active(), 'conv-runtime');
    assert.equal(poller.state().activeComposerId, 'conv-runtime');
  });
});

describe('HubPoller conversations outside heads', () => {
  it('adds a synthetic tab for an active conversation outside heads', async () => {
    const { context } = createFakeContext({
      heads: heads([conversation('recent', { state: { runState: 'RUN_STATE_IDLE' } })]),
      client: fakeClient(async id => id === 'old-1'
        ? conversation('old-1', { annotations: { title: 'Old session' }, state: { runState: 'RUN_STATE_IDLE' } })
        : null),
    });
    const poller = new HubPoller({ context, runtime: createRuntime().runtime, now: () => 1 });

    await poller.pollOnce('old-1');

    const tabs = poller.state().chatTabs;
    const synthetic = tabs.find(tab => tab.composerId === 'old-1');
    assert.ok(synthetic);
    assert.equal(synthetic.title, 'Old session');
    assert.equal(synthetic.isActive, true);
    assert.equal(poller.active(), 'old-1');
  });

  it('clears the local active when GetConversation returns 404 and composes the fallback', async () => {
    const { context, state } = createFakeContext({
      heads: heads([conversation('recent', { state: { runState: 'RUN_STATE_IDLE' } })]),
      client: fakeClient(async () => null),
    });
    state.stepsUnavailable.add('gone');
    const poller = new HubPoller({ context, runtime: createRuntime().runtime, now: () => 1 });

    await poller.pollOnce('gone');

    assert.notEqual(poller.active(), 'gone');
    assert.equal(poller.active(), 'recent');
    assert.equal(poller.state().activeComposerId, 'recent');
    assert.ok(!poller.state().chatTabs.some(tab => tab.composerId === 'gone'));
    // A GetConversation 404 is authoritative even without a steps read.
    assert.ok(state.missing.has('gone'));
  });

  it('clears the local active when the context already knows it is missing', async () => {
    const { context, state } = createFakeContext({
      heads: heads([conversation('recent', { state: { runState: 'RUN_STATE_IDLE' } })]),
    });
    state.missing.add('gone');
    const poller = new HubPoller({ context, runtime: createRuntime().runtime, now: () => 1 });

    await poller.pollOnce('gone');

    assert.notEqual(poller.active(), 'gone');
    assert.equal(poller.active(), 'recent');
    assert.equal(poller.state().activeComposerId, 'recent');
  });
});

describe('HubPoller dropped active guard', () => {
  it('does not return a runtime active that returned 404 and recovers on the next poll', async () => {
    const { context, state } = createFakeContext({
      heads: heads([
        conversation('conv-1', { state: { runState: 'RUN_STATE_IDLE' } }),
        conversation('conv-2', { state: { runState: 'RUN_STATE_IDLE' } }),
      ]),
      client: fakeClient(async () => null),
    });
    state.steps.set('conv-1', [userStep('one')]);
    state.steps.set('conv-2', [userStep('two')]);
    state.stepsUnavailable.add('gone');
    const { runtime, set } = createRuntime('gone');
    const poller = new HubPoller({ context, runtime, now: () => 1 });

    await poller.pollOnce();

    assert.equal(poller.active(), 'conv-1');
    assert.equal(poller.state().activeComposerId, 'conv-1');

    // The next poll leaves the dead runtime id alone and uses the fallback.
    await poller.pollOnce();
    assert.equal(poller.state().activeComposerId, 'conv-1');
    assert.equal(state.refreshStepsCalls.filter(call => call.cid === 'gone').length, 1);

    set('conv-2');
    assert.equal(poller.active(), 'conv-2');
    await poller.pollOnce();
    assert.equal(poller.state().activeComposerId, 'conv-2');
  });

  it('skips a dropped id when defaultActive picks the active conversation', async () => {
    const { context, state } = createFakeContext({
      heads: heads([
        conversation('gone', { state: { runState: 'RUN_STATE_RUNNING' } }),
        conversation('conv-1', { state: { runState: 'RUN_STATE_IDLE' } }),
      ]),
    });
    state.steps.set('conv-1', [userStep('one')]);
    state.missing.add('gone');
    const poller = new HubPoller({ context, runtime: createRuntime('gone').runtime, now: () => 1 });

    await poller.pollOnce();
    assert.equal(poller.active(), 'conv-1');
    assert.equal(poller.state().activeComposerId, 'conv-1');
  });

  it('filters a dropped id from chatTabs even while heads still lists it', async () => {
    const { context, state } = createFakeContext({
      heads: heads([
        conversation('gone', { state: { runState: 'RUN_STATE_RUNNING' } }),
        conversation('conv-1', { state: { runState: 'RUN_STATE_IDLE' } }),
      ]),
    });
    state.steps.set('conv-1', [userStep('one')]);
    state.missing.add('gone');
    const poller = new HubPoller({ context, runtime: createRuntime('gone').runtime, now: () => 1 });

    await poller.pollOnce();

    assert.deepEqual(poller.state().chatTabs.map(tab => tab.composerId), ['conv-1']);
  });

  it('setActive re-enables a dropped id so the next poll validates it again', async () => {
    const { context, state } = createFakeContext({
      heads: heads([
        conversation('gone', { state: { runState: 'RUN_STATE_IDLE' } }),
        conversation('conv-1', { state: { runState: 'RUN_STATE_IDLE' } }),
      ]),
    });
    state.steps.set('conv-1', [userStep('one')]);
    state.missing.add('gone');
    const poller = new HubPoller({ context, runtime: createRuntime('gone').runtime, now: () => 1 });

    await poller.pollOnce();
    assert.equal(state.refreshStepsCalls.filter(call => call.cid === 'gone').length, 1);

    // The user explicitly switches back: allow the next round to re-check it.
    state.missing.delete('gone');
    state.steps.set('gone', [userStep('back')]);
    poller.setActive('gone');
    await poller.pollOnce();

    assert.equal(poller.active(), 'gone');
    assert.equal(poller.state().activeComposerId, 'gone');
    assert.equal(state.refreshStepsCalls.filter(call => call.cid === 'gone').length, 2);
    assert.ok(poller.state().chatTabs.some(tab => tab.composerId === 'gone'));
  });
});

describe('HubPoller windows', () => {
  it('keeps windows out of CursorState and returns them from windows()', async () => {
    const { context, state } = createFakeContext({
      heads: heads([conversation('conv-1', { state: { runState: 'RUN_STATE_IDLE' } })]),
      daemon: daemon(51_234),
    });
    state.steps.set('conv-1', [userStep('hello')]);
    const poller = new HubPoller({ context, runtime: createRuntime().runtime, now: () => 1 });

    await poller.pollOnce('conv-1');

    const current = poller.state();
    assert.deepEqual(current.windows, []);
    assert.equal(current.activeWindowId, 'hub');

    const windows = poller.windows();
    assert.equal(windows.length, 1);
    assert.equal(windows[0].id, 'hub');
    assert.equal(windows[0].title, 'Antigravity Hub');
    assert.equal(windows[0].url, 'https://127.0.0.1:51234/');
    assert.equal(windows[0].kind, 'project');
    assert.equal(windows[0].chatTabs?.[0].composerId, 'conv-1');

    state.daemon = null;
    assert.equal(poller.windows()[0].url, '');
  });
});

describe('HubPoller drafts', () => {
  it('marks only an active conversation with a confirmed empty snapshot as a draft', async () => {
    const { context, state } = createFakeContext({
      heads: heads([
        conversation('draft', { state: { runState: 'RUN_STATE_IDLE' } }),
        conversation('old-empty', { state: { runState: 'RUN_STATE_IDLE' } }),
        conversation('old-filled', { state: { runState: 'RUN_STATE_IDLE' } }),
      ]),
    });
    state.steps.set('old-filled', [userStep('hello')]);
    state.stepsUnavailable.add('old-empty');
    const poller = new HubPoller({ context, runtime: createRuntime().runtime, now: () => 1 });

    await poller.pollOnce('draft');
    assert.equal(poller.state().chatTabs.find(tab => tab.composerId === 'draft')?.isDraft, true);

    // No snapshot is not evidence of an empty old session.
    await poller.pollOnce('old-empty');
    assert.equal(poller.state().chatTabs.find(tab => tab.composerId === 'old-empty')?.isDraft, false);

    await poller.pollOnce('old-filled');
    assert.equal(poller.state().chatTabs.find(tab => tab.composerId === 'old-filled')?.isDraft, false);
  });

  it('falls back to summary stepCount when a steps read has no snapshot', async () => {
    const { context, state } = createFakeContext({
      heads: heads([
        conversation('new-empty', { state: { runState: 'RUN_STATE_RUNNING' } }),
        conversation('old-filled', { state: { runState: 'RUN_STATE_IDLE' } }),
      ], {
        'new-empty': { stepCount: 0 },
        'old-filled': { stepCount: 4 },
      }),
    });
    state.stepsUnavailable.add('new-empty');
    state.stepsUnavailable.add('old-filled');
    const poller = new HubPoller({ context, runtime: createRuntime().runtime, now: () => 1 });

    await poller.pollOnce('new-empty');
    assert.equal(poller.state().chatTabs.find(tab => tab.composerId === 'new-empty')?.isDraft, true);

    await poller.pollOnce('old-filled');
    assert.equal(poller.state().chatTabs.find(tab => tab.composerId === 'old-filled')?.isDraft, false);
  });

  it('treats a SYSTEM-only snapshot as an empty draft', async () => {
    const { context, state } = createFakeContext({
      heads: heads([conversation('system-only', { state: { runState: 'RUN_STATE_RUNNING' } })]),
    });
    state.steps.set('system-only', [systemStep()]);
    const poller = new HubPoller({ context, runtime: createRuntime().runtime, now: () => 1 });

    await poller.pollOnce('system-only');

    assert.equal(poller.state().chatTabs.find(tab => tab.composerId === 'system-only')?.isDraft, true);
  });
});

describe('HubPoller pollOnce', () => {
  it('waits for the in-flight round, then runs a new one with the new active', async () => {
    const { context, state } = createFakeContext({
      heads: heads([
        conversation('conv-1', { state: { runState: 'RUN_STATE_IDLE' } }),
        conversation('conv-2', { state: { runState: 'RUN_STATE_IDLE' } }),
      ]),
    });
    state.steps.set('conv-1', [userStep('one')]);
    state.steps.set('conv-2', [userStep('two')]);
    const poller = new HubPoller({ context, runtime: createRuntime().runtime, now: () => 1 });

    const gate = defer();
    state.stepGates.push(gate.promise);

    const first = poller.pollOnce('conv-1');
    await waitFor(() => state.refreshStepsCalls.length === 1);
    const second = poller.pollOnce('conv-2');

    // The second call must wait behind the blocked round, not join its old state.
    await delay(10);
    assert.equal(state.refreshHeadsCalls, 1);

    gate.resolve();
    await Promise.all([first, second]);

    assert.equal(state.refreshHeadsCalls, 2);
    assert.equal(poller.state().activeComposerId, 'conv-2');
  });
});

describe('HubPoller failure tracking', () => {
  it('only backs off when the heads refresh fails, not when steps fail', async () => {
    const { context, state } = createFakeContext({
      heads: heads([conversation('conv-1', { state: { runState: 'RUN_STATE_IDLE' } })]),
    });
    state.stepsUnavailable.add('conv-1');
    const poller = new HubPoller({ context, runtime: createRuntime().runtime, now: () => 7 });

    await poller.pollOnce('conv-1');
    assert.equal(poller.lastFailureAt, null);

    state.heads = null;
    await poller.pollOnce('conv-1');
    assert.equal(poller.lastFailureAt, 7);
  });
});

describe('HubPoller interval', () => {
  it('pause stops automatic polling, manual pollOnce still works, resume restarts it', async () => {
    const { context, state } = createFakeContext({
      heads: heads([conversation('conv-1', { state: { runState: 'RUN_STATE_IDLE' } })]),
    });
    state.steps.set('conv-1', [userStep('hello')]);
    const poller = new HubPoller({ context, runtime: createRuntime().runtime, now: () => 1, pollIntervalMs: 10 });
    poller.setConnected(true);

    try {
      poller.start(() => {});
      await waitFor(() => state.refreshHeadsCalls >= 2);

      poller.pause();
      await delay(30);
      const pausedAt = state.refreshHeadsCalls;
      await delay(60);
      assert.equal(state.refreshHeadsCalls, pausedAt);

      await poller.pollOnce('conv-1');
      assert.equal(state.refreshHeadsCalls, pausedAt + 1);

      poller.resume();
      await waitFor(() => state.refreshHeadsCalls > pausedAt + 1);
    }
    finally {
      poller.stop();
    }
  });

  it('calls onState only when the state JSON changes', async () => {
    const { context, state } = createFakeContext({
      heads: heads([conversation('conv-1', { state: { runState: 'RUN_STATE_IDLE' } })]),
    });
    state.steps.set('conv-1', [userStep('hello')]);
    const poller = new HubPoller({ context, runtime: createRuntime().runtime, now: () => 1, pollIntervalMs: 1000 });
    const seen: CursorState[] = [];

    try {
      poller.start(current => seen.push(current));
      await poller.pollOnce('conv-1');
      await delay(10);
      assert.equal(seen.length, 1);

      await poller.pollOnce('conv-1');
      assert.equal(seen.length, 1);

      state.heads = heads([conversation('conv-1', { state: { runState: 'RUN_STATE_RUNNING' } })]);
      await poller.pollOnce('conv-1');
      assert.equal(seen.length, 2);
      assert.equal(seen[1].agentStatus, 'thinking');
    }
    finally {
      poller.stop();
    }
  });

  it('handles empty heads without throwing', async () => {
    const { context } = createFakeContext({ heads: heads([], {}) });
    const poller = new HubPoller({ context, runtime: createRuntime().runtime, now: () => 1 });

    await poller.pollOnce();

    assert.deepEqual(poller.state().chatTabs, []);
    assert.equal(poller.state().activeComposerId, '');
    assert.equal(poller.state().agentStatus, 'idle');
    assert.equal(poller.active(), null);
  });
});

describe('HubPoller agentStatus while RUNNING', () => {
  it('derives generating, thinking and running_tool from the last visible step', async () => {
    const { context, state } = createFakeContext({
      heads: heads([conversation('conv-1', { state: { runState: 'RUN_STATE_RUNNING' } })]),
    });
    state.steps.set('conv-1', [userStep('hello'), plannerStep('streaming text')]);
    const poller = new HubPoller({ context, runtime: createRuntime().runtime, now: () => 1 });

    await poller.pollOnce('conv-1');
    assert.equal(poller.state().agentStatus, 'generating');

    state.steps.set('conv-1', [userStep('hello'), plannerStep('')]);
    await poller.pollOnce('conv-1');
    assert.equal(poller.state().agentStatus, 'thinking');

    state.steps.set('conv-1', [userStep('hello'), runningToolStep(), plannerStep('')]);
    await poller.pollOnce('conv-1');
    assert.equal(poller.state().agentStatus, 'running_tool');

    state.heads = heads([conversation('conv-1', { state: { runState: 'RUN_STATE_DONE' } })]);
    state.steps.set('conv-1', [
      userStep('hello'),
      { type: 'CORTEX_STEP_TYPE_ERROR_MESSAGE', status: 'CORTEX_STEP_STATUS_ERROR', errorMessage: 'boom' },
      plannerStep(''),
    ]);
    await poller.pollOnce('conv-1');
    assert.equal(poller.state().agentStatus, 'error');
  });

  it('reports thinking when an empty PLANNER_RESPONSE trails an earlier completed PLANNER_RESPONSE while RUNNING', async () => {
    const { context, state } = createFakeContext({
      heads: heads([conversation('conv-1', { state: { runState: 'RUN_STATE_RUNNING' } })]),
    });
    state.steps.set('conv-1', [
      userStep('turn 1'),
      plannerStep('completed previous reply'),
      plannerStep('', 'CORTEX_STEP_STATUS_RUNNING'),
    ]);
    const poller = new HubPoller({ context, runtime: createRuntime().runtime, now: () => 1 });

    await poller.pollOnce('conv-1');
    assert.equal(poller.state().agentStatus, 'thinking');
  });

  it('refreshes synthetic tab metadata after TTL and emits switch immediately via emitSwitchNow', async () => {
    let now = 1_000;
    let runState = 'RUN_STATE_IDLE';
    let title = 'Old title';
    let getCalls = 0;
    const { context } = createFakeContext({
      heads: heads([conversation('recent', { state: { runState: 'RUN_STATE_IDLE' } })]),
      client: fakeClient(async (id) => {
        if (id !== 'old-1')
          return null;
        getCalls++;
        return conversation('old-1', { annotations: { title }, state: { runState } });
      }),
    });
    const poller = new HubPoller({ context, runtime: createRuntime().runtime, now: () => now });
    const seen: CursorState[] = [];
    poller.start(s => seen.push(s));
    try {
      await poller.pollOnce('old-1');
      assert.equal(getCalls, 1);
      assert.equal(poller.state().chatTabs.find(t => t.composerId === 'old-1')?.status, 'idle');

      // Advance past synthetic TTL -> refreshes runState and title.
      runState = 'RUN_STATE_RUNNING';
      title = 'Updated title';
      now += 3_000;
      await poller.pollOnce('old-1');
      assert.equal(getCalls, 2);
      const updated = poller.state().chatTabs.find(t => t.composerId === 'old-1');
      assert.equal(updated?.title, 'Updated title');
      assert.equal(updated?.status, 'generating');

      // emitSwitchNow pushes the new activeComposerId immediately without waiting for network I/O.
      poller.emitSwitchNow('recent');
      assert.equal(poller.state().activeComposerId, 'recent');
      assert.equal(seen.at(-1)?.activeComposerId, 'recent');
    }
    finally {
      poller.stop();
    }
  });

  it('wakes immediately on setConnected(true) instead of waiting out backoff', async () => {
    const { context, state } = createFakeContext({ heads: null });
    const poller = new HubPoller({ context, runtime: createRuntime().runtime, now: () => 1, pollIntervalMs: 500 });
    try {
      poller.start(() => {});
      await waitFor(() => state.refreshHeadsCalls >= 1);
      const before = state.refreshHeadsCalls;
      // Bring Hub online: setConnected(true) should cancel the 1s+ backoff timer and poll right away.
      state.heads = heads([conversation('conv-1', { state: { runState: 'RUN_STATE_IDLE' } })]);
      poller.setConnected(true);
      await waitFor(() => state.refreshHeadsCalls > before, 200);
      assert.equal(poller.state().activeComposerId, 'conv-1');
    }
    finally {
      poller.stop();
    }
  });

  it('groups conversations by project, learns workspace names, disambiguates duplicate basenames, and falls back to hub', async () => {
    const { context, state } = createFakeContext({
      daemon: daemon(),
      heads: heads(
        [
          conversation('c1', { annotations: { title: 'Task A' }, metadata: { projectId: '11111111-aaaa-bbbb-cccc-000000000001' } }),
          conversation('c2', { annotations: { title: 'Task B' }, metadata: { projectId: '22222222-aaaa-bbbb-cccc-000000000002' } }),
          conversation('c3', { annotations: { title: 'Task C' }, metadata: { projectId: '33333333-aaaa-bbbb-cccc-000000000003' } }),
          conversation('c4', { annotations: { title: 'Loose' }, metadata: { projectId: 'outside-of-project' } }),
        ],
        {
          c1: { status: 'CASCADE_RUN_STATUS_IDLE', workspaces: [{ workspaceFolderAbsoluteUri: 'file:///Users/dev/alpha/repo' }] },
          c2: { status: 'CASCADE_RUN_STATUS_IDLE', workspaces: [{ workspaceFolderAbsoluteUri: 'file:///Users/dev/beta/repo' }] },
          c5: { status: 'CASCADE_RUN_STATUS_IDLE', workspaces: [{ workspaceFolderAbsoluteUri: 'file:///Users/dev/alpha/repo' }] },
          c6: { status: 'CASCADE_RUN_STATUS_IDLE', workspaces: [{ workspaceFolderAbsoluteUri: 'file:///Users/dev/gamma/solo' }] },
        },
      ),
    });
    const poller = new HubPoller({ context, runtime: createRuntime().runtime, now: () => 1 });
    await poller.pollOnce('c2');

    const wins = poller.windows();
    assert.deepEqual(
      wins.map(w => ({ id: w.id, title: w.title, workspacePath: w.workspacePath, tabs: w.chatTabs?.map(t => t.composerId) })),
      [
        { id: 'hub:project:11111111-aaaa-bbbb-cccc-000000000001', title: 'alpha/repo', workspacePath: '/Users/dev/alpha/repo', tabs: ['c1', 'c5'] },
        { id: 'hub:project:22222222-aaaa-bbbb-cccc-000000000002', title: 'beta/repo', workspacePath: '/Users/dev/beta/repo', tabs: ['c2'] },
        { id: 'hub:project:33333333-aaaa-bbbb-cccc-000000000003', title: '项目 33333333', workspacePath: undefined, tabs: ['c3'] },
        { id: 'hub:ws:/Users/dev/gamma/solo', title: 'solo', workspacePath: '/Users/dev/gamma/solo', tabs: ['c6'] },
        { id: 'hub', title: '未归属项目', workspacePath: undefined, tabs: ['c4'] },
      ],
    );
    assert.equal(poller.activeWindowId(), 'hub:project:22222222-aaaa-bbbb-cccc-000000000002');
    assert.equal(poller.state().activeWindowId, 'hub:project:22222222-aaaa-bbbb-cccc-000000000002');
    assert.deepEqual(poller.state().chatTabs.map(t => t.composerId), ['c2']);

    // Even after c1 drops from summaries, project 1 remembers its learned workspace path and title.
    state.heads = heads(
      [conversation('c1', { annotations: { title: 'Task A' }, metadata: { projectId: '11111111-aaaa-bbbb-cccc-000000000001' } })],
      {},
    );
    await poller.pollOnce('c1');
    const remembered = poller.windows();
    assert.equal(remembered.length, 1);
    assert.equal(remembered[0].title, 'repo');
    assert.equal(remembered[0].workspacePath, '/Users/dev/alpha/repo');

    // Empty Hub returns a single fallback 'hub' window titled 'Antigravity Hub'.
    state.heads = heads([], {});
    await poller.pollOnce(null);
    assert.deepEqual(
      poller.windows().map(w => ({ id: w.id, title: w.title, tabs: w.chatTabs })),
      [{ id: 'hub', title: 'Antigravity Hub', tabs: [] }],
    );
    assert.equal(poller.activeWindowId(), 'hub');
  });

  it('always places ungrouped hub window after project windows even when an ungrouped conversation is most recent', async () => {
    const { context } = createFakeContext({
      daemon: daemon(),
      heads: heads(
        [
          conversation('loose-newest', { annotations: { title: 'Loose' }, metadata: { projectId: 'outside-of-project' } }),
          conversation('proj-1-chat', { annotations: { title: 'In Project' }, metadata: { projectId: 'proj-1' } }),
        ],
        {
          'proj-1-chat': { status: 'CASCADE_RUN_STATUS_IDLE', workspaces: [{ workspaceFolderAbsoluteUri: 'file:///Users/dev/lifeline' }] },
        },
      ),
    });
    const poller = new HubPoller({ context, runtime: createRuntime().runtime, now: () => 1 });
    await poller.pollOnce('loose-newest');

    assert.deepEqual(
      poller.windows().map(w => ({ id: w.id, title: w.title })),
      [
        { id: 'hub:project:proj-1', title: 'lifeline' },
        { id: 'hub', title: '未归属项目' },
      ],
    );
  });

  it('populates composerQueue from WAITING/PENDING USER_INPUT steps and does not flag a queued-only session as draft', async () => {
    const { context, state } = createFakeContext({
      daemon: daemon(),
      heads: heads([conversation('c1', { state: { runState: 'RUN_STATE_RUNNING' } })]),
    });
    state.steps.set('c1', [
      {
        type: 'CORTEX_STEP_TYPE_USER_INPUT',
        status: 'CORTEX_STEP_STATUS_WAITING',
        idx: 0,
        userInput: { items: [{ text: 'queued first' }] },
      },
    ]);
    const poller = new HubPoller({ context, runtime: createRuntime().runtime, now: () => 1 });
    await poller.pollOnce('c1');

    assert.deepEqual(poller.state().composerQueue, {
      items: [{ id: 'step:0', text: 'queued first' }],
      queueLabel: '1 Queued',
    });
    assert.equal(poller.state().chatTabs[0]?.isDraft, false);

    // Once the queued step finishes, composerQueue clears.
    state.steps.set('c1', [
      {
        type: 'CORTEX_STEP_TYPE_USER_INPUT',
        status: 'CORTEX_STEP_STATUS_DONE',
        idx: 0,
        userInput: { items: [{ text: 'queued first' }] },
      },
    ]);
    await poller.pollOnce('c1');
    assert.deepEqual(poller.state().composerQueue, { items: [] });
  });

  it('derives state.model with selection > steps > catalog default > hidden, and survives unknown enum', async () => {
    const controls = new HubControls();
    const fakeHubClient = {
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
    } as unknown as HubClient;
    const { context, state } = createFakeContext({
      daemon: daemon(),
      client: fakeHubClient,
      heads: heads([conversation('c1', { state: { runState: 'RUN_STATE_IDLE' } })]),
    });
    context.controls = controls;

    const poller = new HubPoller({ context, runtime: createRuntime().runtime, now: () => 1 });
    // Before catalog or steps exist, model stays hidden (empty currentId).
    await poller.pollOnce('c1');
    assert.deepEqual(poller.state().model, { current: 'Auto', currentId: '' });

    // Loading catalog supplies defaultOverrideModelConfig for an empty conversation.
    await controls.catalog(fakeHubClient);
    await poller.pollOnce('c1');
    assert.deepEqual(poller.state().model, {
      current: 'Gemini 4 Neon High',
      currentId: 'MODEL_PLACEHOLDER_M532',
    });

    // Steps' last PLANNER_RESPONSE modelUsage overrides catalog default.
    state.steps.set('c1', [
      {
        type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
        status: 'CORTEX_STEP_STATUS_DONE',
        idx: 0,
        metadata: { modelUsage: { model: 'MODEL_PLACEHOLDER_M535' } },
        plannerResponse: { response: 'hi' },
      },
    ]);
    await poller.pollOnce('c1');
    assert.deepEqual(poller.state().model, {
      current: 'Gemini 4 Neon Extra High',
      currentId: 'MODEL_PLACEHOLDER_M535',
    });

    // Unknown/retired model enum falls back to raw id without crashing.
    state.steps.set('c1', [
      {
        type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
        status: 'CORTEX_STEP_STATUS_DONE',
        idx: 0,
        metadata: { modelUsage: { model: 'MODEL_RETIRED_M1' } },
        plannerResponse: { response: 'old' },
      },
    ]);
    await poller.pollOnce('c1');
    assert.deepEqual(poller.state().model, {
      current: 'MODEL_RETIRED_M1',
      currentId: 'MODEL_RETIRED_M1',
    });

    // Explicit sticky selection wins over steps and triggers recompose via controlsVersion even when heads/steps are unchanged.
    controls.setSelection('c1', { id: 'MODEL_PLACEHOLDER_M532', label: 'Gemini 4 Neon High' });
    await poller.pollOnce('c1');
    assert.deepEqual(poller.state().model, {
      current: 'Gemini 4 Neon High',
      currentId: 'MODEL_PLACEHOLDER_M532',
    });
  });

  it('derives state.permission from conversation override and global preset, and keeps prefetch failures silent', async () => {
    const controls = new HubControls();
    let failPrefetch = true;
    const fakeHubClient = {
      getCascadeModelConfigData: async () => {
        if (failPrefetch)
          throw new Error('catalog unavailable');
        return {
          clientModelConfigs: [{ label: 'Gemini 4 Neon (High)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M532' } }],
          defaultOverrideModelConfig: { modelOrAlias: { model: 'MODEL_PLACEHOLDER_M532' } },
        };
      },
      getPermissionSettings: async () => {
        if (failPrefetch)
          throw new Error('501 unimplemented');
        return { globalPreset: 'AGENT_PERMISSION_PRESET_AUTO' };
      },
    } as unknown as HubClient;

    const { context, state } = createFakeContext({
      daemon: daemon(),
      client: fakeHubClient,
      heads: heads([conversation('c1')], { c1: { stepCount: 1 } }),
    });
    context.controls = controls;

    let now = 1_000;
    const emitted: CursorState[] = [];
    const poller = new HubPoller({ context, runtime: createRuntime().runtime, now: () => now, pollIntervalMs: 60_000 });
    poller.setConnected(true);
    poller.start(s => emitted.push(s));
    await new Promise(resolve => setTimeout(resolve, 10));

    // Prefetch failure keeps connected true and permission null.
    assert.equal(poller.state().connected, true);
    assert.equal(poller.state().permission, null);

    // Once global permission succeeds, inherited permission lights up.
    failPrefetch = false;
    now += 35_000;
    await poller.pollOnce('c1');
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(poller.state().permission?.current, 'Auto');
    assert.equal(poller.state().permission?.currentId, 'auto');
    assert.equal(poller.state().permission?.inherited, true);
    assert.equal(poller.state().permission?.globalId, 'auto');

    // Conversation override wins over global preset.
    state.heads = heads(
      [conversation('c1')],
      { c1: { stepCount: 1, annotations: { permissionPreset: 'AGENT_PERMISSION_PRESET_REQUEST_REVIEW' } } },
    );
    await poller.pollOnce('c1');
    assert.equal(poller.state().permission?.current, 'Request Review');
    assert.equal(poller.state().permission?.currentId, 'request-review');
    assert.equal(poller.state().permission?.inherited, false);
    assert.equal(poller.state().permission?.globalId, 'auto');

    poller.stop();
  });

  it('refreshes global permission after TTL expires so desktop settings changes sync automatically', async () => {
    let now = 1_000;
    let globalPreset = 'AGENT_PERMISSION_PRESET_TURBO';
    let globalCalls = 0;
    let catalogCalls = 0;
    const controls = new HubControls({ now: () => now, globalPermissionTtlMs: 60_000 });
    const fakeHubClient = {
      getCascadeModelConfigData: async () => {
        catalogCalls++;
        return {
          clientModelConfigs: [{ label: 'Gemini 4 Neon (High)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M532' } }],
          defaultOverrideModelConfig: { modelOrAlias: { model: 'MODEL_PLACEHOLDER_M532' } },
        };
      },
      getPermissionSettings: async () => {
        globalCalls++;
        return { globalPreset };
      },
    } as unknown as HubClient;

    const { context } = createFakeContext({
      daemon: daemon(),
      client: fakeHubClient,
      heads: heads([conversation('c1')], { c1: { stepCount: 1 } }),
    });
    context.controls = controls;

    const poller = new HubPoller({ context, runtime: createRuntime().runtime, now: () => now, pollIntervalMs: 60_000 });
    poller.setConnected(true);
    poller.start(() => {});
    await new Promise(resolve => setTimeout(resolve, 10));

    assert.equal(poller.state().permission?.currentId, 'turbo');
    assert.equal(globalCalls, 1);
    assert.equal(catalogCalls, 1);

    // User changes global permission in Antigravity Desktop; after 60s TTL, next poll refreshes global without re-fetching catalog.
    globalPreset = 'AGENT_PERMISSION_PRESET_DEFAULT';
    now += 61_000;
    await poller.pollOnce('c1');
    await new Promise(resolve => setTimeout(resolve, 10));

    assert.equal(poller.state().permission?.currentId, 'default');
    assert.equal(poller.state().permission?.inherited, true);
    assert.equal(poller.state().permission?.globalId, 'default');
    assert.equal(globalCalls, 2);
    assert.equal(catalogCalls, 1);

    poller.stop();
  });

  it('uses http://127.0.0.1:<httpPort>/ in virtual windows when daemon has httpsPort 0', () => {
    const httpOnlyDaemon: HubDaemon = {
      pid: 91_097,
      httpsPort: 0,
      httpPort: 65_311,
      csrfToken: 'tok',
      version: '2.43.0',
      path: '/tmp/hub_65311.json',
    };
    const { context } = createFakeContext({ daemon: httpOnlyDaemon });
    const poller = new HubPoller({ context, runtime: createRuntime().runtime });

    assert.equal(poller.windows()[0]?.url, 'http://127.0.0.1:65311/');
  });
});
