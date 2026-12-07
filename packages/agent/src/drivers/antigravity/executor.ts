import type { HubInteraction, ModelOptionsData, QuestionAnswer } from '@lifeline/protocol';
import type { PasteFile } from '../../attach-files.js';
import type { CommandExecutorApi } from '../../command-router.js';
import type { ContentLiveRuntime } from '../../content-runtime.js';
import type { CommandResult, SendMessageOptions, StopOptions } from '../../types.js';
import type { HubClient, HubInteractionPayload, HubQuestionResponse } from './client.js';
import type { HubContext } from './context.js';
import { isHubPermissionModeId, PERMISSION_INHERIT } from '@lifeline/protocol';
import { HubAuthError, HubCertError, HubNotFoundError } from './client.js';
import { HubControls } from './controls.js';
import {
  HUB_PERMISSION_PRESET_UNSPECIFIED,
  normalizePreset,
  permissionIdOfPreset,
  presetOfPermissionId,
} from './permissions.js';

/** Hub has no CDP surface: the executor only needs the API client and its refresh hooks. */
export type HubExecutorContext = Pick<
  HubContext,
  'client' | 'invalidate' | 'refreshSteps' | 'refreshHeads' | 'markMissing' | 'reportCertError' | 'controls'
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
  private readonly fallbackControls = new HubControls();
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
      const plannedSelection = created ? this.controls().newSelection() : this.controls().selectionFor(active);
      if (plannedSelection !== undefined) {
        let catalog = this.controls().catalogSnapshot();
        if (catalog === null && typeof client.getCascadeModelConfigData === 'function') {
          try {
            catalog = await this.controls().catalog(client);
          }
          catch (err) {
            if (err instanceof HubCertError || err instanceof HubAuthError)
              return this.fail(commandId, err, null, client);
            // Transient catalog fetch failure: fall through and let the Hub accept or reject the id.
          }
        }
        if (catalog !== null && catalog.byId.size > 0 && !catalog.byId.has(plannedSelection.id))
          return { commandId, ok: false, error: `Unknown model: ${plannedSelection.id}` };
      }
      const target = created ? await this.createAndActivate(client) : active;
      cid = target;
      const selection = this.controls().selectionFor(target);
      const cascadeConfig = selection !== undefined
        ? { plannerConfig: { planModel: selection.id } }
        : undefined;
      await client.sendMessage(target, text, cascadeConfig ? { cascadeConfig } : undefined);
      await this.refresh(target);
      // A created conversation is only addressable once heads lists it.
      if (created)
        await this.context.refreshHeads({ force: true });
      return { commandId, ok: true };
    }
    catch (err) {
      return this.fail(commandId, err, cid, client);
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
      return this.fail(commandId, err, active, client);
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

  async newChat(commandId: string, opts?: { section?: string; windowId?: string }): Promise<CommandResult> {
    const client = this.context.client();
    if (client === null)
      return notConnected(commandId);

    const projectId = projectIdFromWindowId(opts?.windowId);
    let sessionId: string | null = null;
    try {
      const id = await this.createAndActivate(client, projectId);
      sessionId = id;
      await this.refresh(id);
      // A new conversation is only addressable once heads lists it.
      await this.context.refreshHeads({ force: true });
      return { commandId, ok: true, data: { sessionId: id } };
    }
    catch (err) {
      return this.fail(commandId, err, sessionId, client);
    }
  }

  async setMode(commandId = ''): Promise<CommandResult> {
    return notSupported(commandId);
  }

  async setPermissionMode(commandId = '', permissionId = ''): Promise<CommandResult> {
    const client = this.context.client();
    if (client === null)
      return notConnected(commandId);

    const cid = this.getActive();
    if (cid === null || cid.length === 0)
      return { commandId, ok: false, error: 'No active conversation' };

    if (!isHubPermissionModeId(permissionId) && permissionId !== PERMISSION_INHERIT)
      return { commandId, ok: false, error: `Unknown permission: ${permissionId}` };

    try {
      if (permissionId === PERMISSION_INHERIT) {
        // Try clearing the override with UNSPECIFIED first (in case Hub supports clearing on merge).
        await client.updateConversationAnnotations([cid], { permissionPreset: HUB_PERMISSION_PRESET_UNSPECIFIED }, true);
        const heads = await this.context.refreshHeads({ force: true });
        if (heads === null)
          return { commandId, ok: false, error: 'Permission did not take effect' };
        const actual = normalizePreset(heads.summaries[cid]?.annotations?.permissionPreset);
        if (actual === undefined)
          return { commandId, ok: true };

        // Under proto3 `mergeAnnotations: true`, UNSPECIFIED (enum 0) is treated as unset and
        // leaves the prior non-zero override intact. Fall back to writing the concrete global
        // preset explicitly so the conversation still switches back to the global tier.
        const global = await this.controls().globalPermission(client, { force: true });
        const globalId = permissionIdOfPreset(global);
        if (globalId === undefined)
          return { commandId, ok: false, error: 'Permission did not take effect' };
        const fallbackPreset = presetOfPermissionId(globalId);
        if (actual === fallbackPreset)
          return { commandId, ok: true };

        await client.updateConversationAnnotations([cid], { permissionPreset: fallbackPreset }, true);
        const afterFallback = await this.context.refreshHeads({ force: true });
        const finalActual = normalizePreset(afterFallback?.summaries[cid]?.annotations?.permissionPreset);
        if (afterFallback === null || finalActual !== fallbackPreset)
          return { commandId, ok: false, error: 'Permission did not take effect' };
        return { commandId, ok: true };
      }

      // Always write the explicit non-zero preset. Rewriting a tier equal to globalPreset into
      // UNSPECIFIED breaks under proto3 `mergeAnnotations: true` because enum 0 does not overwrite
      // an existing non-zero permissionPreset.
      const preset = presetOfPermissionId(permissionId);
      await client.updateConversationAnnotations([cid], { permissionPreset: preset }, true);
      const heads = await this.context.refreshHeads({ force: true });
      const actual = normalizePreset(heads?.summaries[cid]?.annotations?.permissionPreset);
      if (heads === null || actual !== preset)
        return { commandId, ok: false, error: 'Permission did not take effect' };
      return { commandId, ok: true };
    }
    catch (err) {
      return this.fail(commandId, err, cid, client);
    }
  }

  async setModel(commandId = '', modelId = ''): Promise<CommandResult> {
    const client = this.context.client();
    if (client === null)
      return notConnected(commandId);

    const trimmed = modelId.trim();
    if (trimmed.length === 0)
      return { commandId, ok: false, error: 'Missing modelId' };

    try {
      const catalog = await this.controls().catalog(client);
      const option = catalog.byId.get(trimmed);
      if (option === undefined)
        return { commandId, ok: false, error: `Unknown model: ${trimmed}` };

      const active = this.getActive();
      this.controls().setSelection(active, { id: option.id, label: option.label });
      return { commandId, ok: true, data: { modelId: option.id, label: option.label } };
    }
    catch (err) {
      return this.fail(commandId, err, null, client);
    }
  }

  async getModelOptions(commandId = ''): Promise<CommandResult> {
    const client = this.context.client();
    if (client === null)
      return notConnected(commandId);

    try {
      const catalog = await this.controls().catalog(client, { force: true });
      const data: ModelOptionsData = {
        options: catalog.options,
        groups: catalog.groups,
      };
      return { commandId, ok: true, data };
    }
    catch (err) {
      return this.fail(commandId, err, null, client);
    }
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

  private controls(): HubControls {
    return this.context.controls ?? this.fallbackControls;
  }

  private async createAndActivate(client: HubClient, projectId?: string): Promise<string> {
    const id = projectId !== undefined
      ? await client.createConversation({ projectId })
      : await client.createConversation();
    const pending = this.controls().takeNewSelection();
    if (pending !== undefined)
      this.controls().setSelection(id, pending);
    this.setActive(id);
    this.runtime?.setActiveSession(id);
    return id;
  }

  /** Non-evicting forced tail refresh so commands never join a pre-command read or wipe cached history. */
  private async refresh(cid: string): Promise<void> {
    await this.context.refreshSteps(cid, { tail: true, force: true });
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
      return this.fail(commandId, err, interaction.conversationId, client);
    }
  }

  private fail(commandId: string, err: unknown, cid: string | null, client?: HubClient): CommandResult {
    if (err instanceof HubCertError) {
      if (client !== undefined)
        this.context.reportCertError?.(client, err);
      return notConnected(commandId);
    }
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

const HUB_PROJECT_WINDOW_PREFIX = 'hub:project:';

function projectIdFromWindowId(windowId: string | undefined): string | undefined {
  if (typeof windowId !== 'string' || !windowId.startsWith(HUB_PROJECT_WINDOW_PREFIX))
    return undefined;
  const projectId = windowId.slice(HUB_PROJECT_WINDOW_PREFIX.length).trim();
  return projectId.length > 0 && projectId !== 'outside-of-project' ? projectId : undefined;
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
 * Hub waiting forever. Each question may be answered by option selection,
 * non-empty write-in text (optionally combined with picks in multi-select),
 * or explicit per-question skip.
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
    const base: Pick<HubQuestionResponse, 'question' | 'isMultiSelect'> = {
      question: answer.question,
      ...(answer.isMultiSelect !== undefined ? { isMultiSelect: answer.isMultiSelect } : {}),
    };
    if (answer.skipped === true) {
      responses.push({
        ...base,
        selectedOptionIds: [],
        skipped: true,
      });
      continue;
    }
    const writeIn = typeof answer.writeInResponse === 'string' ? answer.writeInResponse.trim() : '';
    const selected = Array.isArray(answer.selectedOptionIds)
      ? answer.selectedOptionIds.filter(id => typeof id === 'string' && id.length > 0)
      : [];
    if (writeIn.length > 0) {
      responses.push({
        ...base,
        selectedOptionIds: answer.isMultiSelect === true ? selected : [],
        writeInResponse: writeIn,
      });
      continue;
    }
    if (selected.length === 0)
      return { error: ANSWER_ALL_QUESTIONS };
    responses.push({
      ...base,
      selectedOptionIds: selected,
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
