import type { Approval, HubInteraction, Questionnaire } from '../packages/web/src/net/protocol.ts';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { emptyCursorState } from '../packages/protocol/src/index.js';
import { commandPayloadSchema } from '../packages/protocol/src/schema.js';
import {
  approvalCommand,
  isHubQuestionAnswered,
  questionSkipCommand,
  questionSubmitCommand,
} from '../packages/web/src/lib/hub-interaction.ts';
import { sendTargetOf } from '../packages/web/src/store/ides.ts';

const hubInteraction: HubInteraction = {
  transport: 'hub',
  conversationId: 'conv-1',
  trajectoryId: 'traj-1',
  stepIndex: 3,
  kind: 'ask_question',
};

function hubApproval(): Approval {
  return {
    id: 'approval-1',
    description: 'Run the command?',
    actions: [
      { label: '允许', type: 'approve', selectorPath: 'hub:allow' },
      { label: '拒绝', type: 'reject', selectorPath: 'hub:deny' },
    ],
    interaction: { ...hubInteraction, kind: 'run_command' },
  };
}

function cdpApproval(): Approval {
  return {
    id: 'approval-2',
    description: 'Run the command?',
    actions: [
      { label: 'Accept', type: 'approve', selectorPath: '.action-accept' },
      { label: 'Reject', type: 'reject', selectorPath: '.action-reject' },
    ],
  };
}

function hubQuestionnaire(): Questionnaire {
  return {
    composerId: 'conv-1',
    questions: [
      {
        number: '1',
        text: 'A or B?',
        isActive: true,
        options: [
          { letter: '1', label: 'A', isFreeform: false, selectorPath: 'hub:0:a', optionId: 'a' },
          { letter: '2', label: 'B', isFreeform: false, selectorPath: 'hub:0:b', optionId: 'b' },
        ],
      },
      {
        number: '2',
        text: 'zh or en?',
        isActive: true,
        multiSelect: true,
        options: [
          { letter: '1', label: 'zh', isFreeform: false, selectorPath: 'hub:1:zh', optionId: 'zh' },
          { letter: '2', label: 'en', isFreeform: false, selectorPath: 'hub:1:en', optionId: 'en' },
          { letter: '3', label: 'fr', isFreeform: false, selectorPath: 'hub:1:fr', optionId: 'fr' },
        ],
      },
    ],
    activeIndex: 0,
    totalLabel: '',
    skipSelectorPath: 'hub:skip',
    continueSelectorPath: 'hub:submit',
    continueDisabled: false,
    interaction: hubInteraction,
  };
}

describe('approvalCommand', () => {
  it('sends the hub interaction instead of a selector path', () => {
    const approval = hubApproval();
    assert.deepEqual(
      approvalCommand(approval, 'antigravity', 'hub:allow'),
      { ide: 'antigravity', approvalId: 'approval-1', interaction: approval.interaction },
    );
  });

  it('keeps the caller-supplied selector path for CDP-backed IDEs', () => {
    assert.deepEqual(
      approvalCommand(cdpApproval(), 'codebuddy', '.action-accept'),
      { ide: 'codebuddy', approvalId: 'approval-2', selectorPath: '.action-accept' },
    );
  });
});

