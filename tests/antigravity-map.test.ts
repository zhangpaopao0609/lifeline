import type { HubStep } from '../packages/agent/src/drivers/antigravity/client.js';
import type {
  AssistantMessage,
  HumanMessage,
  NotificationElement,
  Questionnaire,
  ToolCallElement,
} from '../packages/protocol/src/index.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { mapSteps } from '../packages/agent/src/drivers/antigravity/map.js';

const fixtures = JSON.parse(
  readFileSync(new URL('./fixtures/antigravity/steps.json', import.meta.url), 'utf8'),
) as Record<string, HubStep>;

const TRUNCATION_MARK = '…[truncated]';

describe('mapSteps', () => {
  it('maps user input to a human message and header', () => {
    const out = mapSteps([fixtures.userInput]);
    assert.equal(out.messages.length, 1);

    const message = out.messages[0] as HumanMessage;
    assert.equal(message.type, 'human');
    assert.equal(message.id, 'step:0');
    assert.equal(message.flatIndex, 0);
    assert.equal(message.text, 'hello');
    assert.deepEqual(message.mentions, []);
    assert.equal(message.createdAt, Date.parse('2026-12-03T14:53:23.626Z'));

    assert.deepEqual(out.headers, [{
      messageId: 'step:0',
      role: 'human',
      createdAt: Date.parse('2026-12-03T14:53:23.626Z'),
      preview: 'hello',
      complete: true,
    }]);
  });

  it('joins user input items with newlines and caps the header preview', () => {
    const out = mapSteps([{
      ...fixtures.userInput,
      userInput: { items: [{ text: 'first' }, { text: 'second' }] },
    }]);
    assert.equal((out.messages[0] as HumanMessage).text, 'first\nsecond');

    const long = mapSteps([{
      ...fixtures.userInput,
      userInput: { items: [{ text: 'p'.repeat(300) }] },
    }]);
    assert.equal(long.headers[0].preview, 'p'.repeat(200));
  });

  it('prefers step.idx over the array index', () => {
    const out = mapSteps([fixtures.userInputIndexed]);
    assert.equal(out.messages[0].id, 'step:7');
    assert.equal(out.messages[0].flatIndex, 7);
    assert.equal(out.headers[0].messageId, 'step:7');
  });

  it('allocates a free index when explicit idx and array positions would collide', () => {
    const out = mapSteps([
      { ...fixtures.userInput, idx: 1, userInput: { items: [{ text: 'explicit' }] } },
      { ...fixtures.userInput, userInput: { items: [{ text: 'auto' }] } },
    ]);
    assert.deepEqual(out.messages.map(message => message.id), ['step:1', 'step:2']);
    assert.deepEqual(out.messages.map(message => message.flatIndex), [1, 2]);
  });

  it('maps a planner response to an assistant message, preferring modifiedResponse', () => {
    const out = mapSteps([fixtures.plannerResponse]);
    const message = out.messages[0] as AssistantMessage;
    assert.equal(message.type, 'assistant');
    assert.equal(message.id, 'step:0');
    assert.equal(message.text, 'edited response');
    assert.equal(out.headers[0].role, 'assistant');

    const fallback = mapSteps([{
      ...fixtures.plannerResponse,
      plannerResponse: { response: 'fallback response' },
    }]);
    assert.equal((fallback.messages[0] as AssistantMessage).text, 'fallback response');
  });

  it('skips empty planner responses and truncates oversized assistant text', () => {
    const empty = mapSteps([{
      ...fixtures.plannerResponse,
      plannerResponse: { response: '', modifiedResponse: '' },
    }]);
    assert.equal(empty.messages.length, 0);
    assert.equal(empty.headers.length, 0);

    const long = mapSteps([{
      ...fixtures.plannerResponse,
      plannerResponse: { response: 'a'.repeat(70 * 1024) },
    }]);
    const text = (long.messages[0] as AssistantMessage).text;
    assert.equal(text.length, 64 * 1024);
    assert.ok(text.endsWith(TRUNCATION_MARK));
  });

  it('maps a run command to a tool row with command summary and truncated details so it folds like Cursor and CodeBuddy', () => {
    const out = mapSteps([{
      ...fixtures.runCommand,
      runCommand: {
        ...fixtures.runCommand.runCommand,
        combinedOutput: { full: 'x'.repeat(5000) },
      },
    }]);
    const row = out.messages[0] as ToolCallElement;
    assert.equal(row.type, 'tool');
    assert.equal(row.id, 'call_run_1');
    assert.equal(row.toolCallId, 'call_run_1');
    assert.equal(row.toolName, 'run_command');
    assert.equal(row.action, 'Run command');
    assert.equal(row.status, 'completed');
    assert.equal(row.summaryText, 'echo hi');
    assert.ok(row.details.startsWith('$ echo hi\n'));
    assert.equal(row.details.length, 4096);
    assert.ok(row.details.endsWith(TRUNCATION_MARK));

    assert.equal(out.headers[0].role, 'tool');
    assert.equal(out.headers[0].complete, true);
  });

  it('maps view file, code action, search web, subagent and generic to tool rows', () => {
    const out = mapSteps([
      fixtures.viewFile,
      fixtures.codeAction,
      fixtures.searchWeb,
      fixtures.invokeSubagent,
      fixtures.generic,
    ]);
    const rows = out.messages as ToolCallElement[];
    assert.equal(rows.length, 5);
    assert.deepEqual(rows.map(row => row.type), ['tool', 'tool', 'tool', 'tool', 'tool']);
    assert.deepEqual(rows.map(row => row.action), [
      'Read /home/dev/project/src/app.ts',
      'Edit',
      'Search',
      'Subagent',
      'Tool',
    ]);
    assert.deepEqual(rows.map(row => row.status), [
      'completed',
      'loading',
      'error',
      'cancelled',
      'loading',
    ]);
    assert.deepEqual(rows.map(row => row.toolCallId), [
      'call_view_1',
      'call_edit_1',
      'call_search_1',
      'call_subagent_1',
      'call_generic_1',
    ]);
    assert.deepEqual(out.headers.map(header => header.role), ['tool', 'tool', 'tool', 'tool', 'tool']);
    assert.equal(out.headers[1].complete, false);
    assert.equal(out.headers[2].complete, true);
  });

  it('truncates tool details to 2048 characters', () => {
    const out = mapSteps([{
      ...fixtures.generic,
      generic: { description: 'd'.repeat(3000) },
    }]);
    const row = out.messages[0] as ToolCallElement;
    assert.equal(row.details.length, 2048);
    assert.ok(row.details.endsWith(TRUNCATION_MARK));
  });

  it('does not split surrogate pairs when cutting previews or details', () => {
    const previewText = `${'a'.repeat(199)}😀${'b'.repeat(10)}`;
    const previewOut = mapSteps([{
      ...fixtures.userInput,
      userInput: { items: [{ text: previewText }] },
    }]);
    assert.equal(previewOut.headers[0].preview, 'a'.repeat(199));

    const details = `${'a'.repeat(2035)}😀${'b'.repeat(100)}`;
    const detailsOut = mapSteps([{
      ...fixtures.generic,
      generic: { description: details },
    }]);
    const row = detailsOut.messages[0] as ToolCallElement;
    assert.equal(row.details, `${'a'.repeat(2035)}${TRUNCATION_MARK}`);
  });

  it('skips system messages without emitting a message or header', () => {
    const out = mapSteps([fixtures.systemMessage]);
    assert.equal(out.messages.length, 0);
    assert.equal(out.headers.length, 0);
    assert.equal(out.lastStepType, 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE');
  });

  it('maps errors to a notification element', () => {
    const out = mapSteps([fixtures.errorMessage]);
    const element = out.messages[0] as NotificationElement;
    assert.equal(element.type, 'notification');
    assert.equal(element.status, 'error');
    assert.equal(element.title, 'Tool execution failed: permission denied');
    assert.equal(out.headers[0].role, 'assistant');

    const long = mapSteps([{
      ...fixtures.errorMessage,
      errorMessage: { message: 'e'.repeat(2500) },
    }]);
    const title = (long.messages[0] as NotificationElement).title;
    assert.equal(title.length, 2000);
    assert.ok(title.endsWith(TRUNCATION_MARK));

    const nested = mapSteps([{
      ...fixtures.errorMessage,
      errorMessage: {
        error: {
          userErrorMessage: 'Agent execution terminated due to error.',
          shortError: 'upstream timeout',
        },
      },
    }]);
    assert.equal((nested.messages[0] as NotificationElement).title, 'Agent execution terminated due to error.');
  });

  it('maps a single ask_question to a questionnaire, not a chat bubble', () => {
    const out = mapSteps([fixtures.askQuestion], { conversationId: 'conv-ask' });
    assert.equal(out.messages.length, 0);
    assert.equal(out.headers.length, 0);
    assert.equal(out.approvals.length, 0);
    assert.equal(out.waiting, true);

    const questionnaire = out.questionnaire as Questionnaire;
    assert.equal(questionnaire.composerId, 'conv-ask');
    assert.equal(questionnaire.questions.length, 1);
    assert.equal(questionnaire.questions[0].number, '1');
    assert.equal(questionnaire.questions[0].text, '今天选 A 还是 B？');
    assert.equal(questionnaire.questions[0].isActive, true);
    assert.equal(questionnaire.questions[0].multiSelect, false);
    assert.deepEqual(questionnaire.questions[0].options, [
      { letter: '1', label: 'A', isFreeform: false, selectorPath: 'hub:0:1', optionId: '1' },
      { letter: '2', label: 'B', isFreeform: false, selectorPath: 'hub:0:2', optionId: '2' },
    ]);
    assert.equal(questionnaire.activeIndex, 0);
    assert.equal(questionnaire.totalLabel, '');
    assert.equal(questionnaire.skipSelectorPath, 'hub:skip');
    assert.equal(questionnaire.continueSelectorPath, 'hub:submit');
    assert.equal(questionnaire.skipLabel, '取消');
    assert.equal(questionnaire.continueLabel, '提交');
    assert.equal(questionnaire.continueDisabled, false);
    assert.deepEqual(questionnaire.interaction, {
      transport: 'hub',
      conversationId: 'conv-ask',
      trajectoryId: 'traj-ask',
      stepIndex: 3,
      kind: 'ask_question',
      question: '今天选 A 还是 B？',
      options: [
        { id: '1', text: 'A' },
        { id: '2', text: 'B' },
      ],
      multiSelect: false,
    });
  });

  it('maps every question of a multi-question, multi-select ask_question', () => {
    const out = mapSteps([fixtures.multiAskQuestion], { conversationId: 'conv-multi' });
    const questionnaire = out.questionnaire as Questionnaire;
    assert.equal(questionnaire.questions.length, 2);
    assert.deepEqual(questionnaire.questions.map(question => question.number), ['1', '2']);
    assert.deepEqual(questionnaire.questions.map(question => question.text), [
      '今天选 A 还是 B？',
      '语言偏好？可多选',
    ]);
    assert.equal(questionnaire.questions[0].multiSelect, false);
    assert.equal(questionnaire.questions[1].multiSelect, true);
    assert.deepEqual(questionnaire.questions[1].options, [
      { letter: '1', label: '中文', isFreeform: false, selectorPath: 'hub:1:1', optionId: '1' },
      { letter: '2', label: 'English', isFreeform: false, selectorPath: 'hub:1:2', optionId: '2' },
      { letter: '3', label: '双语', isFreeform: false, selectorPath: 'hub:1:3', optionId: '3' },
    ]);
    assert.equal(questionnaire.skipSelectorPath, 'hub:skip');
    assert.equal(questionnaire.continueSelectorPath, 'hub:submit');
    assert.equal(questionnaire.totalLabel, '');
    assert.deepEqual(questionnaire.interaction, {
      transport: 'hub',
      conversationId: 'conv-multi',
      trajectoryId: 'traj-multi',
      stepIndex: 5,
      kind: 'ask_question',
    });
    assert.equal(out.waiting, true);
  });

  it('does not show a questionnaire for an answered ask_question', () => {
    for (const status of ['CORTEX_STEP_STATUS_DONE', 'CORTEX_STEP_STATUS_ERROR', 'CORTEX_STEP_STATUS_CANCELLED']) {
      const out = mapSteps([{ ...fixtures.askQuestion, status }], { conversationId: 'conv-ask' });
      assert.equal(out.questionnaire, null, status);
      assert.equal(out.waiting, false, status);
      assert.equal(out.messages.length, 0, status);
      assert.equal(out.approvals.length, 0, status);
    }
  });

  it('marks the session waiting only when the user has a card to act on', () => {
    const waitingSystem = mapSteps([{ ...fixtures.systemMessage, status: 'CORTEX_STEP_STATUS_WAITING' }]);
    assert.equal(waitingSystem.waiting, false);

    const waitingUser = mapSteps([{ ...fixtures.userInput, status: 'CORTEX_STEP_STATUS_WAITING' }]);
    assert.equal(waitingUser.waiting, false);

    const waitingTool = mapSteps([{ ...fixtures.generic, status: 'CORTEX_STEP_STATUS_WAITING' }]);
    assert.equal(waitingTool.waiting, false);

    const waitingQuestion = mapSteps([fixtures.askQuestion], { conversationId: 'conv-ask' });
    assert.equal(waitingQuestion.waiting, true);

    const waitingPermission = mapSteps([fixtures.permissionWaiting], { conversationId: 'conv-approvals' });
    assert.equal(waitingPermission.waiting, true);
  });

  it('maps permission, run command and approval interactions to deduped approvals', () => {
    const out = mapSteps([
      fixtures.permissionWaiting,
      fixtures.runCommandWaiting,
      fixtures.approvalWaiting,
      fixtures.runCommandWaiting,
    ], { conversationId: 'conv-approvals' });

    assert.equal(out.approvals.length, 3);
    assert.equal(out.waiting, true);
    assert.deepEqual(out.approvals.map(approval => approval.interaction?.kind), [
      'permission',
      'run_command',
      'approval',
    ]);
    assert.deepEqual(out.approvals.map(approval => approval.id), [
      'hub:conv-approvals:traj-permission:4',
      'hub:conv-approvals:traj-run:6',
      'hub:conv-approvals:traj-approval:8',
    ]);
    assert.deepEqual(out.approvals.map(approval => approval.description), [
      'Allow editing app.ts',
      'echo antigravity-approval-test',
      'Confirm the proposed plan',
    ]);
    assert.deepEqual(out.approvals[0].actions, [
      { label: '允许', type: 'approve', selectorPath: 'hub:allow' },
      { label: '拒绝', type: 'reject', selectorPath: 'hub:deny' },
    ]);
    assert.deepEqual(out.approvals[0].interaction, {
      transport: 'hub',
      conversationId: 'conv-approvals',
      trajectoryId: 'traj-permission',
      stepIndex: 4,
      kind: 'permission',
    });
  });

  it('keeps approvals distinct across trajectories with the same step index', () => {
    const first = {
      ...fixtures.permissionWaiting,
      metadata: {
        ...fixtures.permissionWaiting.metadata,
        sourceTrajectoryStepInfo: { trajectoryId: 'traj-a', stepIndex: 4 },
      },
    };
    const second = {
      ...first,
      metadata: {
        ...first.metadata,
        sourceTrajectoryStepInfo: { trajectoryId: 'traj-b', stepIndex: 4 },
      },
    };

    const out = mapSteps([first, second], { conversationId: 'conv-approvals' });
    assert.equal(out.approvals.length, 2);
    assert.deepEqual(out.approvals.map(approval => approval.id), [
      'hub:conv-approvals:traj-a:4',
      'hub:conv-approvals:traj-b:4',
    ]);
  });

  it('does not resurrect an approval from a finished interaction step', () => {
    const done = {
      ...fixtures.runCommandWaiting,
      status: 'CORTEX_STEP_STATUS_DONE',
    };
    const out = mapSteps([done], { conversationId: 'conv-approvals' });
    assert.equal(out.approvals.length, 0);
  });

  it('degrades an unknown step type to a tool row', () => {
    const out = mapSteps([fixtures.unknownType]);
    const row = out.messages[0] as ToolCallElement;
    assert.equal(row.type, 'tool');
    assert.equal(row.action, 'CORTEX_STEP_TYPE_HOLOGRAM');
    assert.equal(row.status, 'completed');
    assert.ok(row.details.includes('Future tool'));
    assert.ok(row.details.length <= 2048);
  });

  it('returns an empty result for no steps', () => {
    const out = mapSteps([]);
    assert.deepEqual(out.messages, []);
    assert.deepEqual(out.headers, []);
    assert.deepEqual(out.approvals, []);
    assert.equal(out.questionnaire, null);
    assert.equal(out.waiting, false);
    assert.equal(out.lastStepType, undefined);
  });

  it('populates filename, diffBlock, additions/deletions, and summaryText on edits and tools', () => {
    const out = mapSteps([fixtures.codeAction, fixtures.searchWeb, fixtures.invokeSubagent]);
    const [edit, search, subagent] = out.messages as ToolCallElement[];

    assert.equal(edit.filename, '/home/dev/project/src/app.ts');
    assert.equal(edit.additions, 1);
    assert.equal(edit.deletions, 1);
    assert.equal(edit.summaryText, 'Update app.ts');
    assert.equal(edit.diffBlock?.blockKind, 'diff');
    assert.equal(edit.diffBlock?.diffLines?.length, 2);
    assert.equal(edit.diffBlock?.diffLines?.[0].kind, 'rem');
    assert.equal(edit.diffBlock?.diffLines?.[1].kind, 'add');

    assert.equal(search.summaryText, 'how to map cascade steps');
    assert.equal(subagent.summaryText, 'researcher: Find the Hub API shape');
  });

  it('disambiguates duplicate toolCallIds, filters non-text user items, skips checkpoints, and accepts snake_case interactions', () => {
    const dup1 = { ...fixtures.viewFile, idx: 1 };
    const dup2 = { ...fixtures.viewFile, idx: 2 };
    const nonTextUser: HubStep = {
      type: 'CORTEX_STEP_TYPE_USER_INPUT',
      status: 'CORTEX_STEP_STATUS_DONE',
      idx: 3,
      userInput: { items: [{ image: { mimeType: 'image/png' } }, { text: 'look at this' }] },
    };
    const imageOnlyUser: HubStep = {
      type: 'CORTEX_STEP_TYPE_USER_INPUT',
      status: 'CORTEX_STEP_STATUS_DONE',
      idx: 4,
      userInput: { items: [{ image: { mimeType: 'image/png' } }] },
    };
    const emptyUser: HubStep = {
      type: 'CORTEX_STEP_TYPE_USER_INPUT',
      status: 'CORTEX_STEP_STATUS_DONE',
      idx: 5,
      userInput: { items: [] },
    };
    const checkpoint: HubStep = {
      type: 'CORTEX_STEP_TYPE_CHECKPOINT',
      status: 'CORTEX_STEP_STATUS_DONE',
      idx: 6,
    };
    const snakeRunWaiting: HubStep = {
      type: 'CORTEX_STEP_TYPE_RUN_COMMAND',
      status: 'CORTEX_STEP_STATUS_WAITING',
      idx: 7,
      runCommand: { commandLine: 'rm -rf /tmp/x', exitCode: 1 },
      requestedInteraction: { run_command: { proposed_command_line: 'rm -rf /tmp/x' } },
    };

    const out = mapSteps([dup1, dup2, nonTextUser, imageOnlyUser, emptyUser, checkpoint, snakeRunWaiting], {
      conversationId: 'conv-1',
    });

    assert.deepEqual(out.messages.map(m => m.id), ['call_view_1', 'call_view_1:2', 'step:3', 'step:4', 'step:7']);
    assert.equal((out.messages[2] as HumanMessage).text, 'look at this');
    assert.equal((out.messages[3] as HumanMessage).text, '[attachment]');
    assert.equal((out.messages[4] as ToolCallElement).action, 'Run command (exit 1)');
    assert.equal(out.approvals.length, 1);
    assert.equal(out.approvals[0].interaction?.kind, 'run_command');
    assert.equal(out.approvals[0].description, 'rm -rf /tmp/x');
  });

  it('routes WAITING/PENDING USER_INPUT steps into queuedInputs instead of timeline messages', () => {
    const doneUser: HubStep = {
      type: 'CORTEX_STEP_TYPE_USER_INPUT',
      status: 'CORTEX_STEP_STATUS_DONE',
      idx: 0,
      userInput: { items: [{ text: 'first turn' }] },
    };
    const waitingUser: HubStep = {
      type: 'CORTEX_STEP_TYPE_USER_INPUT',
      status: 'CORTEX_STEP_STATUS_WAITING',
      idx: 4,
      userInput: { items: [{ text: 'queued one' }] },
    };
    const pendingUser: HubStep = {
      type: 'CORTEX_STEP_TYPE_USER_INPUT',
      status: 'CORTEX_STEP_STATUS_PENDING',
      idx: 5,
      userInput: { items: [{ text: 'queued two' }] },
    };
    const runningUser: HubStep = {
      type: 'CORTEX_STEP_TYPE_USER_INPUT',
      status: 'CORTEX_STEP_STATUS_RUNNING',
      idx: 6,
      userInput: { items: [{ text: 'active turn' }] },
    };

    const out = mapSteps([doneUser, waitingUser, pendingUser, runningUser], { conversationId: 'conv-q' });

    assert.deepEqual(out.messages.map(m => m.id), ['step:0', 'step:6']);
    assert.deepEqual(out.headers.map(h => h.messageId), ['step:0', 'step:6']);
    assert.deepEqual(out.queuedInputs, [
      { id: 'step:4', text: 'queued one' },
      { id: 'step:5', text: 'queued two' },
    ]);
    assert.equal(out.waiting, false);
  });

  it('propagates isFreeform / is_freeform on ask_question options', () => {
    const askStep: HubStep = {
      type: 'CORTEX_STEP_TYPE_ASK_QUESTION',
      status: 'CORTEX_STEP_STATUS_WAITING',
      idx: 2,
      metadata: { sourceTrajectoryStepInfo: { trajectoryId: 't1', stepIndex: 2 } },
      requestedInteraction: {
        askQuestion: {
          questions: [{
            question: 'Pick or write',
            options: [
              { id: '1', text: 'A' },
              { id: 'other', text: 'Other', isFreeform: true },
              { id: 'other2', text: 'Custom', is_freeform: true },
            ],
          }],
        },
      },
    };
    const out = mapSteps([askStep], { conversationId: 'conv-f' });
    assert.deepEqual(
      out.questionnaire?.questions[0].options.map(o => ({ id: o.optionId, isFreeform: o.isFreeform })),
      [
        { id: '1', isFreeform: false },
        { id: 'other', isFreeform: true },
        { id: 'other2', isFreeform: true },
      ],
    );
  });

  it('omits tool and run_command timeline entries when includeProcess is false while keeping human, assistant, errors, queuedInputs, approvals and questionnaire', () => {
    const queuedUser: HubStep = {
      type: 'CORTEX_STEP_TYPE_USER_INPUT',
      status: 'CORTEX_STEP_STATUS_WAITING',
      idx: 10,
      userInput: { items: [{ text: 'queued follow-up' }] },
    };
    const out = mapSteps([
      fixtures.userInput,
      fixtures.viewFile,
      fixtures.codeAction,
      fixtures.runCommand,
      fixtures.generic,
      fixtures.plannerResponse,
      fixtures.errorMessage,
      fixtures.runCommandWaiting,
      fixtures.askQuestion,
      queuedUser,
    ], { conversationId: 'conv-clean', includeProcess: false });

    assert.deepEqual(out.messages.map(m => m.type), ['human', 'assistant', 'notification']);
    assert.deepEqual(out.headers.map(h => h.role), ['human', 'assistant', 'assistant']);
    assert.equal(out.approvals.length, 1);
    assert.equal(out.approvals[0].interaction?.kind, 'run_command');
    assert.ok(out.questionnaire);
    assert.deepEqual(out.queuedInputs, [{ id: 'step:10', text: 'queued follow-up' }]);
    assert.equal(out.waiting, true);
  });

  it('extracts Hub 2.37 absolutePathUri and nested edit absoluteUri and skips UI bookkeeping tools', () => {
    const viewUri: HubStep = {
      type: 'CORTEX_STEP_TYPE_VIEW_FILE',
      status: 'CORTEX_STEP_STATUS_DONE',
      idx: 1,
      metadata: { toolCall: { id: 'call_v', name: 'read_file' } },
      viewFile: { absolutePathUri: 'file:///Users/dev/repo/SKILL.md', content: 'body' },
    };
    const editUri: HubStep = {
      type: 'CORTEX_STEP_TYPE_CODE_ACTION',
      status: 'CORTEX_STEP_STATUS_DONE',
      idx: 2,
      metadata: { toolCall: { id: 'call_e', name: 'edit_file' } },
      codeAction: { actionResult: { edit: { absoluteUri: 'file:///Users/dev/repo/app.ts' } } },
    };
    const focusStep: HubStep = {
      type: 'CORTEX_STEP_TYPE_GENERIC',
      status: 'CORTEX_STEP_STATUS_DONE',
      idx: 3,
      metadata: { toolCall: { id: 'call_f', name: 'update_focus' } },
      generic: { args: { focus: 'Investigating' } },
    };
    const stepsStep: HubStep = {
      type: 'CORTEX_STEP_TYPE_GENERIC',
      status: 'CORTEX_STEP_STATUS_DONE',
      idx: 4,
      metadata: { toolCall: { id: 'call_s', name: 'update_steps' } },
      generic: { args: { steps: [] } },
    };

    const out = mapSteps([viewUri, editUri, focusStep, stepsStep], { includeProcess: true });
    assert.equal(out.messages.length, 2);
    const [viewRow, editRow] = out.messages as ToolCallElement[];
    assert.equal(viewRow.filename, '/Users/dev/repo/SKILL.md');
    assert.equal(viewRow.action, 'Read /Users/dev/repo/SKILL.md');
    assert.equal(editRow.filename, '/Users/dev/repo/app.ts');
  });

  it('extracts Hub invokeSubagent.subagents role/type/prompt and marks row loading while spawned subagent is running', () => {
    const invokeStep: HubStep = {
      type: 'CORTEX_STEP_TYPE_INVOKE_SUBAGENT',
      status: 'CORTEX_STEP_STATUS_DONE',
      idx: 63,
      metadata: {
        createdAt: '2026-12-07T12:55:12.000Z',
        toolCall: { id: 'call_sub_real', name: 'invoke_subagent' },
      },
      invokeSubagent: {
        subagents: [
          {
            typeName: 'research',
            role: 'Subagent Status Researcher',
            initialPrompt: 'Investigate how Lifeline models subagents.',
          },
        ],
        results: [
          { conversationId: 'sub-live-1' },
        ],
      },
    };
    const multiInvoke: HubStep = {
      type: 'CORTEX_STEP_TYPE_INVOKE_SUBAGENT',
      status: 'CORTEX_STEP_STATUS_DONE',
      idx: 64,
      metadata: { toolCall: { id: 'call_sub_multi', name: 'invoke_subagent' } },
      invokeSubagent: {
        subagents: [
          { typeName: 'research', role: 'Research', initialPrompt: 'first task' },
          { typeName: 'self', role: 'Builder', initialPrompt: 'second task' },
        ],
        results: [
          { conversationId: 'sub-a' },
          { conversationId: 'sub-b' },
        ],
      },
    };
    const failedInvoke: HubStep = {
      ...invokeStep,
      idx: 65,
      status: 'CORTEX_STEP_STATUS_ERROR',
      metadata: { toolCall: { id: 'call_sub_err', name: 'invoke_subagent' } },
    };

    const whileRunning = mapSteps([invokeStep, multiInvoke, failedInvoke], {
      conversationId: 'root-1',
      runningSubagentIds: new Set(['sub-live-1', 'sub-b']),
    });
    const [singleRow, multiRow, errRow] = whileRunning.messages as ToolCallElement[];
    assert.equal(singleRow.status, 'loading');
    assert.equal(whileRunning.headers[0].complete, false);
    assert.equal(singleRow.summaryText, 'Subagent Status Researcher (research)');
    assert.equal(singleRow.details, 'Investigate how Lifeline models subagents.');

    assert.equal(multiRow.status, 'loading');
    assert.equal(whileRunning.headers[1].complete, false);
    assert.equal(multiRow.summaryText, 'Research, Builder (self)');
    assert.ok(multiRow.details.includes('first task'));
    assert.ok(multiRow.details.includes('second task'));

    // Terminal error status is never overridden by runningSubagentIds.
    assert.equal(errRow.status, 'error');
    assert.equal(whileRunning.headers[2].complete, true);

    const afterDone = mapSteps([invokeStep, multiInvoke], {
      conversationId: 'root-1',
      runningSubagentIds: new Set(),
    });
    const [doneSingle, doneMulti] = afterDone.messages as ToolCallElement[];
    assert.equal(doneSingle.status, 'completed');
    assert.equal(afterDone.headers[0].complete, true);
    assert.equal(doneMulti.status, 'completed');
    assert.equal(afterDone.headers[1].complete, true);
  });
});
