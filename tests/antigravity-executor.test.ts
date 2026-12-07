import type { HubClient, HubInteractionPayload } from '../packages/agent/src/drivers/antigravity/client.js';
import type { HubInteraction, QuestionAnswer } from '../packages/protocol/src/index.js';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { HubAuthError, HubCertError, HubNotFoundError } from '../packages/agent/src/drivers/antigravity/client.js';
import { HubExecutor } from '../packages/agent/src/drivers/antigravity/executor.js';

interface FakeClient {
  createConversation: (opts?: { projectId?: string }) => Promise<string>;
  sendMessage: (cascadeId: string, text: string) => Promise<void>;
  cancel: (cascadeId: string) => Promise<void>;
  handleInteraction: (cascadeId: string, interaction: HubInteractionPayload) => Promise<void>;
}

interface HarnessCalls {
  created: number;
  createdOpts: Array<{ projectId?: string } | undefined>;
  sent: Array<{ cascadeId: string; text: string }>;
  cancelled: string[];
  interactions: Array<{ cascadeId: string; interaction: HubInteractionPayload }>;
  invalidate: Array<string | undefined>;
  refreshSteps: string[];
  refreshStepOpts: Array<{ tail?: boolean; full?: boolean; force?: boolean } | undefined>;
  refreshHeads: number;
  markMissing: string[];
  certErrors: HubCertError[];
  setActive: Array<string | null>;
  runtimeActive: Array<string | null>;
}

interface HarnessOptions {
  active?: string | null;
  connected?: boolean;
  createId?: string;
  sendError?: Error;
  cancelError?: Error;
  interactionError?: Error;
  questionCount?: number;
}

function createHarness(opts: HarnessOptions = {}): {
  ex: HubExecutor;
  calls: HarnessCalls;
  active: () => string | null;
} {
  const calls: HarnessCalls = {
    created: 0,
    createdOpts: [],
    sent: [],
    cancelled: [],
    interactions: [],
    invalidate: [],
    refreshSteps: [],
    refreshStepOpts: [],
    refreshHeads: 0,
    markMissing: [],
    certErrors: [],
    setActive: [],
    runtimeActive: [],
  };

  const fakeClient: FakeClient = {
    createConversation: async (createOpts) => {
      calls.created += 1;
      calls.createdOpts.push(createOpts);
      return opts.createId ?? 'new-1';
    },
    sendMessage: async (cascadeId, text) => {
      calls.sent.push({ cascadeId, text });
      if (opts.sendError)
        throw opts.sendError;
    },
    cancel: async (cascadeId) => {
      calls.cancelled.push(cascadeId);
      if (opts.cancelError)
        throw opts.cancelError;
    },
    handleInteraction: async (cascadeId, interaction) => {
      calls.interactions.push({ cascadeId, interaction });
      if (opts.interactionError)
        throw opts.interactionError;
    },
  };

  let active = opts.active ?? null;

  const context = {
    client: () => (opts.connected === false ? null : fakeClient as unknown as HubClient),
    invalidate: (cid?: string) => {
      calls.invalidate.push(cid);
    },
    refreshSteps: async (cid: string, refreshOpts?: { tail?: boolean; full?: boolean; force?: boolean }) => {
      calls.refreshSteps.push(cid);
      calls.refreshStepOpts.push(refreshOpts);
      return [];
    },
    refreshHeads: async () => {
      calls.refreshHeads += 1;
      return null;
    },
    markMissing: (cid: string) => {
      calls.markMissing.push(cid);
    },
    reportCertError: (_client: HubClient, err: HubCertError) => {
      calls.certErrors.push(err);
    },
  };

  const runtime = {
    setActiveSession: (id: string | null) => {
      calls.runtimeActive.push(id);
    },
  };

  const ex = new HubExecutor({
    context,
    runtime,
    getActive: () => active,
    setActive: (id) => {
      active = id;
      calls.setActive.push(id);
    },
    ...(opts.questionCount !== undefined ? { getQuestionCount: () => opts.questionCount } : {}),
  });

  return { ex, calls, active: () => active };
}

