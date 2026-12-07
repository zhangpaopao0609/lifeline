import type {
  Approval,
  CommandPayload,
  HubInteraction,
  IdeKind,
  QuestionAnswer,
  Questionnaire,
  QuestionnaireQuestion,
} from '../net/protocol';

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

export interface HubQuestionnaireInputState {
  picked: Record<string, boolean>;
  writeIns?: Record<number, string>;
  skippedQs?: Record<number, boolean>;
}

function normalizeInputState(
  input: Record<string, boolean> | HubQuestionnaireInputState,
): {
  picked: Record<string, boolean>;
  writeIns: Record<number, string>;
  skippedQs: Record<number, boolean>;
} {
  if ('picked' in input && typeof input.picked === 'object' && input.picked !== null) {
    const structured = input as HubQuestionnaireInputState;
    return {
      picked: structured.picked,
      writeIns: structured.writeIns ?? {},
      skippedQs: structured.skippedQs ?? {},
    };
  }
  return { picked: input as Record<string, boolean>, writeIns: {}, skippedQs: {} };
}

export function isHubQuestionAnswered(
  question: QuestionnaireQuestion,
  index: number,
  state: HubQuestionnaireInputState,
): boolean {
  if (state.skippedQs?.[index] === true)
    return true;
  if ((state.writeIns?.[index]?.trim().length ?? 0) > 0)
    return true;
  return question.options.some(option => !option.isFreeform && (state.picked[option.selectorPath] ?? option.selected === true));
}

/**
 * Hub asks every question on one step, so the web collects option clicks, write-in text,
 * and per-question skips locally and submits one `answers` entry per question.
 * Option clicks never send their own commands; only this full submission does.
 */
export function questionSubmitCommand(
  ide: IdeKind,
  questionnaire: Questionnaire,
  input: Record<string, boolean> | HubQuestionnaireInputState,
): QuestionSubmitCommand {
  const interaction = questionnaire.interaction;
  if (!interaction)
    throw new Error('questionSubmitCommand requires a hub interaction');

  const { picked, writeIns, skippedQs } = normalizeInputState(input);
  return {
    ide,
    interaction,
    answers: questionnaire.questions.map((question, index): QuestionAnswer => {
      const isMultiSelect = question.multiSelect === true;
      if (skippedQs[index] === true) {
        return {
          question: question.text,
          selectedOptionIds: [],
          isMultiSelect,
          skipped: true,
        };
      }
      const selectedOptionIds = question.options
        .filter(option => !option.isFreeform && (picked[option.selectorPath] ?? option.selected === true))
        .map(option => option.optionId ?? option.letter);
      const writeIn = writeIns[index]?.trim() ?? '';
      if (writeIn.length > 0) {
        return {
          question: question.text,
          selectedOptionIds: isMultiSelect ? selectedOptionIds : [],
          isMultiSelect,
          writeInResponse: writeIn,
        };
      }
      return {
        question: question.text,
        selectedOptionIds,
        isMultiSelect,
      };
    }),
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
