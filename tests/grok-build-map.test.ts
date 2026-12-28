import type { DecodedTurn } from '../packages/agent/src/drivers/grok-build/blobs.js';
import type { GrokBuildPendingInteraction } from '../packages/agent/src/drivers/grok-build/client.js';
import type { LiveTurnOverlay } from '../packages/agent/src/drivers/grok-build/map.js';
import type {
  AssistantMessage,
  HumanMessage,
  PlanBlock,
  ThoughtBlock,
  TodoListBlock,
  ToolCallElement,
} from '../packages/protocol/src/index.js';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  agentModeEnumOf,
  GROK_MODE_OPTIONS,
  mapGrokInteractions,
  mapGrokTurns,
  modeInfoFromAgentMode,
} from '../packages/agent/src/drivers/grok-build/map.js';
import { chatElementSchema, commandPayloadSchema } from '../packages/protocol/src/index.js';

describe('mapGrokTurns', () => {
  it('emits HumanMessage, ThoughtBlock, ToolCallElement (with parsed unified diff), PlanBlock, TodoListBlock, and AssistantMessage with monotonic flatIndex and matching headers', () => {
    const diffString = [
      'diff --git a/src/app.ts b/src/app.ts',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -1,3 +1,3 @@',
      ' const keep = true;',
      '-const answer = 41;',
      '+const answer = 42;',
    ].join('\n');

    const turns: DecodedTurn[] = [
      {
        kind: 'agent',
        blobId: 'turn-blob-1',
        userMessageId: 'u-1',
        userMessage: {
          text: 'Fix the answer and make a plan',
          messageId: 'u-1',
          mode: 'PLAN',
          startedAtMs: 1700000001000,
        },
        steps: [
          {
            kind: 'thinking',
            text: 'Let me inspect src/app.ts first.',
            durationMs: 1450,
            startedAtMs: 1700000001100,
            completedAtMs: 1700000002550,
          },
          {
            kind: 'tool',
            toolCall: {
              toolCallId: 'call-edit-1',
              toolName: 'edit',
              status: 'completed',
              action: 'Edit',
              details: 'src/app.ts',
              filename: 'src/app.ts',
              additions: 1,
              deletions: 1,
              diffString,
              startedAtMs: 1700000002600,
            },
          },
          {
            kind: 'tool',
            toolCall: {
              toolCallId: 'call-plan-1',
              toolName: 'create_plan',
              status: 'completed',
              action: 'Create plan',
              details: 'Migration plan',
              plan: {
                name: 'Refactor Plan',
                overview: 'Upgrade the core module',
                plan: '# Refactor Plan\n\nDetails here.',
                todos: [
                  { id: 't1', content: 'Update config', status: 'completed' },
                  { id: 't2', content: 'Run tests', status: 'in_progress' },
                  { id: 't3', content: 'Dropped item', status: 'cancelled' },
                ],
              },
              startedAtMs: 1700000002700,
            },
          },
          {
            kind: 'tool',
            toolCall: {
              toolCallId: 'call-todos-1',
              toolName: 'update_todos',
              status: 'completed',
              action: 'Update todos',
              details: '1/2 completed',
              todos: [
                { id: 't1', content: 'Update config', status: 'completed' },
                { id: 't2', content: 'Run tests', status: 'pending' },
              ],
              startedAtMs: 1700000002800,
            },
          },
          {
            kind: 'assistant',
            text: 'Updated `src/app.ts` to 42.',
            startedAtMs: 1700000003000,
          },
        ],
      },
      {
        kind: 'shell',
        blobId: 'turn-blob-2',
        command: 'pnpm test',
        output: 'All tests passed',
        exitCode: 0,
      },
    ];

    const out = mapGrokTurns(turns, []);
    assert.equal(out.messages.length, 7);
    assert.equal(out.headers.length, 7);
    assert.deepEqual(
      out.messages.map(m => m.type),
      ['human', 'thought', 'tool', 'plan', 'todo_list', 'assistant', 'tool'],
    );
    assert.deepEqual(out.messages.map(m => m.flatIndex), [0, 1, 2, 3, 4, 5, 6]);
    assert.deepEqual(out.headers.map(h => h.messageId), out.messages.map(m => m.id));
    assert.deepEqual(out.headers.map(h => h.role), ['human', 'assistant', 'tool', 'assistant', 'assistant', 'assistant', 'tool']);

    // Every emitted element conforms strictly to the protocol schema.
    for (const el of out.messages) {
      const parsed = chatElementSchema.safeParse(el);
      assert.equal(parsed.success, true, `schema failed for ${el.type}: ${parsed.success ? '' : parsed.error.message}`);
    }

    const human = out.messages[0] as HumanMessage;
    assert.equal(human.id, 'user:u-1');
    assert.equal(human.text, 'Fix the answer and make a plan');
    assert.equal(human.createdAt, 1700000001000);

    const thought = out.messages[1] as ThoughtBlock;
    assert.ok(!thought.id.endsWith(':think'), 'thought id must not end with :think (ContentLiveRuntime strips it)');
    assert.equal(thought.duration, '1450ms');
    assert.equal(thought.detail, 'Let me inspect src/app.ts first.');
    assert.equal(thought.thoughtKind, 'thinking_step');

    const edit = out.messages[2] as ToolCallElement;
    assert.equal(edit.id, 'call-edit-1');
    assert.equal(edit.toolName, 'edit');
    assert.equal(edit.filename, 'src/app.ts');
    assert.equal(edit.additions, 1);
    assert.equal(edit.deletions, 1);
    assert.equal(edit.diffBlock?.blockKind, 'diff');
    assert.equal(edit.diffBlock?.filename, 'src/app.ts');
    assert.deepEqual(edit.diffBlock?.diffLines, [
      { kind: 'meta', text: 'diff --git a/src/app.ts b/src/app.ts' },
      { kind: 'meta', text: '--- a/src/app.ts' },
      { kind: 'meta', text: '+++ b/src/app.ts' },
      { kind: 'hunk', text: '@@ -1,3 +1,3 @@' },
      { kind: 'ctx', text: 'const keep = true;' },
      { kind: 'rem', text: 'const answer = 41;' },
      { kind: 'add', text: 'const answer = 42;' },
    ]);

    const plan = out.messages[3] as PlanBlock;
    assert.equal(plan.label, 'Plan');
    assert.equal(plan.title, 'Refactor Plan');
    assert.equal(plan.description, 'Upgrade the core module');
    assert.equal(plan.todosCompleted, 1);
    assert.equal(plan.todosTotal, 3);
    assert.deepEqual(plan.todos, [
      { text: 'Update config', status: 'completed' },
      { text: 'Run tests', status: 'in_progress' },
      { text: 'Dropped item', status: 'pending' },
    ]);

    const todoList = out.messages[4] as TodoListBlock;
    assert.equal(todoList.title, 'To-dos');
    assert.equal(todoList.todosCompleted, 1);
    assert.equal(todoList.todosTotal, 2);
    assert.deepEqual(todoList.todos, [
      { text: 'Update config', status: 'completed' },
      { text: 'Run tests', status: 'pending' },
    ]);

    const assistant = out.messages[5] as AssistantMessage;
    assert.equal(assistant.text, 'Updated `src/app.ts` to 42.');

    const shellTurn = out.messages[6] as ToolCallElement;
    assert.equal(shellTurn.toolName, 'shell');
    assert.equal(shellTurn.status, 'completed');
    assert.equal(shellTurn.summaryText, 'pnpm test');
    assert.ok(shellTurn.details.includes('$ pnpm test'));
    assert.ok(shellTurn.details.includes('All tests passed'));

    // includeProcess: false omits thoughts and tools cleanly while keeping human, plan, todo_list, and assistant.
    const clean = mapGrokTurns(turns, [], { includeProcess: false });
    assert.deepEqual(clean.messages.map(m => m.type), ['human', 'plan', 'todo_list', 'assistant']);
    assert.deepEqual(clean.messages.map(m => m.flatIndex), [0, 1, 2, 3]);
    assert.deepEqual(clean.headers.map(h => h.messageId), clean.messages.map(m => m.id));
  });

  it('uses startTurnOffset so tail projections and full projections assign identical turn-scoped IDs', () => {
    const turn0: DecodedTurn = {
      kind: 'agent',
      blobId: 'b0',
      userMessage: { text: 'Earlier', messageId: '' },
      steps: [{ kind: 'assistant', text: 'Earlier reply' }],
    };
    const turn1: DecodedTurn = {
      kind: 'agent',
      blobId: 'b1',
      userMessage: { text: 'Tail turn', messageId: '' },
      steps: [{ kind: 'assistant', text: 'Tail reply' }],
    };

    const tail = mapGrokTurns([turn1], [], { startTurnOffset: 1 });
    const full = mapGrokTurns([turn0, turn1], [], { startTurnOffset: 0 });

    assert.deepEqual(
      tail.messages.map(m => m.id),
      full.messages.slice(2).map(m => m.id),
    );
  });

  it('appends active and settled LiveTurnOverlay items seamlessly with deterministic IDs and never drops queued turns', () => {
    const turns: DecodedTurn[] = [
      {
        kind: 'agent',
        blobId: 'b0',
        userMessageId: 'u-0',
        userMessage: { text: 'Initial prompt', messageId: 'u-0', startedAtMs: 1000 },
        steps: [{ kind: 'assistant', text: 'Initial answer', startedAtMs: 1100 }],
      },
    ];

    const settledOverlay: LiveTurnOverlay = {
      turnId: 'turn-1',
      baseTurnCount: 1,
      userMessageId: 'u-1',
      userText: 'First live turn',
      startedAtMs: 2000,
      thinkingText: 'Thinking about turn 1',
      assistantText: 'Settled answer waiting for blobs',
      tools: [
        {
          toolCallId: 'live-tool-1',
          toolName: 'read',
          status: 'completed',
          action: 'Read',
          details: 'src/index.ts',
          filename: 'src/index.ts',
          startedAtMs: 2100,
        },
      ],
      settled: true,
      settledAtMs: 2500,
    };

    const queuedActiveOverlay: LiveTurnOverlay = {
      turnId: 'turn-2',
      baseTurnCount: 1,
      userMessageId: 'u-2',
      userText: 'Queued second turn',
      startedAtMs: 3000,
      thinkingText: 'Streaming thought...',
      assistantText: 'Streaming reply...',
      tools: [
        {
          toolCallId: 'live-tool-2',
          toolName: 'edit',
          status: 'loading',
          action: 'Edit',
          details: 'src/index.ts',
          filename: 'src/index.ts',
          diffString: '-old\n+new\n',
        },
      ],
      settled: false,
    };

    const firstPass = mapGrokTurns(turns, [settledOverlay, queuedActiveOverlay]);
    const secondPass = mapGrokTurns(turns, [settledOverlay, queuedActiveOverlay]);

    assert.deepEqual(firstPass.messages.map(m => m.id), secondPass.messages.map(m => m.id));
    assert.deepEqual(
      firstPass.messages.map(m => m.type),
      [
        'human',
        'assistant',
        // settledOverlay
        'human',
        'thought',
        'tool',
        'assistant',
        // queuedActiveOverlay
        'human',
        'thought',
        'tool',
        'assistant',
      ],
    );
    assert.deepEqual(firstPass.messages.map(m => m.flatIndex), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    assert.deepEqual(firstPass.headers.map(h => h.messageId), firstPass.messages.map(m => m.id));

    // Settled overlay assistant is complete; active streaming overlay assistant & loading tool are incomplete.
    assert.equal(firstPass.headers[5].complete, true);
    assert.equal(firstPass.headers[7].complete, false);
    assert.equal(firstPass.headers[8].complete, false);
    assert.equal(firstPass.headers[9].complete, false);

    // Live edit tool parses diffString too.
    const liveEdit = firstPass.messages[8] as ToolCallElement;
    assert.equal(liveEdit.diffBlock?.blockKind, 'diff');
    assert.equal(liveEdit.additions, 1);
    assert.equal(liveEdit.deletions, 1);

    // Once turn-1 lands in decoded turns with matching userMessageId, it is not duplicated while turn-2 stays intact.
    const hydratedTurns: DecodedTurn[] = [
      ...turns,
      {
        kind: 'agent',
        blobId: 'b1',
        userMessageId: 'u-1',
        userMessage: { text: 'First live turn', messageId: 'u-1', startedAtMs: 2000 },
        steps: [{ kind: 'assistant', text: 'Settled answer waiting for blobs', startedAtMs: 2500 }],
      },
    ];
    const afterHandoff = mapGrokTurns(hydratedTurns, [settledOverlay, queuedActiveOverlay]);
    assert.equal(afterHandoff.messages.filter(m => m.id === 'user:u-1').length, 1);
    assert.ok(afterHandoff.messages.some(m => m.id === 'user:u-2'));

    // includeProcess: false omits overlay thoughts & tools while retaining overlay user & assistant messages.
    const overlayNoProcess = mapGrokTurns([], [queuedActiveOverlay], { includeProcess: false });
    assert.deepEqual(overlayNoProcess.messages.map(m => m.type), ['human', 'assistant']);
    assert.deepEqual(overlayNoProcess.headers.map(h => h.complete), [true, false]);
  });

  it('handles diff edge cases (+++code, no-newline meta, >200-line cap, derived counts), failed shell/plan tools, and surrogate-safe truncation', () => {
    const bigDiffLines = [
      '--- a/src/big.ts',
      '+++ b/src/big.ts',
      '@@ -1,3 +1,205 @@',
      '+++counter;',
      '---legacy;',
      '\\ No newline at end of file',
      ...Array.from({ length: 205 }, (_, i) => `+line ${i}`),
    ];

    // TRUNCATION_MARK is 12 UTF-16 code units; place a 2-unit emoji across the cut boundary and exceed 64 KiB total.
    const oversizedAssistant = `${'a'.repeat(64 * 1024 - 13)}😀${'x'.repeat(30)}`;

    const turns: DecodedTurn[] = [
      {
        kind: 'agent',
        blobId: 'b-edge',
        userMessage: { text: 'Edge checks', messageId: 'u-edge' },
        steps: [
          {
            kind: 'tool',
            toolCall: {
              toolCallId: 'call-big-edit',
              toolName: 'edit',
              status: 'completed',
              action: 'Edit',
              details: 'src/big.ts',
              filename: 'src/big.ts',
              diffString: bigDiffLines.join('\n'),
            },
          },
          {
            kind: 'tool',
            toolCall: {
              toolCallId: 'call-failed-plan',
              toolName: 'create_plan',
              status: 'error',
              action: 'Create plan',
              details: 'Plan generation failed',
              plan: { plan: '' },
            },
          },
          {
            kind: 'assistant',
            text: oversizedAssistant,
          },
        ],
      },
      {
        kind: 'shell',
        blobId: 'b-shell-fail',
        command: 'exit 2',
        output: 'boom',
        exitCode: 2,
      },
    ];

    const out = mapGrokTurns(turns, []);
    const edit = out.messages[1] as ToolCallElement;
    assert.equal(edit.additions, 206);
    assert.equal(edit.deletions, 1);
    assert.equal(edit.diffBlock?.diffLines?.length, 201);
    assert.deepEqual(edit.diffBlock?.diffLines?.slice(0, 6), [
      { kind: 'meta', text: '--- a/src/big.ts' },
      { kind: 'meta', text: '+++ b/src/big.ts' },
      { kind: 'hunk', text: '@@ -1,3 +1,205 @@' },
      { kind: 'add', text: '++counter;' },
      { kind: 'rem', text: '--legacy;' },
      { kind: 'meta', text: '\\ No newline at end of file' },
    ]);
    assert.equal(edit.diffBlock?.diffLines?.[200].kind, 'meta');
    assert.match(edit.diffBlock?.diffLines?.[200].text ?? '', /more lines/);

    // Empty failed create_plan degrades to a tool row so the error stays visible.
    const failedPlan = out.messages[2] as ToolCallElement;
    assert.equal(failedPlan.type, 'tool');
    assert.equal(failedPlan.status, 'error');
    assert.equal(failedPlan.details, 'Plan generation failed');

    // Surrogate-safe truncation never ends with a dangling high surrogate.
    const assistant = out.messages[3] as AssistantMessage;
    assert.ok(assistant.text.endsWith('…[truncated]'));
    assert.ok(assistant.text.length <= 64 * 1024);
    const charBeforeMark = assistant.text.charCodeAt(assistant.text.length - '…[truncated]'.length - 1);
    assert.ok(charBeforeMark < 0xD800 || charBeforeMark > 0xDBFF);

    // Non-zero exit shell turn surfaces as error.
    const failedShell = out.messages[4] as ToolCallElement;
    assert.equal(failedShell.status, 'error');
    assert.equal(failedShell.action, 'Run command (exit 2)');
  });

  it('keeps errored and cancelled create_plan and update_todos with non-empty args as ToolCallElement instead of hiding failures behind PlanBlock/TodoListBlock', () => {
    const turns: DecodedTurn[] = [
      {
        kind: 'agent',
        blobId: 'b-fail-plan-todos',
        userMessage: { text: 'Make plan and todos', messageId: 'u-fail' },
        steps: [
          {
            kind: 'tool',
            toolCall: {
              toolCallId: 'call-plan-err',
              toolName: 'create_plan',
              status: 'error',
              action: 'Create plan',
              details: 'Refactor Plan\nDisk full',
              plan: {
                name: 'Refactor Plan',
                overview: 'Upgrade core',
                plan: '# Refactor Plan\nDetails',
                todos: [{ id: 't1', content: 'Step 1', status: 'pending' }],
              },
            },
          },
          {
            kind: 'tool',
            toolCall: {
              toolCallId: 'call-plan-cancel',
              toolName: 'create_plan',
              status: 'cancelled',
              action: 'Create plan',
              details: 'Refactor Plan\nRejected by user',
              plan: {
                name: 'Refactor Plan',
                plan: '# Plan body',
              },
            },
          },
          {
            kind: 'tool',
            toolCall: {
              toolCallId: 'call-todos-err',
              toolName: 'update_todos',
              status: 'error',
              action: 'Update todos',
              details: '0/1 completed\nFailed to save todos',
              todos: [{ id: 't1', content: 'Run tests', status: 'pending' }],
            },
          },
          {
            kind: 'tool',
            toolCall: {
              toolCallId: 'call-todos-cancel',
              toolName: 'update_todos',
              status: 'cancelled',
              action: 'Update todos',
              details: '0/1 completed\nRejected',
              todos: [{ id: 't1', content: 'Run tests', status: 'pending' }],
            },
          },
        ],
      },
    ];

    const out = mapGrokTurns(turns, []);
    assert.deepEqual(out.messages.map(m => m.type), ['human', 'tool', 'tool', 'tool', 'tool']);

    const [planErr, planCancel, todosErr, todosCancel] = out.messages.slice(1) as ToolCallElement[];
    assert.equal(planErr.toolName, 'create_plan');
    assert.equal(planErr.status, 'error');
    assert.ok(planErr.details.includes('Disk full'));

    assert.equal(planCancel.toolName, 'create_plan');
    assert.equal(planCancel.status, 'cancelled');
    assert.ok(planCancel.details.includes('Rejected by user'));

    assert.equal(todosErr.toolName, 'update_todos');
    assert.equal(todosErr.status, 'error');
    assert.ok(todosErr.details.includes('Failed to save todos'));

    assert.equal(todosCancel.toolName, 'update_todos');
    assert.equal(todosCancel.status, 'cancelled');
    assert.ok(todosCancel.details.includes('Rejected'));

    // When includeProcess is false, errored/cancelled tool rows are omitted like other tools.
    const clean = mapGrokTurns(turns, [], { includeProcess: false });
    assert.deepEqual(clean.messages.map(m => m.type), ['human']);
  });
});

describe('mapGrokInteractions', () => {
  it('maps exec_approval (SHELL/WRITE/DELETE/READ/MCP) with approve/reject actions and HubInteraction coordinates', () => {
    const interactions: GrokBuildPendingInteraction[] = [
      {
        interactionId: 'int-shell',
        execApproval: {
          operation: { type: 'SHELL', command: 'rm -rf dist', reason: 'Clean build dir' },
        },
      },
      {
        interactionId: 'int-write',
        execApproval: {
          operation: { type: 'WRITE', path: 'src/index.ts', reason: 'Update entry' },
        },
      },
      {
        interactionId: 'int-delete',
        execApproval: {
          operation: { type: 'DELETE', path: 'tmp/old.ts' },
        },
      },
      {
        interactionId: 'int-read',
        execApproval: {
          operation: { type: 'READ', paths: ['/etc/hosts'] },
        },
      },
      {
        interactionId: 'int-mcp',
        execApproval: {
          operation: { type: 'MCP', serverName: 'github', toolName: 'create_issue', description: 'Open bug ticket' },
        },
      },
    ];

    const out = mapGrokInteractions('sid-1', interactions);
    assert.equal(out.questionnaire, null);
    assert.equal(out.approvals.length, 5);

    assert.deepEqual(
      out.approvals.map(a => ({ id: a.id, kind: a.interaction?.kind, stepIndex: a.interaction?.stepIndex })),
      [
        { id: 'int-shell', kind: 'run_command', stepIndex: 0 },
        { id: 'int-write', kind: 'permission', stepIndex: 0 },
        { id: 'int-delete', kind: 'permission', stepIndex: 0 },
        { id: 'int-read', kind: 'permission', stepIndex: 0 },
        { id: 'int-mcp', kind: 'permission', stepIndex: 0 },
      ],
    );

    for (const approval of out.approvals) {
      assert.deepEqual(approval.actions, [
        { label: '允许', type: 'approve', selectorPath: 'hub:allow' },
        { label: '拒绝', type: 'reject', selectorPath: 'hub:deny' },
      ]);
      assert.deepEqual(approval.interaction, {
        transport: 'hub',
        conversationId: 'sid-1',
        trajectoryId: approval.id,
        stepIndex: 0,
        kind: approval.id === 'int-shell' ? 'run_command' : 'permission',
      });
      // Wire validation check against commandPayloadSchema.
      const valid = commandPayloadSchema.safeParse({
        commandId: 'cmd-1',
        approvalId: approval.id,
        interaction: approval.interaction,
      });
      assert.equal(valid.success, true);
    }

    assert.ok(out.approvals[0].description.includes('rm -rf dist'));
    assert.ok(out.approvals[0].description.includes('Clean build dir'));
    assert.ok(out.approvals[1].description.includes('src/index.ts'));
    assert.ok(out.approvals[2].description.includes('tmp/old.ts'));
    assert.ok(out.approvals[3].description.includes('/etc/hosts'));
    assert.ok(out.approvals[4].description.includes('github/create_issue'));
  });

  it('maps ask_question_interaction_query to Questionnaire preserving optionId and query.id', () => {
    const out = mapGrokInteractions('sid-ask', [
      {
        interactionId: 'int-ask-1',
        interactionQuery: {
          id: 7,
          askQuestionInteractionQuery: {
            title: 'Project setup',
            questions: [
              {
                id: 'q-framework',
                prompt: 'Which framework?',
                allowMultiple: false,
                options: [
                  { id: 'opt-react', label: 'React' },
                  { id: 'opt-vue', label: 'Vue' },
                ],
              },
              {
                id: 'q-features',
                prompt: 'Enable extras?',
                allowMultiple: true,
                options: [
                  { optionId: 'opt-lint', label: 'ESLint' },
                  { optionId: 'opt-test', label: 'Tests' },
                ],
              },
            ],
          },
        },
      },
    ]);

    assert.equal(out.approvals.length, 0);
    assert.ok(out.questionnaire);
    assert.equal(out.questionnaire.composerId, 'sid-ask');
    assert.equal(out.questionnaire.skipSelectorPath, 'hub:skip');
    assert.equal(out.questionnaire.continueSelectorPath, 'hub:submit');
    assert.equal(out.questionnaire.skipLabel, '取消');
    assert.equal(out.questionnaire.continueLabel, '提交');
    assert.deepEqual(out.questionnaire.interaction, {
      transport: 'hub',
      conversationId: 'sid-ask',
      trajectoryId: 'int-ask-1',
      stepIndex: 7,
      kind: 'ask_question',
    });
    assert.equal(out.questionnaire.questions.length, 2);
    assert.equal(out.questionnaire.questions[0].text, 'Which framework?');
    assert.equal(out.questionnaire.questions[0].multiSelect, false);
    assert.deepEqual(out.questionnaire.questions[0].options, [
      { letter: '1', label: 'React', isFreeform: false, selectorPath: 'hub:0:opt-react', optionId: 'opt-react' },
      { letter: '2', label: 'Vue', isFreeform: false, selectorPath: 'hub:0:opt-vue', optionId: 'opt-vue' },
    ]);
    assert.equal(out.questionnaire.questions[1].multiSelect, true);
    assert.deepEqual(
      out.questionnaire.questions[1].options.map(o => o.optionId),
      ['opt-lint', 'opt-test'],
    );
  });

  it('supports single-question snake_case ask_question with nested args and snake_case exec_approval / allowlisted queries', () => {
    const out = mapGrokInteractions('sid-snake', [
      {
        interactionId: 'int-shell-snake',
        exec_approval: {
          operation: { type: 'EXEC_OPERATION_TYPE_SHELL', command: 'ls -la' },
        },
      },
      {
        interactionId: 'int-single-ask',
        interaction_query: {
          id: '9',
          ask_question_interaction_query: {
            args: {
              title: 'Confirm target',
              questions: [
                {
                  id: 'q1',
                  prompt: 'Deploy now?',
                  allow_multiple: false,
                  options: [
                    { option_id: 'yes', label: 'Yes' },
                    { option_id: 'other', label: 'Other', is_freeform: true },
                  ],
                },
              ],
            },
          },
        },
      },
      {
        interactionId: 'int-mode-snake',
        interaction_query: {
          id: 14,
          switch_mode_request_query: { to_mode_id: 'AGENT_MODE_DEBUG' },
        },
      },
    ]);

    assert.equal(out.approvals.length, 2);
    assert.equal(out.approvals[0].interaction?.kind, 'run_command');
    assert.equal(out.approvals[1].interaction?.kind, 'approval');
    assert.equal(out.approvals[1].interaction?.stepIndex, 14);
    assert.ok(out.approvals[1].description.includes('Debug'));

    assert.ok(out.questionnaire);
    assert.deepEqual(out.questionnaire.interaction, {
      transport: 'hub',
      conversationId: 'sid-snake',
      trajectoryId: 'int-single-ask',
      stepIndex: 9,
      kind: 'ask_question',
      question: 'Deploy now?',
      options: [
        { id: 'yes', text: 'Yes' },
        { id: 'other', text: 'Other' },
      ],
      multiSelect: false,
    });
    assert.equal(out.questionnaire.questions[0].options[1].isFreeform, true);
    const valid = commandPayloadSchema.safeParse({
      commandId: 'cmd-q',
      interaction: out.questionnaire.interaction,
    });
    assert.equal(valid.success, true);
  });

  it('maps allowlisted approval queries (switch_mode, web_search, web_fetch) with kind=approval and stepIndex=query.id', () => {
    const out = mapGrokInteractions('sid-q', [
      {
        interactionId: 'int-mode',
        interactionQuery: {
          id: 11,
          switchModeRequestQuery: { toModeId: 'AGENT_MODE_PLAN', explanation: 'Need a plan first' },
        },
      },
      {
        interactionId: 'int-search',
        interactionQuery: {
          id: 12,
          webSearchRequestQuery: { searchTerm: 'node http2 connect rpc' },
        },
      },
      {
        interactionId: 'int-fetch',
        interactionQuery: {
          id: 13,
          webFetchRequestQuery: { url: 'https://example.com/spec' },
        },
      },
    ]);

    assert.equal(out.questionnaire, null);
    assert.equal(out.approvals.length, 3);
    assert.deepEqual(
      out.approvals.map(a => a.interaction),
      [
        { transport: 'hub', conversationId: 'sid-q', trajectoryId: 'int-mode', stepIndex: 11, kind: 'approval' },
        { transport: 'hub', conversationId: 'sid-q', trajectoryId: 'int-search', stepIndex: 12, kind: 'approval' },
        { transport: 'hub', conversationId: 'sid-q', trajectoryId: 'int-fetch', stepIndex: 13, kind: 'approval' },
      ],
    );
    for (const approval of out.approvals) {
      assert.deepEqual(approval.actions, [
        { label: '允许', type: 'approve', selectorPath: 'hub:allow' },
        { label: '拒绝', type: 'reject', selectorPath: 'hub:deny' },
      ]);
    }
    assert.ok(out.approvals[0].description.includes('Plan'));
    assert.ok(out.approvals[0].description.includes('Need a plan first'));
    assert.ok(out.approvals[1].description.includes('node http2 connect rpc'));
    assert.ok(out.approvals[2].description.includes('https://example.com/spec'));
  });

  it('skips non-allowlisted interactions (create_plan_request_query, mcp_elicitation, unknown) without emitting any card', () => {
    const out = mapGrokInteractions('sid-skip', [
      {
        interactionId: 'int-plan',
        interactionQuery: {
          id: 21,
          createPlanRequestQuery: { planUri: 'file:///plan.md' },
        },
      },
      {
        interactionId: 'int-plan-snake',
        interaction_query: {
          id: 22,
          create_plan_request_query: { plan_uri: 'file:///plan2.md' },
        },
      },
      {
        interactionId: 'int-elicit-top',
        mcpElicitation: { serverName: 'foo', message: 'enter secret' },
      },
      {
        interactionId: 'int-elicit-query',
        interactionQuery: {
          id: 23,
          mcp_elicitation: { server_name: 'bar' },
        },
      },
      {
        interactionId: 'int-unknown-query',
        interactionQuery: {
          id: 24,
          futureExperimentalQuery: { hello: 'world' },
        },
      },
      {
        interactionId: 'int-unknown-top',
        futureTopLevelInteraction: { hello: 'world' },
      },
    ]);

    assert.deepEqual(out.approvals, []);
    assert.equal(out.questionnaire, null);
  });
});

describe('mode helpers', () => {
  it('maps AGENT_MODE_PLAN to ModeInfo with current display label Plan, currentId plan, and all 4 modes', () => {
    const info = modeInfoFromAgentMode('AGENT_MODE_PLAN');
    assert.equal(info.current, 'Plan');
    assert.equal(info.currentId, 'plan');
    assert.deepEqual(
      info.available.map(m => ({ id: m.id, label: m.label })),
      [
        { id: 'agent', label: 'Agent' },
        { id: 'plan', label: 'Plan' },
        { id: 'ask', label: 'Ask' },
        { id: 'debug', label: 'Debug' },
      ],
    );
    assert.equal(GROK_MODE_OPTIONS.length, 4);

    // Override takes precedence over daemon mode.
    const overridden = modeInfoFromAgentMode('AGENT_MODE_PLAN', 'debug');
    assert.equal(overridden.current, 'Debug');
    assert.equal(overridden.currentId, 'debug');

    // Unspecified / undefined falls back to Agent.
    assert.equal(modeInfoFromAgentMode(undefined).current, 'Agent');
    assert.equal(modeInfoFromAgentMode('AGENT_MODE_UNSPECIFIED').currentId, 'agent');
    assert.equal(modeInfoFromAgentMode('ASK').current, 'Ask');
  });

  it('maps canonical mode ids to AGENT_MODE_* enums and rejects unknown ids', () => {
    assert.equal(agentModeEnumOf('agent'), 'AGENT_MODE_AGENT');
    assert.equal(agentModeEnumOf('plan'), 'AGENT_MODE_PLAN');
    assert.equal(agentModeEnumOf('ask'), 'AGENT_MODE_ASK');
    assert.equal(agentModeEnumOf('debug'), 'AGENT_MODE_DEBUG');
    assert.equal(agentModeEnumOf('unknown'), undefined);
    assert.equal(agentModeEnumOf(''), undefined);
  });
});