function permissionInteraction(overrides: Partial<HubInteraction> = {}): HubInteraction {
  return {
    transport: 'hub',
    conversationId: 'conv-1',
    trajectoryId: 'traj-1',
    stepIndex: 4,
    kind: 'permission',
    ...overrides,
  };
}

function runCommandInteraction(): HubInteraction {
  return permissionInteraction({ kind: 'run_command' });
}

function approvalInteraction(): HubInteraction {
  return permissionInteraction({ kind: 'approval' });
}

function askInteraction(overrides: Partial<HubInteraction> = {}): HubInteraction {
  return {
    transport: 'hub',
    conversationId: 'conv-1',
    trajectoryId: 'traj-1',
    stepIndex: 9,
    kind: 'ask_question',
    ...overrides,
  };
}

describe('HubExecutor.sendMessage', () => {
  it('sends to the active conversation and refreshes its steps', async () => {
    const h = createHarness({ active: 'conv-1' });

    const result = await h.ex.sendMessage('c1', 'hello');

    assert.deepEqual(result, { commandId: 'c1', ok: true });
    assert.deepEqual(h.calls.sent, [{ cascadeId: 'conv-1', text: 'hello' }]);
    assert.deepEqual(h.calls.invalidate, []);
    assert.deepEqual(h.calls.refreshSteps, ['conv-1']);
    assert.deepEqual(h.calls.refreshStepOpts, [{ tail: true, force: true }]);
    assert.equal(h.calls.refreshHeads, 0);
    assert.equal(h.calls.created, 0);
  });

  it('creates and activates a conversation when there is no active one', async () => {
    const h = createHarness({ active: null, createId: 'new-7' });

    const result = await h.ex.sendMessage('c2', 'first');

    assert.equal(result.ok, true);
    assert.equal(h.calls.created, 1);
    assert.deepEqual(h.calls.setActive, ['new-7']);
    assert.deepEqual(h.calls.runtimeActive, ['new-7']);
    assert.deepEqual(h.calls.sent, [{ cascadeId: 'new-7', text: 'first' }]);
    assert.deepEqual(h.calls.invalidate, []);
    assert.deepEqual(h.calls.refreshSteps, ['new-7']);
    assert.deepEqual(h.calls.refreshStepOpts, [{ tail: true, force: true }]);
    assert.equal(h.calls.refreshHeads, 1);
    assert.equal(h.active(), 'new-7');
  });

  it('does not refresh when the send fails', async () => {
    const h = createHarness({ active: 'conv-1', sendError: new Error('send failed') });

    const result = await h.ex.sendMessage('c3', 'hello');

    assert.deepEqual(result, { commandId: 'c3', ok: false, error: 'send failed' });
    assert.deepEqual(h.calls.invalidate, []);
    assert.deepEqual(h.calls.refreshSteps, []);
  });
  it('prefers explicit composerId over mutable active state', async () => {
    const h = createHarness({ active: 'other-conv' });

    const result = await h.ex.sendMessage('c4', 'targeted', { composerId: 'conv-explicit' });

    assert.deepEqual(result, { commandId: 'c4', ok: true });
    assert.deepEqual(h.calls.sent, [{ cascadeId: 'conv-explicit', text: 'targeted' }]);
    assert.deepEqual(h.calls.refreshSteps, ['conv-explicit']);
  });
});

