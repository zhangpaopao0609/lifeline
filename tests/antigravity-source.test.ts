import type { HubConversation, HubStep, HubTrajectorySummary } from '../packages/agent/src/drivers/antigravity/client.js';
import type { HubContext, HubHeads, HubHealth } from '../packages/agent/src/drivers/antigravity/context.js';
import type { ChatElement } from '../packages/protocol/src/index.js';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { antigravityDriver } from '../packages/agent/src/drivers/antigravity/driver.js';
import { AntigravitySource, HubNotReadyError } from '../packages/agent/src/drivers/antigravity/source.js';

interface FakeState {
  heads: HubHeads | null;
  steps: Map<string, HubStep[]>;
  signal: number;
  missing: Set<string>;
  health: HubHealth;
  refreshes: number;
}

function createFakeContext(init: { heads?: HubHeads | null; health?: HubHealth } = {}): {
  context: HubContext;
  state: FakeState;
} {
  const state: FakeState = {
    heads: init.heads ?? null,
    steps: new Map(),
    signal: 0,
    missing: new Set(),
    health: init.health ?? { ok: true, rootPath: '/hub/daemon' },
    refreshes: 0,
  };

  const context: HubContext = {
    refreshHeads: async () => {
      state.refreshes++;
      return state.heads;
    },
    refreshSteps: async () => {
      state.refreshes++;
      return null;
    },
    invalidate: () => {},
    markMissing: (cid) => {
      state.missing.add(cid);
      state.steps.delete(cid);
    },
    headsSnapshot: () => state.heads,
    stepsSnapshot: cid => state.steps.get(cid) ?? null,
    signal: () => state.signal,
    knownMissing: () => state.missing,
    health: () => state.health,
    discover: () => null,
    client: () => null,
  };

  return { context, state };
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

function plannerStep(text: string): HubStep {
  return {
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: 'CORTEX_STEP_STATUS_DONE',
    plannerResponse: { modifiedResponse: text },
  };
}

function toolStep(status: string): HubStep {
  return {
    type: 'CORTEX_STEP_TYPE_VIEW_FILE',
    status,
    viewFile: { absolutePath: '/tmp/example.ts', content: 'hello' },
    metadata: { toolCall: { id: 'tool-1', name: 'view_file' } },
  };
}

describe('AntigravitySource.listSessions', () => {
  it('maps conversations and loaded summaries to SessionMeta', () => {
    const { context } = createFakeContext({
      heads: heads([
        conversation('conv-1', {
          annotations: { title: 'Fix the bug' },
          state: {
            summary: 'ignored summary',
            runState: 'RUN_STATE_RUNNING',
            updateTime: '2026-12-04T10:00:00.000Z',
          },
          metadata: { createTime: '2026-12-04T09:00:00.000Z' },
        }),
        conversation('conv-2', {
          state: {
            summary: 'Fallback title\nmore text',
            runState: 'RUN_STATE_IDLE',
            updateTime: 'not-a-date',
          },
          metadata: { createTime: 'also-bad' },
        }),
        conversation('conv-extra', {
          annotations: { title: 'Child task' },
          state: { runState: 'RUN_STATE_DONE', updateTime: '2026-12-04T12:00:00.000Z' },
          metadata: { createTime: '2026-12-04T11:00:00.000Z' },
        }),
      ], {
        'conv-1': { stepCount: 5 },
        'conv-3': {
          stepCount: 2,
          createdTime: '2026-12-04T08:00:00.000Z',
          lastModifiedTime: '2026-12-04T08:30:00.000Z',
        },
      }),
    });

    const metas = new AntigravitySource(context).listSessions();

    assert.equal(metas.length, 4);
    assert.equal(metas[0].ref.ide, 'antigravity');
    assert.equal(metas[0].ref.sessionId, 'conv-1');
    assert.equal(metas[0].title, 'Fix the bug');
    assert.equal(metas[0].createdAt, Date.parse('2026-12-04T09:00:00.000Z'));
    assert.equal(metas[0].lastUpdatedAt, Date.parse('2026-12-04T10:00:00.000Z'));
    assert.equal(metas[0].status, 'generating');
    assert.equal(metas[0].messageCount, 5);
    assert.equal(metas[0].isArchived, false);
    assert.equal(metas[0].isSubagent, false);

    assert.equal(metas[1].title, 'Fallback title');
    assert.equal(metas[1].status, 'idle');
    assert.equal(metas[1].createdAt, 0);
    assert.equal(metas[1].lastUpdatedAt, 0);
    assert.equal(metas[1].messageCount, 0);

    assert.equal(metas[2].status, 'completed');
    assert.equal(metas[2].isSubagent, false);

    assert.equal(metas[3].ref.sessionId, 'conv-3');
    assert.equal(metas[3].title, 'Untitled Conversation');
    assert.equal(metas[3].createdAt, Date.parse('2026-12-04T08:00:00.000Z'));
    assert.equal(metas[3].lastUpdatedAt, Date.parse('2026-12-04T08:30:00.000Z'));
    assert.equal(metas[3].messageCount, 2);
  });

  it('uses trajectory summary title and excludes subagent conversations and trajectories', () => {
    const { context } = createFakeContext({
      heads: heads([
        conversation('root-1', {
          annotations: { title: 'Root' },
          metadata: { rootConversationId: 'root-1' },
        }),
        conversation('sub-list', {
          state: { summary: 'sub prompt' },
          metadata: { rootConversationId: 'root-1' },
        }),
      ], {
        'traj-root': {
          stepCount: 10,
          status: 'CASCADE_RUN_STATUS_IDLE',
          summary: 'Niche Website Market Research',
        },
        'traj-sub': {
          stepCount: 5,
          status: 'CASCADE_RUN_STATUS_IDLE',
          trajectoryMetadata: { nestingDepth: 1, parentConversationId: 'root-1' },
        },
      }),
    });

    const metas = new AntigravitySource(context).listSessions();
    assert.deepEqual(metas.map(m => ({ id: m.ref.sessionId, title: m.title })), [
      { id: 'root-1', title: 'Root' },
      { id: 'traj-root', title: 'Niche Website Market Research' },
    ]);
  });

  it('marks a root session meta as generating while a descendant subagent trajectory is running', () => {
    const { context, state } = createFakeContext({
      heads: heads([
        conversation('root-1', {
          annotations: { title: 'Root' },
          state: { runState: 'RUN_STATE_IDLE' },
          metadata: { rootConversationId: 'root-1' },
        }),
      ], {
        'root-1': { stepCount: 10, status: 'CASCADE_RUN_STATUS_IDLE' },
        'sub-1': {
          stepCount: 3,
          status: 'CASCADE_RUN_STATUS_RUNNING',
          trajectoryMetadata: {
            nestingDepth: 1,
            parentConversationId: 'root-1',
            rootConversationId: 'root-1',
          },
        },
      }),
    });
    const source = new AntigravitySource(context);
    const runningSignal = source.indexSignal();
    assert.equal(source.listSessions()[0]?.status, 'generating');

    state.heads = heads([
      conversation('root-1', {
        annotations: { title: 'Root' },
        state: { runState: 'RUN_STATE_IDLE' },
        metadata: { rootConversationId: 'root-1' },
      }),
    ], {
      'root-1': { stepCount: 10, status: 'CASCADE_RUN_STATUS_IDLE' },
      'sub-1': {
        stepCount: 5,
        status: 'CASCADE_RUN_STATUS_IDLE',
        trajectoryMetadata: {
          nestingDepth: 1,
          parentConversationId: 'root-1',
          rootConversationId: 'root-1',
        },
      },
    });
    assert.equal(source.listSessions()[0]?.status, 'idle');
    assert.notEqual(source.indexSignal(), runningSignal);
  });

  it('maps CASCADE_RUN_STATUS_* from summary-only sessions', () => {
    const { context } = createFakeContext({
      heads: heads([], {
        running: { status: 'CASCADE_RUN_STATUS_RUNNING' },
        idle: { status: 'CASCADE_RUN_STATUS_IDLE' },
        done: { status: 'CASCADE_RUN_STATUS_DONE' },
      }),
    });

    const metas = new AntigravitySource(context).listSessions();

    assert.deepEqual(metas.map(meta => meta.status), ['generating', 'idle', 'completed']);
  });

  it('falls back to Untitled Conversation and truncates a long title to 120 characters', () => {
    const longTitle = 'x'.repeat(200);
    const { context } = createFakeContext({
      heads: heads([
        conversation('long', { annotations: { title: longTitle } }),
        conversation('no-title'),
      ]),
    });

    const metas = new AntigravitySource(context).listSessions();

    assert.equal(metas[0].title.length, 120);
    assert.equal(metas[0].title, longTitle.slice(0, 120));
    assert.equal(metas[1].title, 'Untitled Conversation');
  });

  it('does not split a surrogate pair when truncating a title', () => {
    const title = `${'a'.repeat(119)}😀b`;
    const { context } = createFakeContext({
      heads: heads([conversation('surrogate', { annotations: { title } })]),
    });

    const truncated = new AntigravitySource(context).listSessions()[0].title;

    assert.equal(truncated, 'a'.repeat(119));
  });

  it('falls back to summary times when conversation fields are absent', () => {
    const { context } = createFakeContext({
      heads: heads([
        conversation('conv-1', { state: { runState: 'RUN_STATE_IDLE' } }),
      ], {
        'conv-1': {
          createdTime: '2026-12-04T08:00:00.000Z',
          lastModifiedTime: '2026-12-04T08:30:00.000Z',
        },
      }),
    });

    const meta = new AntigravitySource(context).listSessions()[0];

    assert.equal(meta.createdAt, Date.parse('2026-12-04T08:00:00.000Z'));
    assert.equal(meta.lastUpdatedAt, Date.parse('2026-12-04T08:30:00.000Z'));
  });

  it('returns an empty list for empty heads without throwing', () => {
    const { context } = createFakeContext({ heads: heads([], {}) });
    const source = new AntigravitySource(context);

    assert.deepEqual(source.listSessions(), []);
    assert.deepEqual(source.listSessionHeads(), []);
  });

  it('returns an empty list when the poller has not written heads yet', () => {
    const { context } = createFakeContext();
    const source = new AntigravitySource(context);

    assert.deepEqual(source.listSessions(), []);
    assert.deepEqual(source.listSessionHeads(), []);
  });

  it('listSessionHeads matches listSessions', () => {
    const { context } = createFakeContext({
      heads: heads([conversation('conv-1', { annotations: { title: 'One' } })], {}),
    });
    const source = new AntigravitySource(context);

    assert.deepEqual(source.listSessionHeads(), source.listSessions());
  });
});

describe('AntigravitySource.readIndex / projectSession', () => {
  it('throws HubNotReadyError when the steps snapshot is missing', () => {
    const { context } = createFakeContext({ heads: heads([conversation('conv-1')]) });
    const source = new AntigravitySource(context);

    assert.throws(() => source.readIndex('conv-1'), HubNotReadyError);
    assert.throws(() => source.projectSession('conv-1'), HubNotReadyError);
  });

  it('reads headers and projects messages once the snapshot exists', () => {
    const { context, state } = createFakeContext();
    state.steps.set('conv-1', [userStep('hello'), plannerStep('hi'), toolStep('CORTEX_STEP_STATUS_DONE')]);
    const source = new AntigravitySource(context);

    const index = source.readIndex('conv-1');
    assert.deepEqual(index.map(header => header.messageId), ['step:0', 'step:1', 'tool-1']);
    assert.deepEqual(index.map(header => header.role), ['human', 'assistant', 'tool']);

    const messages = source.projectSession('conv-1');
    assert.deepEqual(messages.map(message => message.id), ['step:0', 'step:1', 'tool-1']);
  });

  it('projects only the requested ids', () => {
    const { context, state } = createFakeContext();
    state.steps.set('conv-1', [userStep('hello'), plannerStep('hi'), toolStep('CORTEX_STEP_STATUS_DONE')]);
    const source = new AntigravitySource(context);

    const onlyHuman = source.projectSession('conv-1', ['step:0']);
    assert.deepEqual(onlyHuman.map(message => message.id), ['step:0']);
    assert.equal((onlyHuman[0] as ChatElement).type, 'human');

    const two = source.projectSession('conv-1', ['tool-1', 'step:1']);
    assert.deepEqual(two.map(message => message.id), ['step:1', 'tool-1']);

    assert.deepEqual(source.projectSession('conv-1', []), []);
  });

  it('reuses the projection while the steps snapshot reference is unchanged', () => {
    const { context, state } = createFakeContext();
    state.steps.set('conv-1', [userStep('hello'), plannerStep('hi')]);
    const source = new AntigravitySource(context);

    const headers = source.readIndex('conv-1');
    assert.equal(source.readIndex('conv-1'), headers);

    const messages = source.projectSession('conv-1');
    assert.equal(source.projectSession('conv-1'), messages);
    assert.equal(source.sessionBodySignal('conv-1'), source.sessionBodySignal('conv-1'));

    state.steps.set('conv-1', [userStep('hello')]);
    assert.equal(source.readIndex('conv-1').length, 1);
  });
});

describe('AntigravitySource.hasSession', () => {
  it('is optimistic unless the context knows the conversation is missing', () => {
    const { context, state } = createFakeContext();
    const source = new AntigravitySource(context);

    assert.equal(source.hasSession('conv-1'), true);

    state.missing.add('conv-1');
    assert.equal(source.hasSession('conv-1'), false);
    assert.equal(source.hasSession('conv-2'), true);
  });
});

describe('AntigravitySource signals', () => {
  it('indexSignal is 0 without heads and changes when a head changes', () => {
    const { context, state } = createFakeContext();
    const source = new AntigravitySource(context);

    assert.equal(source.indexSignal(), 0);

    state.heads = heads([
      conversation('conv-1', {
        annotations: { title: 'One' },
        state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-04T10:00:00.000Z' },
      }),
    ]);
    const first = source.indexSignal();
    assert.equal(typeof first, 'number');
    assert.equal(source.indexSignal(), first);

    state.heads = heads([
      conversation('conv-1', {
        annotations: { title: 'One' },
        state: { runState: 'RUN_STATE_RUNNING', updateTime: '2026-12-04T10:00:00.000Z' },
      }),
    ]);
    const second = source.indexSignal();
    assert.notEqual(second, first);

    state.heads = heads([
      conversation('conv-1', {
        annotations: { title: 'One' },
        state: { runState: 'RUN_STATE_RUNNING', updateTime: '2026-12-04T10:00:00.000Z' },
      }),
    ], { 'conv-1': { stepCount: 1 } });
    assert.notEqual(source.indexSignal(), second);
  });

  it('changeSignal returns the context signal', () => {
    const { context, state } = createFakeContext();
    const source = new AntigravitySource(context);

    state.signal = 7;
    assert.equal(source.changeSignal(), 7);

    state.signal = 8;
    assert.equal(source.changeSignal(), 8);
  });
});

describe('AntigravitySource.probe', () => {
  it('reports a healthy hub once heads are loaded', () => {
    const rootPath = process.cwd();
    const { context } = createFakeContext({
      heads: heads([conversation('conv-1')]),
      health: { ok: true, rootPath },
    });

    assert.deepEqual(new AntigravitySource(context).probe(), { ok: true, rootPath });
  });

  it('returns a missing sentinel root while heads are not ready', () => {
    const rootPath = process.cwd();
    const { context } = createFakeContext({ health: { ok: true, rootPath } });

    const probe = new AntigravitySource(context).probe();
    assert.equal(probe.ok, false);
    assert.equal(probe.rootPath, join(rootPath, '__no-snapshot__'));
    assert.equal(existsSync(probe.rootPath), false);
    assert.equal(probe.error, 'Antigravity Hub snapshot not ready');
  });

  it('keeps an empty heads snapshot reachable instead of pruning it', () => {
    const rootPath = process.cwd();
    const { context } = createFakeContext({
      heads: heads([], {}),
      health: { ok: true, rootPath },
    });

    const probe = new AntigravitySource(context).probe();
    assert.equal(probe.ok, true);
    assert.equal(probe.rootPath, rootPath);
    assert.equal(existsSync(probe.rootPath), true);
  });

  it('passes the offline sentinel root and error through when cached heads exist', () => {
    const { context } = createFakeContext({
      heads: heads([conversation('cached')]),
      health: {
        ok: false,
        rootPath: '/Users/me/.gemini/antigravity/daemon/__offline__',
        error: 'Antigravity Hub is not running',
      },
    });

    const probe = new AntigravitySource(context).probe();
    assert.equal(probe.ok, false);
    assert.equal(probe.rootPath, '/Users/me/.gemini/antigravity/daemon/__offline__');
    assert.equal(probe.error, 'Antigravity Hub is not running');
  });
});

describe('AntigravitySource body fingerprints', () => {
  it('bubbleSizes hashes message content, not length, and detects a same-length status change', () => {
    const { context, state } = createFakeContext();
    const source = new AntigravitySource(context);

    assert.equal(source.bubbleSizes('conv-1').size, 0);

    state.steps.set('conv-1', [toolStep('CORTEX_STEP_STATUS_CANCELLED')]);
    const cancelledMessage = source.projectSession('conv-1')[0];
    const cancelled = source.bubbleSizes('conv-1').get('tool-1');

    state.steps.set('conv-1', [toolStep('CORTEX_STEP_STATUS_COMPLETED')]);
    const completedMessage = source.projectSession('conv-1')[0];
    const completed = source.bubbleSizes('conv-1').get('tool-1');

    assert.equal(typeof cancelled, 'number');
    assert.equal(typeof completed, 'number');
    assert.ok(Number.isInteger(cancelled));
    assert.ok(Number.isInteger(completed));
    assert.equal(JSON.stringify(cancelledMessage).length, JSON.stringify(completedMessage).length);
    assert.notEqual(cancelled, completed);
  });

  it('sessionBodySignal is empty before a snapshot and changes with the body', () => {
    const { context, state } = createFakeContext();
    const source = new AntigravitySource(context);

    assert.equal(source.sessionBodySignal('conv-1'), '');

    state.steps.set('conv-1', [userStep('hello')]);
    const first = source.sessionBodySignal('conv-1');
    assert.notEqual(first, '');

    state.steps.set('conv-1', [userStep('hello'), plannerStep('hi')]);
    assert.notEqual(source.sessionBodySignal('conv-1'), first);
  });

  it('caches sizes and body signal until the steps array is replaced', () => {
    const { context, state } = createFakeContext();
    state.steps.set('conv-1', [userStep('hello')]);
    const source = new AntigravitySource(context);

    const firstSizes = source.bubbleSizes('conv-1');
    const secondSizes = source.bubbleSizes('conv-1');
    assert.deepEqual([...firstSizes], [...secondSizes]);
    assert.notEqual(firstSizes, secondSizes);

    const firstSignal = source.sessionBodySignal('conv-1');
    assert.equal(source.sessionBodySignal('conv-1'), firstSignal);

    state.steps.set('conv-1', [userStep('hello'), plannerStep('hi')]);
    assert.deepEqual([...source.bubbleSizes('conv-1').keys()], ['step:0', 'step:1']);
    assert.notEqual(source.sessionBodySignal('conv-1'), firstSignal);
    assert.deepEqual([...firstSizes.keys()], ['step:0']);
  });
});

describe('AntigravitySource sync contract', () => {
  it('never calls the async refresh functions', () => {
    const { context, state } = createFakeContext({
      heads: heads([conversation('conv-1')]),
    });
    state.steps.set('conv-1', [userStep('hello')]);
    const source = new AntigravitySource(context);

    source.probe();
    source.changeSignal();
    source.listSessions();
    source.listSessionHeads();
    source.indexSignal();
    source.hasSession('conv-1');
    source.bubbleSizes('conv-1');
    source.sessionBodySignal('conv-1');
    source.readIndex('conv-1');
    source.projectSession('conv-1');
    source.close();

    assert.equal(state.refreshes, 0);
  });

  it('close drops the projection cache', () => {
    const { context, state } = createFakeContext();
    state.steps.set('conv-1', [userStep('hello')]);
    const source = new AntigravitySource(context);

    const headers = source.readIndex('conv-1');
    source.close();

    assert.notEqual(source.readIndex('conv-1'), headers);
  });

  it('exposes hasEarlierHistory, earlierUnavailableReason, and sessionSourceKey across partial -> full / capped transitions', () => {
    let startOffset = 200;
    let tooLarge = false;
    const { context, state } = createFakeContext();
    context.stepsStartOffset = () => startOffset;
    context.hasEarlierSteps = () => startOffset > 0 && !tooLarge;
    context.isBackfillTooLarge = () => tooLarge;
    state.steps.set('conv-1', [userStep('hello')]);
    const source = new AntigravitySource(context);

    assert.equal(source.hasEarlierHistory('conv-1'), true);
    assert.equal(source.earlierUnavailableReason('conv-1'), undefined);
    assert.equal(source.sessionSourceKey('conv-1'), 'partial:200');

    tooLarge = true;
    assert.equal(source.hasEarlierHistory('conv-1'), false);
    assert.equal(source.earlierUnavailableReason('conv-1'), 'too_large');
    assert.equal(source.sessionSourceKey('conv-1'), 'partial-cap:200');

    tooLarge = false;
    startOffset = 0;
    assert.equal(source.hasEarlierHistory('conv-1'), false);
    assert.equal(source.earlierUnavailableReason('conv-1'), undefined);
    assert.equal(source.sessionSourceKey('conv-1'), 'full');
  });

  it('omits tool and run_command entries when includeProcess is false and tags sessionSourceKey', () => {
    const { context, state } = createFakeContext();
    state.steps.set('conv-1', [
      userStep('hello'),
      toolStep('CORTEX_STEP_STATUS_DONE'),
      {
        type: 'CORTEX_STEP_TYPE_RUN_COMMAND',
        status: 'CORTEX_STEP_STATUS_DONE',
        runCommand: { commandLine: 'ls -la' },
        metadata: { toolCall: { id: 'run-1', name: 'run_command' } },
      },
      plannerStep('done'),
    ]);

    const source = new AntigravitySource(context, { includeProcess: false });
    assert.deepEqual(source.readIndex('conv-1').map(h => h.role), ['human', 'assistant']);
    assert.deepEqual(source.projectSession('conv-1').map(m => m.type), ['human', 'assistant']);
    assert.equal(source.sessionSourceKey('conv-1'), 'full:no-process');

    // Verify antigravityDriver.openDiskAdapter actually forwards includeProcess.
    const fromDriverFalse = antigravityDriver.openDiskAdapter({ includeProcess: false });
    const fromDriverTrue = antigravityDriver.openDiskAdapter({ includeProcess: true });
    assert.ok(fromDriverFalse?.sessionSourceKey?.('c1').endsWith(':no-process'));
    assert.equal(fromDriverTrue?.sessionSourceKey?.('c1').endsWith(':no-process'), false);
  });

  it('reprojects INVOKE_SUBAGENT status when child trajectory flips RUNNING -> IDLE even with unchanged steps reference', () => {
    const sharedSteps: HubStep[] = [
      userStep('investigate'),
      {
        type: 'CORTEX_STEP_TYPE_INVOKE_SUBAGENT',
        status: 'CORTEX_STEP_STATUS_DONE',
        idx: 1,
        metadata: { toolCall: { id: 'call_sub_1', name: 'invoke_subagent' } },
        invokeSubagent: {
          subagents: [{ typeName: 'research', role: 'Code Reviewer', initialPrompt: 'Review diff' }],
          results: [{ conversationId: 'sub-1' }],
        },
      },
      plannerStep('waiting for reviewer'),
    ];
    const { context, state } = createFakeContext({
      heads: heads([conversation('root-1', { state: { runState: 'RUN_STATE_IDLE' } })], {
        'root-1': { status: 'CASCADE_RUN_STATUS_IDLE' },
        'sub-1': {
          status: 'CASCADE_RUN_STATUS_RUNNING',
          trajectoryMetadata: {
            parentConversationId: 'root-1',
            rootConversationId: 'root-1',
            nestingDepth: 1,
          },
        },
      }),
    });
    state.steps.set('root-1', sharedSteps);
    const source = new AntigravitySource(context);

    const runningMsgs = source.projectSession('root-1');
    const runningTool = runningMsgs.find(m => m.id === 'call_sub_1');
    assert.equal(runningTool?.type === 'tool' ? runningTool.status : undefined, 'loading');
    assert.equal(source.readIndex('root-1').find(h => h.messageId === 'call_sub_1')?.complete, false);
    const runningSize = source.bubbleSizes('root-1').get('call_sub_1');
    const runningBodySig = source.sessionBodySignal('root-1');

    // Subagent finishes while parent steps array reference is unchanged.
    state.heads = heads([conversation('root-1', { state: { runState: 'RUN_STATE_IDLE' } })], {
      'root-1': { status: 'CASCADE_RUN_STATUS_IDLE' },
      'sub-1': {
        status: 'CASCADE_RUN_STATUS_IDLE',
        trajectoryMetadata: {
          parentConversationId: 'root-1',
          rootConversationId: 'root-1',
          nestingDepth: 1,
        },
      },
    });

    const doneMsgs = source.projectSession('root-1');
    const doneTool = doneMsgs.find(m => m.id === 'call_sub_1');
    assert.equal(doneTool?.type === 'tool' ? doneTool.status : undefined, 'completed');
    assert.equal(source.readIndex('root-1').find(h => h.messageId === 'call_sub_1')?.complete, true);
    assert.notEqual(source.bubbleSizes('root-1').get('call_sub_1'), runningSize);
    assert.notEqual(source.sessionBodySignal('root-1'), runningBodySig);
  });
});
