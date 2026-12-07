import type { HubInteraction, QuestionAnswer } from '@lifeline/protocol';
import type { PasteFile } from '../../attach-files.js';
import type { CommandExecutorApi } from '../../command-router.js';
import type { ContentLiveRuntime } from '../../content-runtime.js';
import type { CommandResult, SendMessageOptions, StopOptions } from '../../types.js';
import type { HubClient, HubInteractionPayload, HubQuestionResponse } from './client.js';
import type { HubContext } from './context.js';
import { HubAuthError, HubNotFoundError } from './client.js';

/** Hub has no CDP surface: the executor only needs the API client and its refresh hooks. */
export type HubExecutorContext = Pick<
  HubContext,
  'client' | 'invalidate' | 'refreshSteps' | 'refreshHeads' | 'markMissing'
>;

export interface HubExecutorOptions {
  context: HubExecutorContext;
  runtime?: Pick<ContentLiveRuntime, 'setActiveSession'>;
  getActive: () => string | null;
  setActive: (id: string | null) => void;
  /** Optional lookup for the expected number of questions on an active ask_question card. */
  getQuestionCount?: (interaction: HubInteraction) => number | undefined;
}

interface ApprovalOptions {
  approvalId?: string;
  interaction?: HubInteraction;
}

interface ClickActionOptions {
  interaction?: HubInteraction;
  answers?: QuestionAnswer[];
}

type HubAction = 'allow' | 'deny' | 'skip' | 'submit';
type AnswersResult = { payload: HubInteractionPayload } | { error: string };

const ANSWER_ALL_QUESTIONS = 'answer all questions before submitting';
const FREE_TEXT_UNSUPPORTED = 'free-text/skip answers are not supported yet';
const CANNOT_ANSWER = 'this approval cannot be answered from the console';
const NOT_SUPPORTED = 'not supported for Antigravity Hub';

/**
 * Commands against the Antigravity Hub API.
 *
 * Unlike the CDP executors this class never clicks DOM: an approval/question is
 * addressed by the `HubInteraction` coordinates the poller mapped from the
 * trajectory steps, and answered with one `HandleCascadeUserInteraction` call.
 * Every command that mutates the Hub invalidates that conversation's cached
 * steps and refreshes them immediately, so the next poll cannot report the
 * pre-command state.
 */
export class HubExecutor implements CommandExecutorApi {
  private readonly context: HubExecutorContext;
  private readonly runtime: Pick<ContentLiveRuntime, 'setActiveSession'> | undefined;
  private readonly getActive: () => string | null;
  private readonly setActive: (id: string | null) => void;
  private readonly getQuestionCount: ((interaction: HubInteraction) => number | undefined) | undefined;
  private interactionResolver: (id: string) => HubInteraction | undefined = () => undefined;

  constructor(opts: HubExecutorOptions) {
    this.context = opts.context;
    this.runtime = opts.runtime;
    this.getActive = opts.getActive;
    this.setActive = opts.setActive;
    this.getQuestionCount = opts.getQuestionCount;
  }

  setClient(): void {
    // The Hub has no CDP client; this only satisfies CommandExecutorApi.
  }

  setInteractionResolver(fn: (id: string) => HubInteraction | undefined): void {
    this.interactionResolver = fn;
  }

  async sendMessage(
    commandId: string,
    text: string,
    options?: SendMessageOptions,
  ): Promise<CommandResult> {
    const client = this.context.client();
    if (client === null)
      return notConnected(commandId);

    let cid: string | null = null;
    try {
      const explicit = options?.composerId && options.composerId.length > 0 ? options.composerId : null;
      const active = explicit ?? this.getActive();
      const created = active === null || active.length === 0;
      const target = created ? await this.createAndActivate(client) : active;
      cid = target;
      await client.sendMessage(target, text);
      await this.refresh(target);
      // A created conversation is only addressable once heads lists it.
      if (created)
        await this.context.refreshHeads({ force: true });
      return { commandId, ok: true };
    }
    catch (err) {
      return this.fail(commandId, err, cid);
    }
  }

  async attachFiles(commandId: string, _files: PasteFile[]): Promise<CommandResult> {
    return notSupported(commandId);
  }

  async clickApproval(
    commandId: string,
    selectorPath: string,
    opts?: ApprovalOptions,
  ): Promise<CommandResult> {
    return this.answerApproval(commandId, this.resolveInteraction(opts?.interaction, opts?.approvalId, selectorPath), true);
  }