describe('HubExecutor.stop', () => {
  it('cancels the active conversation and refreshes it', async () => {
    const h = createHarness({ active: 'conv-1' });

    const result = await h.ex.stop('c1');

    assert.deepEqual(result, { commandId: 'c1', ok: true });
    assert.deepEqual(h.calls.cancelled, ['conv-1']);
    assert.deepEqual(h.calls.invalidate, []);
    assert.deepEqual(h.calls.refreshSteps, ['conv-1']);
    assert.deepEqual(h.calls.refreshStepOpts, [{ tail: true, force: true }]);
  });

  it('prefers explicit composerId over mutable active state on stop', async () => {
    const h = createHarness({ active: 'other-conv' });

    const result = await h.ex.stop('c-exp', { composerId: 'conv-running' });

    assert.deepEqual(result, { commandId: 'c-exp', ok: true });
    assert.deepEqual(h.calls.cancelled, ['conv-running']);
    assert.deepEqual(h.calls.refreshSteps, ['conv-running']);
  });

  it('fails without a request when there is no active conversation', async () => {
    const h = createHarness({ active: null });

    const result = await h.ex.stop('c2');

    assert.equal(result.ok, false);
    assert.match(result.error ?? '', /active/i);
    assert.deepEqual(h.calls.cancelled, []);
    assert.deepEqual(h.calls.refreshSteps, []);
  });
});

describe('HubExecutor.newChat', () => {
  it('creates, activates, and refreshes the new conversation', async () => {
    const h = createHarness({ active: 'conv-1', createId: 'conv-2' });

    const result = await h.ex.newChat('c1');

    assert.deepEqual(result, { commandId: 'c1', ok: true, data: { sessionId: 'conv-2' } });
    assert.equal(h.calls.created, 1);
    assert.deepEqual(h.calls.setActive, ['conv-2']);
    assert.deepEqual(h.calls.runtimeActive, ['conv-2']);
    assert.deepEqual(h.calls.invalidate, []);
    assert.deepEqual(h.calls.refreshSteps, ['conv-2']);
    assert.deepEqual(h.calls.refreshStepOpts, [{ tail: true, force: true }]);
    assert.equal(h.calls.refreshHeads, 1);
    assert.equal(h.active(), 'conv-2');
  });
});

describe('HubExecutor.switchTab', () => {
  it('only changes the local active id and the runtime session and returns landedComposerId', async () => {
    const h = createHarness({ active: 'conv-1' });

    const result = await h.ex.switchTab('c1', 'Another chat', undefined, { composerId: 'conv-9' });

    assert.deepEqual(result, { commandId: 'c1', ok: true, data: { landedComposerId: 'conv-9' } });
    assert.deepEqual(h.calls.setActive, ['conv-9']);
    assert.deepEqual(h.calls.runtimeActive, ['conv-9']);
    assert.equal(h.calls.created, 0);
    assert.deepEqual(h.calls.sent, []);
    assert.deepEqual(h.calls.cancelled, []);
    assert.deepEqual(h.calls.interactions, []);
    assert.deepEqual(h.calls.invalidate, []);
    assert.deepEqual(h.calls.refreshSteps, []);
    assert.equal(h.calls.refreshHeads, 0);
  });

  it('ignores a selector path because it is not a conversation id', async () => {
    const h = createHarness({ active: 'conv-1' });

    const result = await h.ex.switchTab('c1', 'Another chat', 'conv-8');

    assert.equal(result.ok, false);
    assert.deepEqual(h.calls.setActive, []);
    assert.deepEqual(h.calls.runtimeActive, []);
  });

  it('fails when no target id is provided', async () => {
    const h = createHarness({ active: 'conv-1' });

    const result = await h.ex.switchTab('c1', 'Another chat');

    assert.equal(result.ok, false);
    assert.deepEqual(h.calls.setActive, []);
    assert.deepEqual(h.calls.runtimeActive, []);
  });
});