describe('questionSubmitCommand', () => {
  it('builds every question answer in one payload (multi question + multi select)', () => {
    const picked = {
      'hub:0:a': true,
      'hub:0:b': false,
      'hub:1:zh': true,
      'hub:1:en': true,
      'hub:1:fr': false,
    };
    assert.deepEqual(questionSubmitCommand('antigravity', hubQuestionnaire(), picked), {
      ide: 'antigravity',
      interaction: hubInteraction,
      answers: [
        { question: 'A or B?', selectedOptionIds: ['a'], isMultiSelect: false },
        { question: 'zh or en?', selectedOptionIds: ['zh', 'en'], isMultiSelect: true },
      ],
    });
  });

  it('falls back to the option truth when nothing was picked locally', () => {
    const questionnaire = hubQuestionnaire();
    questionnaire.questions[0].options[1].selected = true;
    questionnaire.questions[1].options[0].selected = true;
    assert.deepEqual(questionSubmitCommand('antigravity', questionnaire, {}).answers, [
      { question: 'A or B?', selectedOptionIds: ['b'], isMultiSelect: false },
      { question: 'zh or en?', selectedOptionIds: ['zh'], isMultiSelect: true },
    ]);
  });

  it('lets a local deselect override the option truth', () => {
    const questionnaire = hubQuestionnaire();
    questionnaire.questions[0].options[1].selected = true;
    assert.deepEqual(
      questionSubmitCommand('antigravity', questionnaire, { 'hub:0:b': false }).answers[0],
      { question: 'A or B?', selectedOptionIds: [], isMultiSelect: false },
    );
  });

  it('falls back to the option letter when the Hub option has no id', () => {
    const questionnaire = hubQuestionnaire();
    questionnaire.questions[0].options[0] = {
      letter: '7',
      label: 'A',
      isFreeform: false,
      selectorPath: 'hub:0:a',
    };
    assert.deepEqual(
      questionSubmitCommand('antigravity', questionnaire, { 'hub:0:a': true }).answers[0].selectedOptionIds,
      ['7'],
    );
  });

  it('rejects a questionnaire without a hub interaction', () => {
    const questionnaire = hubQuestionnaire();
    delete questionnaire.interaction;
    assert.throws(() => questionSubmitCommand('antigravity', questionnaire, {}), /hub interaction/);
  });

  it('supports write-in answers, per-question skip, and ignores isFreeform option ids', () => {
    const questionnaire = hubQuestionnaire();
    questionnaire.questions[0].options.push({
      letter: '3',
      label: 'Other',
      isFreeform: true,
      selectorPath: 'hub:0:other',
      optionId: 'other',
    });
    const cmd = questionSubmitCommand('antigravity', questionnaire, {
      picked: { 'hub:0:other': true, 'hub:0:a': true, 'hub:1:zh': true },
      writeIns: { 0: '  custom text  ', 1: '  extra  ' },
      skippedQs: {},
    });
    assert.deepEqual(cmd.answers, [
      { question: 'A or B?', selectedOptionIds: [], isMultiSelect: false, writeInResponse: 'custom text' },
      { question: 'zh or en?', selectedOptionIds: ['zh'], isMultiSelect: true, writeInResponse: 'extra' },
    ]);

    const skippedCmd = questionSubmitCommand('antigravity', questionnaire, {
      picked: { 'hub:0:a': true },
      writeIns: { 0: 'ignored' },
      skippedQs: { 0: true, 1: true },
    });
    assert.deepEqual(skippedCmd.answers, [
      { question: 'A or B?', selectedOptionIds: [], isMultiSelect: false, skipped: true },
      { question: 'zh or en?', selectedOptionIds: [], isMultiSelect: true, skipped: true },
    ]);

    // isHubQuestionAnswered checks skipped / trimmed write-in / non-freeform option.
    assert.equal(isHubQuestionAnswered(questionnaire.questions[0], 0, {
      picked: { 'hub:0:other': true },
      writeIns: { 0: '   ' },
      skippedQs: {},
    }), false);
    assert.equal(isHubQuestionAnswered(questionnaire.questions[0], 0, {
      picked: {},
      writeIns: { 0: 'my answer' },
      skippedQs: {},
    }), true);
    assert.equal(isHubQuestionAnswered(questionnaire.questions[0], 0, {
      picked: {},
      writeIns: {},
      skippedQs: { 0: true },
    }), true);
  });
});

describe('questionSkipCommand', () => {
  it('skips with the interaction and the hub skip token', () => {
    assert.deepEqual(questionSkipCommand('antigravity', hubQuestionnaire()), {
      ide: 'antigravity',
      interaction: hubInteraction,
      selectorPath: 'hub:skip',
    });
  });

  it('rejects a questionnaire without a hub interaction', () => {
    const questionnaire = hubQuestionnaire();
    delete questionnaire.interaction;
    assert.throws(() => questionSkipCommand('antigravity', questionnaire), /hub interaction/);
  });
});

describe('wire boundary', () => {
  it('accepts the full Hub submission payload', () => {
    const parsed = commandPayloadSchema.safeParse({
      commandId: 'c1',
      ...questionSubmitCommand('antigravity', hubQuestionnaire(), {
        'hub:0:a': true,
        'hub:1:zh': true,
      }),
    });
    assert.equal(parsed.success, true, parsed.success ? undefined : parsed.error.message);
  });

  it('allows sendTargetOf on a connected empty Antigravity Hub and blocks when disconnected', () => {
    const connectedEmpty = { ...emptyCursorState(), connected: true, activeWindowId: 'hub', chatTabs: [] };
    assert.deepEqual(sendTargetOf(connectedEmpty), { windowId: 'hub', tabTitle: 'Antigravity Hub' });

    const disconnectedEmpty = { ...emptyCursorState(), connected: false, activeWindowId: 'hub', chatTabs: [] };
    assert.equal(sendTargetOf(disconnectedEmpty), null);
  });
});
