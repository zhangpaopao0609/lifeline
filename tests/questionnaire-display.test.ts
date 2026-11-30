import type { QuestionnaireQuestion } from '../packages/web/src/net/protocol.ts';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { questionnaireInflightKey, questionnaireProgressText } from '../packages/web/src/lib/questionnaire-display.ts';

function stubQuestion(number = '1'): QuestionnaireQuestion {
  return { number, text: 'Q', options: [], isActive: true };
}

describe('questionnaireProgressText', () => {
  it('formats 5.0 paginated N/M single-question header as 第 N/M 题', () => {
    assert.equal(
      questionnaireProgressText({ questions: [stubQuestion()], totalLabel: '1/3' }, 0),
      '第 1/3 题',
    );
  });

  it('preserves spaced 5.0 N / M format as 第 N / M 题', () => {
    assert.equal(
      questionnaireProgressText({ questions: [stubQuestion('2')], totalLabel: '2 / 3' }, 1),
      '第 2 / 3 题',
    );
  });

  it('keeps Cursor multi-question "1 of 2" as 已答 answered/total', () => {
    assert.equal(
      questionnaireProgressText({ questions: [stubQuestion('1'), stubQuestion('2')], totalLabel: '1 of 2' }, 1),
      '已答 1/2',
    );
  });

  it('keeps Cursor 1-question "1 of 1" as 已答 answered/total', () => {
    assert.equal(
      questionnaireProgressText({ questions: [stubQuestion()], totalLabel: '1 of 1' }, 0),
      '已答 0/1',
    );
  });

  it('keeps 4.x multi-question empty totalLabel as 已答 answered/total', () => {
    assert.equal(
      questionnaireProgressText(
        { questions: [stubQuestion('1'), stubQuestion('2'), stubQuestion('3')], totalLabel: '' },
        2,
      ),
      '已答 2/3',
    );
  });
});

describe('questionnaireInflightKey', () => {
  it('isolates locks across pages that share the same selectorPath', () => {
    const path = '[data-question-options] option:nth-of-type(1)';
    const key1 = questionnaireInflightKey('1|Q1', path);
    const key2 = questionnaireInflightKey('2|Q2', path);
    assert.notEqual(key1, key2);

    const inflight = new Set<string>([key1, key2]);
    inflight.delete(key1);
    assert.equal(inflight.has(key1), false);
    assert.equal(inflight.has(key2), true);
  });
});