describe('HubExecutor approvals', () => {
  it('allows a permission interaction', async () => {
    const h = createHarness({ active: 'conv-1' });

    const result = await h.ex.clickApproval('c1', 'hub:allow', { interaction: permissionInteraction() });

    assert.equal(result.ok, true);
    assert.deepEqual(h.calls.interactions, [{
      cascadeId: 'conv-1',
      interaction: { trajectoryId: 'traj-1', stepIndex: 4, permission: { allow: true } },
    }]);
    assert.deepEqual(h.calls.invalidate, []);
    assert.deepEqual(h.calls.refreshSteps, ['conv-1']);
    assert.deepEqual(h.calls.refreshStepOpts, [{ tail: true, force: true }]);
  });

  it('denies a permission interaction on reject', async () => {
    const h = createHarness({ active: 'conv-1' });

    const result = await h.ex.reject('c1', 'hub:deny', { interaction: permissionInteraction() });

    assert.equal(result.ok, true);
    assert.deepEqual(h.calls.interactions[0], {
      cascadeId: 'conv-1',
      interaction: { trajectoryId: 'traj-1', stepIndex: 4, permission: { allow: false } },
    });
  });

  it('confirms a run_command interaction on approveAll', async () => {
    const h = createHarness({ active: 'conv-1' });

    const result = await h.ex.approveAll('c1', 'hub:allow', { interaction: runCommandInteraction() });

    assert.equal(result.ok, true);
    assert.deepEqual(h.calls.interactions[0], {
      cascadeId: 'conv-1',
      interaction: { trajectoryId: 'traj-1', stepIndex: 4, runCommand: { confirm: true } },
    });
  });

  it('denies a run_command interaction on reject', async () => {
    const h = createHarness({ active: 'conv-1' });

    const result = await h.ex.reject('c1', 'hub:deny', { interaction: runCommandInteraction() });

    assert.equal(result.ok, true);
    assert.deepEqual(h.calls.interactions[0], {
      cascadeId: 'conv-1',
      interaction: { trajectoryId: 'traj-1', stepIndex: 4, runCommand: { confirm: false } },
    });
  });

  it('confirms a generic approval interaction', async () => {
    const h = createHarness({ active: 'conv-1' });

    const result = await h.ex.clickApproval('c1', 'hub:allow', { interaction: approvalInteraction() });

    assert.equal(result.ok, true);
    assert.deepEqual(h.calls.interactions[0], {
      cascadeId: 'conv-1',
      interaction: { trajectoryId: 'traj-1', stepIndex: 4, approvalInteraction: { confirm: true } },
    });
  });

  it('answers an ask_question interaction only through clickAction', async () => {
    const h = createHarness({ active: 'conv-1' });

    const result = await h.ex.clickApproval('c1', 'hub:allow', { interaction: askInteraction() });

    assert.deepEqual(result, {
      commandId: 'c1',
      ok: false,
      error: 'this approval cannot be answered from the console',
    });
    assert.deepEqual(h.calls.interactions, []);
  });
});

describe('HubExecutor interaction resolver', () => {
  it('resolves an interaction by approvalId when the command has none', async () => {
    const h = createHarness({ active: 'conv-1' });
    const seen: string[] = [];
    h.ex.setInteractionResolver((id) => {
      seen.push(id);
      return id === 'hub:conv-1:traj-1:4' ? permissionInteraction() : undefined;
    });

    const result = await h.ex.clickApproval('c1', 'hub:allow', { approvalId: 'hub:conv-1:traj-1:4' });

    assert.equal(result.ok, true);
    assert.deepEqual(seen, ['hub:conv-1:traj-1:4']);
    assert.deepEqual(h.calls.interactions[0], {
      cascadeId: 'conv-1',
      interaction: { trajectoryId: 'traj-1', stepIndex: 4, permission: { allow: true } },
    });
  });

  it('ignores an empty approvalId and a UI token selector', async () => {
    const h = createHarness({ active: 'conv-1' });
    const seen: string[] = [];
    h.ex.setInteractionResolver((id) => {
      seen.push(id);
      return undefined;
    });

    const result = await h.ex.clickApproval('c1', 'hub:allow', { approvalId: '' });

    assert.deepEqual(result, { commandId: 'c1', ok: false, error: 'approval not found' });
    assert.deepEqual(seen, []);
    assert.deepEqual(h.calls.interactions, []);
    assert.deepEqual(h.calls.invalidate, []);
    assert.deepEqual(h.calls.refreshSteps, []);
  });

  it('falls back from an empty approvalId to a real conversation id', async () => {
    const h = createHarness({ active: 'conv-1' });
    const seen: string[] = [];
    h.ex.setInteractionResolver((id) => {
      seen.push(id);
      return id === 'conv-1' ? permissionInteraction() : undefined;
    });

    const result = await h.ex.clickApproval('c1', 'conv-1', { approvalId: '' });

    assert.equal(result.ok, true);
    assert.deepEqual(seen, ['conv-1']);
  });
});