  async approveAll(
    commandId: string,
    selectorPath?: string,
    opts?: ApprovalOptions,
  ): Promise<CommandResult> {
    return this.answerApproval(commandId, this.resolveInteraction(opts?.interaction, opts?.approvalId, selectorPath), true);
  }

  async reject(
    commandId: string,
    selectorPath: string,
    opts?: ApprovalOptions,
  ): Promise<CommandResult> {
    return this.answerApproval(commandId, this.resolveInteraction(opts?.interaction, opts?.approvalId, selectorPath), false);
  }

  async stop(commandId: string, options?: StopOptions): Promise<CommandResult> {
    const explicit = options?.composerId && options.composerId.length > 0 ? options.composerId : null;
    const active = explicit ?? this.getActive();
    if (active === null || active.length === 0)
      return { commandId, ok: false, error: 'No active conversation' };

    const client = this.context.client();
    if (client === null)
      return notConnected(commandId);

    try {
      await client.cancel(active);
      await this.refresh(active);
      return { commandId, ok: true };
    }
    catch (err) {
      return this.fail(commandId, err, active);
    }
  }

  async switchTab(
    commandId: string,
    _title: string,
    _selectorPath?: string,
    opts?: { composerId?: string },
  ): Promise<CommandResult> {
    const composerId = opts?.composerId;
    if (composerId === undefined || composerId.length === 0)
      return { commandId, ok: false, error: 'missing composerId' };

    this.setActive(composerId);
    this.runtime?.setActiveSession(composerId);
    return { commandId, ok: true, data: { landedComposerId: composerId } };
  }

  async activateCurrentTab(commandId = ''): Promise<CommandResult> {
    return { commandId, ok: true };
  }

  async newChat(commandId: string): Promise<CommandResult> {
    const client = this.context.client();
    if (client === null)
      return notConnected(commandId);

    let sessionId: string | null = null;
    try {
      const id = await this.createAndActivate(client);
      sessionId = id;
      await this.refresh(id);
      // A new conversation is only addressable once heads lists it.
      await this.context.refreshHeads({ force: true });
      return { commandId, ok: true, data: { sessionId: id } };
    }
    catch (err) {
      return this.fail(commandId, err, sessionId);
    }
  }

  async setMode(commandId = ''): Promise<CommandResult> {
    return notSupported(commandId);
  }

  async setPermissionMode(commandId = ''): Promise<CommandResult> {
    return notSupported(commandId);
  }

  async setModel(commandId = ''): Promise<CommandResult> {
    return notSupported(commandId);
  }

  async getModelOptions(commandId = ''): Promise<CommandResult> {
    return notSupported(commandId);
  }

  async getPlanModelOptions(commandId = ''): Promise<CommandResult> {
    return notSupported(commandId);
  }

  async setPlanModel(commandId = ''): Promise<CommandResult> {
    return notSupported(commandId);
  }

  async clickAction(
    commandId: string,
    selectorPath: string,
    _label?: string,
    opts?: ClickActionOptions,
  ): Promise<CommandResult> {
    const interaction = opts?.interaction ?? this.resolveInteraction(undefined, undefined, selectorPath);
    // A web submission may carry only answers (no selector token): treat it as submit.
    const action = hubActionOf(selectorPath) ?? (opts?.answers !== undefined ? 'submit' : null);
    if (interaction === undefined || action === null)
      return cannotAnswer(commandId);

    let payload: HubInteractionPayload;
    if (interaction.kind === 'ask_question') {
      if (action === 'skip') {
        payload = {
          trajectoryId: interaction.trajectoryId,
          stepIndex: interaction.stepIndex,
          askQuestion: { cancelled: true },
        };
      }
      else if (action === 'submit') {
        // Option clicks are local state in the web; only one full submission is sent.
        if (opts?.answers === undefined)
          return { commandId, ok: false, error: ANSWER_ALL_QUESTIONS };
        const expectedCount = this.getQuestionCount?.(interaction);
        const answers = answerPayload(interaction, opts.answers, expectedCount);
        if ('error' in answers)
          return { commandId, ok: false, error: answers.error };
        payload = answers.payload;
      }
      else {
        return cannotAnswer(commandId);
      }
    }
    else {
      if (action === 'skip' || action === 'submit')
        return cannotAnswer(commandId);
      const approval = approvalPayload(interaction, action === 'allow');
      if (approval === null)
        return cannotAnswer(commandId);
      payload = approval;
    }

    const client = this.context.client();
    if (client === null)
      return notConnected(commandId);
    return this.sendInteraction(client, commandId, interaction, payload);
  }

  private async createAndActivate(client: HubClient): Promise<string> {
    const id = await client.createConversation();
    this.setActive(id);
    this.runtime?.setActiveSession(id);
    return id;
  }

