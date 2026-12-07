import type { Approval, CommandPayload, HubInteraction, IdeKind, QuestionAnswer, Questionnaire } from '../net/protocol';

/**
 * Approval payloads are addressed two ways:
 *   - Hub approvals carry interaction coordinates and the agent ignores any selector;
 *   - CDP-backed IDEs answer by the selector path of the clicked action.
 * The socket event is chosen by the caller and never appears in the payload.
 */
export type ApprovalCommandPayload = Omit<CommandPayload, 'commandId'>;

export function approvalCommand(
  approval: Approval,
  ide: IdeKind,
  selectorPath: string,
): ApprovalCommandPayload {
  if (approval.interaction)
    return { ide, approvalId: approval.id, interaction: approval.interaction };
  return { ide, approvalId: approval.id, selectorPath };
}

interface QuestionSubmitCommand {
  ide: IdeKind;
  interaction: HubInteraction;
  answers: QuestionAnswer[];
}

interface QuestionSkipCommand {
  ide: IdeKind;
  interaction: HubInteraction;
  selectorPath: 'hub:skip';
}

/**
 * Hub asks every question on one step, so the web collects option clicks locally and
 * submits one `answers` entry per question (a partial set would leave the Hub waiting).
 * Option clicks never send their own commands; only this full submission does.
 */
export function questionSubmitCommand(
  ide: IdeKind,
  questionnaire: Questionnaire,
  picked: Record<string, boolean>,
): QuestionSubmitCommand {
  const interaction = questionnaire.interaction;
  if (!interaction)
    throw new Error('questionSubmitCommand requires a hub interaction');

  return {
    ide,
    interaction,
    answers: questionnaire.questions.map(question => ({
      question: question.text,
      selectedOptionIds: question.options
        .filter(option => picked[option.selectorPath] ?? option.selected === true)
        .map(option => option.optionId ?? option.letter),
      isMultiSelect: question.multiSelect === true,
    })),
  };
}

/** Skip is a single Hub interaction; the `hub:skip` token tells the agent which action it is. */
export function questionSkipCommand(
  ide: IdeKind,
  questionnaire: Questionnaire,
): QuestionSkipCommand {
  const interaction = questionnaire.interaction;
  if (!interaction)
    throw new Error('questionSkipCommand requires a hub interaction');

  return { ide, interaction, selectorPath: 'hub:skip' };
}