describe('HubExecutor.clickAction ask_question', () => {
  it('submits multi-question multi-select answers in one interaction', async () => {
    const h = createHarness({ active: 'conv-1' });
    const answers: QuestionAnswer[] = [
      { question: 'Which colours?', selectedOptionIds: ['red', 'blue'], isMultiSelect: true },
      { question: 'Which size?', selectedOptionIds: ['large'], isMultiSelect: false },
    ];

    const result = await h.ex.clickAction('c1', 'hub:submit', '提交', {
      interaction: askInteraction(),
      answers,
    });

    assert.equal(result.ok, true);
    assert.deepEqual(h.calls.interactions, [{
      cascadeId: 'conv-1',
      interaction: {
        trajectoryId: 'traj-1',
        stepIndex: 9,
        askQuestion: {
          responses: [
            { question: 'Which colours?', isMultiSelect: true, selectedOptionIds: ['red', 'blue'] },
            { question: 'Which size?', isMultiSelect: false, selectedOptionIds: ['large'] },
          ],
        },
      },
    }]);
    assert.deepEqual(h.calls.invalidate, []);
    assert.deepEqual(h.calls.refreshSteps, ['conv-1']);
    assert.deepEqual(h.calls.refreshStepOpts, [{ tail: true, force: true }]);
  });

  it('rejects an incomplete answer set before calling the Hub', async () => {
    const h = createHarness({ active: 'conv-1' });
    const answers: QuestionAnswer[] = [
      { question: 'Which colours?', selectedOptionIds: ['red'], isMultiSelect: true },
      { question: 'Which size?', selectedOptionIds: [], isMultiSelect: false },
    ];

    const result = await h.ex.clickAction('c1', 'hub:submit', '提交', {
      interaction: askInteraction(),
      answers,
    });

    assert.deepEqual(result, { commandId: 'c1', ok: false, error: 'answer all questions before submitting' });
    assert.deepEqual(h.calls.interactions, []);
    assert.deepEqual(h.calls.refreshSteps, []);
  });

  it('rejects an empty answer list before calling the Hub', async () => {
    const h = createHarness({ active: 'conv-1' });

    const result = await h.ex.clickAction('c1', 'hub:submit', '提交', {
      interaction: askInteraction(),
      answers: [],
    });

    assert.deepEqual(result, { commandId: 'c1', ok: false, error: 'answer all questions before submitting' });
    assert.deepEqual(h.calls.interactions, []);
  });

  it('cancels an ask_question interaction with hub:skip', async () => {
    const h = createHarness({ active: 'conv-1' });

    const result = await h.ex.clickAction('c1', 'hub:skip', '取消', { interaction: askInteraction() });

    assert.equal(result.ok, true);
    assert.deepEqual(h.calls.interactions, [{
      cascadeId: 'conv-1',
      interaction: {
        trajectoryId: 'traj-1',
        stepIndex: 9,
        askQuestion: { cancelled: true },
      },
    }]);
    assert.deepEqual(h.calls.invalidate, []);
    assert.deepEqual(h.calls.refreshSteps, ['conv-1']);
    assert.deepEqual(h.calls.refreshStepOpts, [{ tail: true, force: true }]);
  });

  it('rejects hub:submit without answers before calling the Hub', async () => {
    const h = createHarness({ active: 'conv-1' });

    const result = await h.ex.clickAction('c1', 'hub:submit', '提交', { interaction: askInteraction() });

    assert.deepEqual(result, { commandId: 'c1', ok: false, error: 'answer all questions before submitting' });
    assert.deepEqual(h.calls.interactions, []);
  });

  it('submits a trimmed write-in answer (and clears selectedOptionIds on single-select)', async () => {
    const h = createHarness({ active: 'conv-1' });

    const result = await h.ex.clickAction('c1', 'hub:submit', '提交', {
      interaction: askInteraction(),
      answers: [{ question: 'Which?', selectedOptionIds: ['a'], isMultiSelect: false, writeInResponse: '  custom  ' }],
    });

    assert.equal(result.ok, true);
    assert.deepEqual(h.calls.interactions, [{
      cascadeId: 'conv-1',
      interaction: {
        trajectoryId: 'traj-1',
        stepIndex: 9,
        askQuestion: {
          responses: [{ question: 'Which?', isMultiSelect: false, selectedOptionIds: [], writeInResponse: 'custom' }],
        },
      },
    }]);
  });

  it('submits multi-select picks alongside writeInResponse and supports per-question skipped in mixed questionnaires', async () => {
    const h = createHarness({ active: 'conv-1', questionCount: 3 });

    const result = await h.ex.clickAction('c1', 'hub:submit', '提交', {
      interaction: askInteraction(),
      answers: [
        { question: 'Q1?', selectedOptionIds: ['1'], isMultiSelect: false },
        { question: 'Q2?', selectedOptionIds: ['zh'], isMultiSelect: true, writeInResponse: '  extra  ' },
        { question: 'Q3?', selectedOptionIds: ['x'], isMultiSelect: false, writeInResponse: 'ignored', skipped: true },
      ],
    });

    assert.equal(result.ok, true);
    assert.deepEqual(h.calls.interactions[0]?.interaction.askQuestion?.responses, [
      { question: 'Q1?', isMultiSelect: false, selectedOptionIds: ['1'] },
      { question: 'Q2?', isMultiSelect: true, selectedOptionIds: ['zh'], writeInResponse: 'extra' },
      { question: 'Q3?', isMultiSelect: false, selectedOptionIds: [], skipped: true },
    ]);
  });

  it('still rejects a whitespace-only writeInResponse when no options are selected and not skipped', async () => {
    const h = createHarness({ active: 'conv-1' });

    const result = await h.ex.clickAction('c1', 'hub:submit', '提交', {
      interaction: askInteraction(),
      answers: [{ question: 'Which?', selectedOptionIds: [], writeInResponse: '   ' }],
    });

    assert.deepEqual(result, {
      commandId: 'c1',
      ok: false,
      error: 'answer all questions before submitting',
    });
    assert.deepEqual(h.calls.interactions, []);
  });

  it('rejects an unknown selector token without calling the Hub', async () => {
    const h = createHarness({ active: 'conv-1' });

    const result = await h.ex.clickAction('c1', 'hub:1:1', 'Option', { interaction: askInteraction() });

    assert.deepEqual(result, {
      commandId: 'c1',
      ok: false,
      error: 'this approval cannot be answered from the console',
    });
    assert.deepEqual(h.calls.interactions, []);
  });

  it('submits answers when the selector token is missing', async () => {
    const h = createHarness({ active: 'conv-1' });

    const result = await h.ex.clickAction('c1', '', '提交', {
      interaction: askInteraction(),
      answers: [{ question: 'Which?', selectedOptionIds: ['a'], isMultiSelect: false }],
    });

    assert.equal(result.ok, true);
    assert.deepEqual(h.calls.interactions, [{
      cascadeId: 'conv-1',
      interaction: {
        trajectoryId: 'traj-1',
        stepIndex: 9,
        askQuestion: {
          responses: [{ question: 'Which?', isMultiSelect: false, selectedOptionIds: ['a'] }],
        },
      },
    }]);
  });
  it('rejects partial answers when expected question count is higher', async () => {
    const h = createHarness({ active: 'conv-1', questionCount: 2 });

    const result = await h.ex.clickAction('c1', 'hub:submit', '提交', {
      interaction: askInteraction(),
      answers: [{ question: 'Q1?', selectedOptionIds: ['1'], isMultiSelect: false }],
    });

    assert.deepEqual(result, { commandId: 'c1', ok: false, error: 'answer all questions before submitting' });
    assert.deepEqual(h.calls.interactions, []);
  });
});