  /** A command invalidates the cached steps so the next read cannot join a pre-command request. */
  private async refresh(cid: string): Promise<void> {
    this.context.invalidate(cid);
    await this.context.refreshSteps(cid);
  }

  private resolveInteraction(
    explicit: HubInteraction | undefined,
    approvalId: string | undefined,
    selectorPath: string | undefined,
  ): HubInteraction | undefined {
    if (explicit !== undefined)
      return explicit;
    // An empty approvalId must fall back, and UI action tokens are not approval ids.
    const id = approvalId !== undefined && approvalId.length > 0 ? approvalId : selectorPath;
    if (id === undefined || id.length === 0 || hubActionOf(id) !== null)
      return undefined;
    return this.interactionResolver(id);
  }

  private async answerApproval(
    commandId: string,
    interaction: HubInteraction | undefined,
    allow: boolean,
  ): Promise<CommandResult> {
    if (interaction === undefined)
      return { commandId, ok: false, error: 'approval not found' };

    const client = this.context.client();
    if (client === null)
      return notConnected(commandId);

    const payload = approvalPayload(interaction, allow);
    if (payload === null)
      return cannotAnswer(commandId);
    return this.sendInteraction(client, commandId, interaction, payload);
  }

  private async sendInteraction(
    client: HubClient,
    commandId: string,
    interaction: HubInteraction,
    payload: HubInteractionPayload,
  ): Promise<CommandResult> {
    try {
      await client.handleInteraction(interaction.conversationId, payload);
      await this.refresh(interaction.conversationId);
      return { commandId, ok: true };
    }
    catch (err) {
      return this.fail(commandId, err, interaction.conversationId);
    }
  }

  private fail(commandId: string, err: unknown, cid: string | null): CommandResult {
    if (err instanceof HubAuthError)
      return notConnected(commandId);
    if (err instanceof HubNotFoundError) {
      if (cid !== null && cid.length > 0) {
        this.context.markMissing(cid);
        this.setActive(null);
      }
      return { commandId, ok: false, error: 'session not found' };
    }
    return { commandId, ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function hubActionOf(selectorPath: string): HubAction | null {
  switch (selectorPath) {
    case 'hub:allow':
      return 'allow';
    case 'hub:deny':
      return 'deny';
    case 'hub:skip':
      return 'skip';
    case 'hub:submit':
      return 'submit';
    default:
      return null;
  }
}

function approvalPayload(interaction: HubInteraction, allow: boolean): HubInteractionPayload | null {
  const base = { trajectoryId: interaction.trajectoryId, stepIndex: interaction.stepIndex };
  switch (interaction.kind) {
    case 'permission':
      return { ...base, permission: { allow } };
    case 'run_command':
      return { ...base, runCommand: { confirm: allow } };
    case 'approval':
      return { ...base, approvalInteraction: { confirm: allow } };
    default:
      return null;
  }
}

/**
 * One submission for every question; a partially answered set would leave the
 * Hub waiting forever. Phase 1 is option-only: `skipped` / `writeInResponse`
 * cannot be passed through yet, so accepting them would silently send nothing.
 */
function answerPayload(
  interaction: HubInteraction,
  answers: QuestionAnswer[],
  expectedCount?: number,
): AnswersResult {
  if (answers.length === 0 || (expectedCount !== undefined && answers.length !== expectedCount))
    return { error: ANSWER_ALL_QUESTIONS };

  const responses: HubQuestionResponse[] = [];
  for (const answer of answers) {
    if (answer.skipped === true || (typeof answer.writeInResponse === 'string' && answer.writeInResponse.trim().length > 0))
      return { error: FREE_TEXT_UNSUPPORTED };
    if (!Array.isArray(answer.selectedOptionIds) || answer.selectedOptionIds.length === 0)
      return { error: ANSWER_ALL_QUESTIONS };
    responses.push({
      question: answer.question,
      isMultiSelect: answer.isMultiSelect,
      selectedOptionIds: answer.selectedOptionIds,
    });
  }

  return {
    payload: {
      trajectoryId: interaction.trajectoryId,
      stepIndex: interaction.stepIndex,
      askQuestion: { responses },
    },
  };
}

function notConnected(commandId: string): CommandResult {
  return { commandId, ok: false, error: 'Not connected to Antigravity Hub' };
}

function cannotAnswer(commandId: string): CommandResult {
  return { commandId, ok: false, error: CANNOT_ANSWER };
}

function notSupported(commandId: string): CommandResult {
  return { commandId, ok: false, error: NOT_SUPPORTED };
}
