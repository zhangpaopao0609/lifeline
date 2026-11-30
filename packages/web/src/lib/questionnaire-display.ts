import type { Questionnaire } from '../net/protocol';

/**
 * Header counter copy for QuestionnaireCard.
 *
 * 5.0 unified questionnaires render one question per page with numeric `"N/M"`
 * `pageInfo_` (`totalLabel`) → `"第 N/M 题"`. Everything else (Cursor `"1 of 2"`,
 * 4.x multi-question `""`, 1-question quizzes without `totalLabel`) keeps `"已答 x/y"`.
 */
export function questionnaireProgressText(
  q: Pick<Questionnaire, 'questions' | 'totalLabel'>,
  answered: number,
): string {
  if (q.questions.length === 1 && /^\d+\s*\/\s*\d+$/.test(q.totalLabel))
    return `第 ${q.totalLabel} 题`;
  return `已答 ${answered}/${q.questions.length}`;
}

/**
 * Scope an inflight option click lock to the current quiz page so a late
 * `.finally()` from page 1 cannot delete page 2's lock when both pages share
 * the same option `selectorPath`.
 */
export function questionnaireInflightKey(quizKey: string, selectorPath: string): string {
  return `${quizKey}\0${selectorPath}`;
}