describe('HubExecutor.clickAction approval tokens', () => {
  it('allows a permission interaction with hub:allow', async () => {
    const h = createHarness({ active: 'conv-1' });

    const result = await h.ex.clickAction('c1', 'hub:allow', '允许', { interaction: permissionInteraction() });

    assert.equal(result.ok, true);
    assert.deepEqual(h.calls.interactions[0], {
      cascadeId: 'conv-1',
      interaction: { trajectoryId: 'traj-1', stepIndex: 4, permission: { allow: true } },
    });
  });

  it('denies a permission interaction with hub:deny', async () => {
    const h = createHarness({ active: 'conv-1' });

    const result = await h.ex.clickAction('c1', 'hub:deny', '拒绝', { interaction: permissionInteraction() });

    assert.equal(result.ok, true);
    assert.deepEqual(h.calls.interactions[0], {
      cascadeId: 'conv-1',
      interaction: { trajectoryId: 'traj-1', stepIndex: 4, permission: { allow: false } },
    });
  });

  it('rejects hub:skip on a permission without a request', async () => {
    const h = createHarness({ active: 'conv-1' });

    const result = await h.ex.clickAction('c1', 'hub:skip', '取消', { interaction: permissionInteraction() });

    assert.deepEqual(result, {
      commandId: 'c1',
      ok: false,
      error: 'this approval cannot be answered from the console',
    });
    assert.deepEqual(h.calls.interactions, []);
    assert.deepEqual(h.calls.refreshSteps, []);
  });

  it('rejects hub:submit on a run_command without a request', async () => {
    const h = createHarness({ active: 'conv-1' });

    const result = await h.ex.clickAction('c1', 'hub:submit', '提交', { interaction: runCommandInteraction() });

    assert.deepEqual(result, {
      commandId: 'c1',
      ok: false,
      error: 'this approval cannot be answered from the console',
    });
    assert.deepEqual(h.calls.interactions, []);
  });

  it('rejects hub:allow on an ask_question without a request', async () => {
    const h = createHarness({ active: 'conv-1' });

    const result = await h.ex.clickAction('c1', 'hub:allow', '允许', { interaction: askInteraction() });

    assert.deepEqual(result, {
      commandId: 'c1',
      ok: false,
      error: 'this approval cannot be answered from the console',
    });
    assert.deepEqual(h.calls.interactions, []);
  });
});

describe('HubExecutor not supported commands', () => {
  it('returns not supported for Phase 1 commands', async () => {
    const h = createHarness();

    const expected = { commandId: 'c1', ok: false, error: 'not supported for Antigravity Hub' };
    assert.deepEqual(await h.ex.attachFiles('c1', []), expected);
    assert.deepEqual(await h.ex.setMode('c1', 'agent'), expected);
    assert.deepEqual(await h.ex.setModel('c1', 'model'), expected);
    assert.deepEqual(await h.ex.getModelOptions('c1'), expected);
    assert.deepEqual(await h.ex.getPlanModelOptions('c1', 'selector'), expected);
    assert.deepEqual(await h.ex.setPlanModel('c1', 'selector', 'model'), expected);
  });

  it('activates the current tab as a no-op', async () => {
    const h = createHarness();

    assert.deepEqual(await h.ex.activateCurrentTab(), { commandId: '', ok: true });
  });

  it('has a no-op setClient', () => {
    const h = createHarness();
    assert.equal(h.ex.setClient(), undefined);
  });
});

describe('HubExecutor error mapping', () => {
  it('reports a disconnected Hub when the client is null', async () => {
    const h = createHarness({ active: 'conv-1', connected: false });

    const result = await h.ex.sendMessage('c1', 'hello');

    assert.deepEqual(result, { commandId: 'c1', ok: false, error: 'Not connected to Antigravity Hub' });
    assert.deepEqual(h.calls.sent, []);
  });

  it('maps HubAuthError to a disconnected message', async () => {
    const h = createHarness({ active: 'conv-1', sendError: new HubAuthError(401) });

    const result = await h.ex.sendMessage('c1', 'hello');

    assert.deepEqual(result, { commandId: 'c1', ok: false, error: 'Not connected to Antigravity Hub' });
  });

  it('reports HubCertError to context for one-time rotation recovery and returns disconnected', async () => {
    const certErr = new HubCertError('127.0.0.1', 50_001);
    const h = createHarness({ active: 'conv-1', sendError: certErr });

    const result = await h.ex.sendMessage('c1', 'hello');

    assert.deepEqual(result, { commandId: 'c1', ok: false, error: 'Not connected to Antigravity Hub' });
    assert.deepEqual(h.calls.certErrors, [certErr]);
  });

  it('maps HubNotFoundError to session not found and marks the conversation missing', async () => {
    const h = createHarness({ active: 'conv-1', sendError: new HubNotFoundError('/steps') });

    const result = await h.ex.sendMessage('c1', 'hello');

    assert.deepEqual(result, { commandId: 'c1', ok: false, error: 'session not found' });
    assert.deepEqual(h.calls.markMissing, ['conv-1']);
    assert.deepEqual(h.calls.setActive, [null]);
    assert.equal(h.active(), null);
    assert.deepEqual(h.calls.refreshSteps, []);
  });

  it('maps an interaction failure without refreshing state', async () => {
    const h = createHarness({ active: 'conv-1', interactionError: new Error('interaction failed') });

    const result = await h.ex.clickApproval('c1', 'hub:allow', { interaction: permissionInteraction() });

    assert.deepEqual(result, { commandId: 'c1', ok: false, error: 'interaction failed' });
    assert.deepEqual(h.calls.invalidate, []);
    assert.deepEqual(h.calls.refreshSteps, []);
  });

  it('marks the interaction conversation missing when the Hub loses it', async () => {
    const h = createHarness({ active: 'conv-1', interactionError: new HubNotFoundError('/interaction') });

    const result = await h.ex.clickApproval('c1', 'hub:allow', { interaction: permissionInteraction() });

    assert.deepEqual(result, { commandId: 'c1', ok: false, error: 'session not found' });
    assert.deepEqual(h.calls.markMissing, ['conv-1']);
    assert.equal(h.active(), null);
    assert.deepEqual(h.calls.refreshSteps, []);
  });

  it('passes other error messages through', async () => {
    const h = createHarness({ active: 'conv-1', sendError: new Error('boom') });

    const result = await h.ex.sendMessage('c1', 'hello');

    assert.deepEqual(result, { commandId: 'c1', ok: false, error: 'boom' });
  });

  it('passes projectId from hub:project:<id> windowId on newChat and omits it for hub / hub:ws:', async () => {
    const h = createHarness({ createId: 'new-in-proj' });

    const r1 = await h.ex.newChat('c1', { windowId: 'hub:project:proj-123' });
    const r2 = await h.ex.newChat('c2', { windowId: 'hub' });
    const r3 = await h.ex.newChat('c3', { windowId: 'hub:ws:/tmp/solo' });

    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    assert.equal(r3.ok, true);
    assert.deepEqual(h.calls.createdOpts, [{ projectId: 'proj-123' }, undefined, undefined]);
  });
});
