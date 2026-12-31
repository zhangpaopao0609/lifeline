import type { HubInteraction, ModelOptionsData, QuestionAnswer } from '@lifeline/protocol';
import type { PasteFile } from '../../attach-files.js';
import type { CommandExecutorApi } from '../../command-router.js';
import type { ContentLiveRuntime } from '../../content-runtime.js';
import type { CommandResult, SendMessageOptions, StopOptions } from '../../types.js';
import type {
  GrokBuildPendingInteraction,
  GrokBuildRequestedModel,
  GrokBuildRespondInteractionResponse,
  GrokBuildSendResponse,
  GrokBuildSessionSummary,
} from './client.js';
import type { GrokBuildClientLike, GrokBuildContext, GrokBuildSessionSnapshot } from './context.js';
import type { GrokModeId } from './map.js';
import type { GrokBuildCatalogEntry, GrokBuildModelCatalog } from './model-catalog.js';
import { createHash, randomUUID } from 'node:crypto';
import { hubActionOf } from '../local-api/interaction.js';
import { HUB_WINDOW_ID, HUB_WORKSPACE_PREFIX } from '../local-api/windows.js';
import { DEFAULT_GROK_BUILD_SESSION_PERMISSIONS, GrokBuildAuthError, GrokBuildNotFoundError } from './client.js';
import { isChildSession, parseSessionTimestampMs } from './context.js';
import { resolveGrokBuildClientInstanceId } from './discovery.js';
import { agentModeEnumOf, mapGrokInteractions, modeInfoFromAgentMode } from './map.js';
import { toRequestedModel } from './model-catalog.js';

const ANSWER_ALL_QUESTIONS = 'answer all questions before submitting';
const CANNOT_ANSWER = 'this approval cannot be answered from the console';
const NOT_CONNECTED = 'Not connected to Grok Build';
const NOT_SUPPORTED = 'not supported for Grok Build';
const NO_WORKSPACE = 'Grok Build requires a workspace to create a session — open a project in Grok Build first';
const DELIVERY_QUEUE = 'AGENT_HOST_SEND_DELIVERY_QUEUE';
const MAX_RECENT_PENDING_INTERACTIONS = 32;
const MAX_DERIVED_SESSION_TITLE_CHARS = 48;
const MAX_TITLED_SESSION_CACHE = 256;
const MAX_CREATED_SESSION_OWNERS = 256;
const AUTO_REVIEW_DECORATION = { smartModeClassifierAutoModeEnabled: true } as const;

/** Subset of `GrokBuildContext` consumed by `GrokBuildExecutor`. */
export type GrokBuildExecutorContext = Pick<
  GrokBuildContext,
  | 'client'
  | 'sessionsSnapshot'
  | 'sessionSnapshot'
  | 'activeSessionId'
  | 'setActiveSession'
  | 'addOptimisticSession'
  | 'noteQueuedTurn'
  | 'getPendingInteraction'
  | 'pendingInteractions'
  | 'modelSelections'
  | 'catalogSnapshot'
  | 'defaultRequestedModel'
  | 'refreshModelCatalog'
  | 'modeOverride'
  | 'setModeOverride'
  | 'lastError'
>;

export interface GrokBuildExecutorOptions {
  context: GrokBuildExecutorContext;
  runtime?: Pick<ContentLiveRuntime, 'setActiveSession' | 'getActiveSession'>;
  getActive?: () => string | null;
  setActive?: (id: string | null) => void;
  /** Reverse lookup `hub:ws:<hash>` -> normalized `workspacePaths` (falls back to scanning `sessionsSnapshot()`). */
  resolveWorkspacePaths?: (windowId: string) => string[] | undefined;
  /**
   * Resolve the active desktop `clientInstanceId` for Lifeline-created sessions
   * so `CreateSession` binds ownership and `PushAgentHostSessionPermissions`
   * clears daemon's initial `denyAllPermissions()`. Defaults to reading
   * `<daemon.rootPath>/sessions/<id>/session.sqlite` (with `windows/` fallback).
   */
  resolveClientInstanceId?: (workspacePaths: readonly string[], rootPath?: string) => string | undefined;
  /** Notifies the slot that a fresh draft session was created before optimistic insertion. */
  onSessionCreated?: (sessionId: string) => void;
  /** Forces an immediate state projection + `StateManager.flush()` after synchronous command mutations. */
  onImmediateFlush?: () => void;
  /** Injectable UUID generator for deterministic tests (defaults to `crypto.randomUUID`). */
  randomId?: () => string;
  /** Injectable clock for optimistic session timestamps (defaults to `Date.now`). */
  now?: () => number;
}

interface ApprovalOptions {
  approvalId?: string;
  interaction?: HubInteraction;
}

interface ClickActionOptions {
  interaction?: HubInteraction;
  answers?: QuestionAnswer[];
}

interface GrokAskQuestionAnswer {
  questionId: string;
  selectedOptionIds: string[];
  freeformText: string;
}

type BuildPayloadResult = { payload: Record<string, unknown> } | { error: string };

/**
 * Normalize a local workspace path for stable hashing and bucket matching:
 * trims whitespace and strips trailing slashes while preserving drive / POSIX roots.
 */
export function normalizeWorkspacePath(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string')
    return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0)
    return undefined;
  if (/^[A-Z]:[\\/]+$/i.test(trimmed))
    return `${trimmed.slice(0, 2)}${trimmed[2]}`;
  const stripped = trimmed.replace(/[\\/]+$/, '');
  return stripped.length > 0 ? stripped : trimmed;
}

/** Normalize all non-empty entries of a session's `workspacePaths` list. */
export function normalizeWorkspacePaths(paths: readonly string[] | undefined): string[] {
  if (!Array.isArray(paths))
    return [];
  const out: string[] = [];
  for (const p of paths) {
    const norm = normalizeWorkspacePath(p);
    if (norm !== undefined)
      out.push(norm);
  }
  return out;
}

/** Deterministic virtual window ID (`hub:ws:<sha256(normPath).slice(0, 12)>`) for a workspace path. */
export function workspaceWindowId(workspacePath: string): string {
  const norm = normalizeWorkspacePath(workspacePath) ?? workspacePath;
  const hash = createHash('sha256').update(norm).digest('hex').slice(0, 12);
  return `${HUB_WORKSPACE_PREFIX}${hash}`;
}

/**
 * Derive a Grok Build session title from the opening prompt, matching Molten
 * Desktop's `lE()` rule: first non-empty trimmed line, truncated to 48 UTF-16
 * units (surrogate-pair safe) with `...` when longer.
 */
export function deriveGrokSessionTitle(text: string): string {
  const firstLine = text
    .split(/\r\n|\r|\n/)
    .map(line => line.trim())
    .find(line => line.length > 0);
  if (!firstLine)
    return '';
  if (firstLine.length <= MAX_DERIVED_SESSION_TITLE_CHARS)
    return firstLine;
  let cut = MAX_DERIVED_SESSION_TITLE_CHARS;
  const lastCode = firstLine.charCodeAt(cut - 1);
  if (lastCode >= 0xD800 && lastCode <= 0xDBFF)
    cut--;
  return `${firstLine.slice(0, cut).trimEnd()}...`;
}

/**
 * Commands against the Grok Build `agent.v1.AgentHostService` daemon.
 *
 * Non-ownership RPCs omit `clientInstanceId` so the daemon uses its active
 * desktop login session. For Lifeline-created sessions only, `createSession`
 * binds the active desktop `clientInstanceId` (never a synthetic ID) and pushes
 * default read-write allowlist permissions so new sessions do not remain stuck
 * in daemon's `denyAllPermissions()` state. User turns travel via `SendAction`
 * with `smartModeClassifierAutoModeEnabled: true` so native Auto-review runs
 * identically to Grok Build Desktop. `switchTab` is non-blocking with zero
 * write RPCs (no `SetSessionUnread`), `newChat` inserts an optimistic draft
 * session and flushes immediately, and `ALREADY_RESOLVED` interaction responses
 * succeed idempotently.
 */
export class GrokBuildExecutor implements CommandExecutorApi {
  private readonly context: GrokBuildExecutorContext;
  private readonly runtime: Pick<ContentLiveRuntime, 'setActiveSession' | 'getActiveSession'> | undefined;
  private readonly getActiveFn: () => string | null;
  private readonly setActiveFn: ((id: string | null) => void) | undefined;
  private readonly resolveWorkspacePathsFn: ((windowId: string) => string[] | undefined) | undefined;
  private readonly resolveClientInstanceIdFn: (workspacePaths: readonly string[], rootPath?: string) => string | undefined;
  private readonly onSessionCreated: ((sessionId: string) => void) | undefined;
  private readonly onImmediateFlush: (() => void) | undefined;
  private readonly randomId: () => string;
  private readonly now: () => number;

  private pendingNewMode: GrokModeId | undefined;
  private interactionResolver: (id: string) => HubInteraction | undefined = () => undefined;
  private readonly recentPendingInteractions = new Map<string, GrokBuildPendingInteraction>();
  private readonly titledSessionIds = new Set<string>();
  private readonly createdSessionOwners = new Map<string, { clientInstanceId: string; permissionsAccepted: boolean }>();

  constructor(opts: GrokBuildExecutorOptions) {
    this.context = opts.context;
    this.runtime = opts.runtime;
    this.getActiveFn = opts.getActive ?? (() => this.context.activeSessionId());
    this.setActiveFn = opts.setActive;
    this.resolveWorkspacePathsFn = opts.resolveWorkspacePaths;
    this.resolveClientInstanceIdFn = opts.resolveClientInstanceId ?? (
      (workspacePaths, rootPath) => (
        rootPath ? resolveGrokBuildClientInstanceId({ rootPath, workspacePaths }) : undefined
      )
    );
    this.onSessionCreated = opts.onSessionCreated;
    this.onImmediateFlush = opts.onImmediateFlush;
    this.randomId = opts.randomId ?? randomUUID;
    this.now = opts.now ?? Date.now;
  }

  setClient(): void {
    // Grok Build uses Connect-RPC over a local socket/pipe; no CDP client exists.
  }

  setInteractionResolver(fn: (id: string) => HubInteraction | undefined): void {
    this.interactionResolver = fn;
  }

  /**
   * Cache recently observed pending interactions (bounded LRU) so concurrent
   * desktop + Lifeline resolution can still build exact `RespondToInteraction`
   * payloads after `WatchSessionInteractions` clears the live list and receive
   * idempotent `ALREADY_RESOLVED`.
   */
  rememberPendingInteractions(sessionId: string, interactions: readonly GrokBuildPendingInteraction[]): void {
    if (!sessionId || interactions.length === 0)
      return;
    for (const item of interactions) {
      const interactionId = stringField(asRecord(item), ['interactionId', 'interaction_id']);
      if (!interactionId)
        continue;
      const key = `${sessionId}\0${interactionId}`;
      this.recentPendingInteractions.delete(key);
      this.recentPendingInteractions.set(key, item);
      while (this.recentPendingInteractions.size > MAX_RECENT_PENDING_INTERACTIONS) {
        const oldest = this.recentPendingInteractions.keys().next().value;
        if (oldest === undefined)
          break;
        this.recentPendingInteractions.delete(oldest);
      }
    }
  }

  /** Mode selected while 0 sessions exist, carried onto the next newly created session. */
  pendingModeOverride(): GrokModeId | undefined {
    return this.pendingNewMode;
  }

  async sendMessage(
    commandId: string,
    text: string,
    options?: SendMessageOptions,
  ): Promise<CommandResult> {
    const client = this.context.client();
    if (client === null)
      return notConnected(commandId);

    let targetId: string | null = null;
    try {
      const explicit = options?.composerId && options.composerId.length > 0 ? options.composerId : null;
      const active = explicit ?? this.getActiveFn();
      const needsCreate = active === null || active.length === 0;

      const plannedSelection = needsCreate
        ? this.context.modelSelections.newSelection()
        : this.context.modelSelections.selectionFor(active);

      let catalog = this.context.catalogSnapshot();
      if (plannedSelection !== undefined) {
        if (catalog === null)
          catalog = await this.context.refreshModelCatalog();
        if (catalog === null && plannedSelection.id.includes('::'))
          return { commandId, ok: false, error: this.context.lastError() || 'Failed to load Grok Build models' };
        if (catalog !== null && catalog.byId.size > 0 && !findCatalogEntry(catalog, plannedSelection.id))
          return { commandId, ok: false, error: `Unknown model: ${plannedSelection.id}` };
      }

      const target = needsCreate ? await this.createAndActivateSession(client) : active;
      targetId = target;
      await this.tryPushCreatedSessionPermissions(client, target);

      const summary = this.findSummary(target);
      const snapshot = this.context.sessionSnapshot(target);
      const wasBusy = !needsCreate && isSessionBusy(summary, snapshot);
      const rawPersistedMode = snapshot?.mode ?? summary?.mode;
      const modeOverride = this.context.modeOverride(target);
      const modeInfo = modeInfoFromAgentMode(rawPersistedMode, modeOverride);
      const resolvedModeId = (modeInfo.currentId ?? 'agent') as GrokModeId;
      const modeEnum = agentModeEnumOf(resolvedModeId) ?? 'AGENT_MODE_AGENT';

      const selection = this.context.modelSelections.selectionFor(target);
      let modelId: string | undefined;
      let requestedModel: GrokBuildRequestedModel | undefined;

      if (selection !== undefined) {
        const entry = catalog ? findCatalogEntry(catalog, selection.id) : undefined;
        if (entry !== undefined) {
          const converted = toRequestedModel(entry);
          modelId = converted.modelId;
          requestedModel = converted.requestedModel;
        }
        else if (selection.id.includes('::')) {
          return { commandId, ok: false, error: this.context.lastError() || 'Failed to load Grok Build models' };
        }
        else {
          modelId = selection.id;
        }
      }
      else if (summary?.requestedModel && summary.requestedModel.modelId.trim().length > 0) {
        modelId = summary.requestedModel.modelId.trim();
        requestedModel = summary.requestedModel;
      }
      else if (summary?.modelId && summary.modelId.trim().length > 0) {
        modelId = summary.modelId.trim();
      }
      else {
        // Brand-new or unset-model session: send the exact model shown in Lifeline's
        // composer pill (Desktop default -> newest session's model -> catalog default)
        // so grok-agents never silently falls back to bare Composer 2.5 and records
        // `requestedModel` on the session for Desktop <-> Web alignment.
        const fallbackModel = this.context.defaultRequestedModel();
        if (fallbackModel && fallbackModel.modelId.trim().length > 0) {
          modelId = fallbackModel.modelId.trim();
          requestedModel = fallbackModel;
        }
        else {
          if (catalog === null)
            catalog = await this.context.refreshModelCatalog();
          const defaultEntry = catalog?.defaultOptionId ? catalog.byId.get(catalog.defaultOptionId) : undefined;
          if (defaultEntry !== undefined) {
            const converted = toRequestedModel(defaultEntry);
            modelId = converted.modelId;
            requestedModel = converted.requestedModel;
          }
        }
      }

      const messageId = this.randomId();
      // Always use SendAction (even for plain AGENT_MODE_AGENT) because SendMessage
      // has no `requestContextDecoration` field; omitting `smartModeClassifierAutoModeEnabled`
      // disables Grok Build's native Auto-review and forces manual approval on every MCP call.
      const res: GrokBuildSendResponse = await client.sendAction({
        sessionId: target,
        text,
        mode: modeEnum,
        messageId,
        requestContextDecoration: { ...AUTO_REVIEW_DECORATION },
        ...(modelId !== undefined ? { modelId } : {}),
        ...(requestedModel !== undefined ? { requestedModel } : {}),
      });

      // grok-agents returns `AGENT_HOST_SEND_DELIVERY_QUEUE` even on idle SendAction turns;
      // only record into composerQueue when the session was already running/busy.
      if (res.deliveredAs === DELIVERY_QUEUE && wasBusy) {
        const turnId = typeof res.turnId === 'string' && res.turnId.length > 0 ? res.turnId : messageId;
        this.context.noteQueuedTurn(target, turnId, text);
        this.onImmediateFlush?.();
      }

      // grok-agents does not auto-title sessions created via CreateSession; mirror
      // Grok Build Desktop by writing a derived first-line title once on untitled sessions.
      const shouldSetTitle = !this.titledSessionIds.has(target)
        && (needsCreate || (summary !== undefined && (!summary.title || summary.title.trim().length === 0)));
      if (shouldSetTitle) {
        const derivedTitle = deriveGrokSessionTitle(text);
        if (derivedTitle.length > 0) {
          try {
            await client.setSessionTitle(target, derivedTitle);
            this.rememberTitledSession(target);
          }
          catch {
            // Best-effort title sync: never fail a delivered turn if SetSessionTitle errors.
          }
        }
      }

      return {
        commandId,
        ok: true,
        data: {
          sessionId: target,
          ...(res.turnId ? { turnId: res.turnId } : {}),
          ...(res.deliveredAs ? { deliveredAs: res.deliveredAs } : {}),
        },
      };
    }
    catch (err) {
      return this.fail(commandId, err, targetId);
    }
  }

  async attachFiles(commandId: string, _files: PasteFile[]): Promise<CommandResult> {
    return { commandId, ok: false, error: 'Attachments are not supported for Grok Build' };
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
    const client = this.context.client();
    if (client === null)
      return notConnected(commandId);

    const explicit = options?.composerId && options.composerId.length > 0 ? options.composerId : null;
    const target = explicit ?? this.getActiveFn();
    if (target === null || target.length === 0)
      return { commandId, ok: false, error: 'Not generating' };

    const turnId = this.findRunningTurnId(target);
    if (!turnId)
      return { commandId, ok: false, error: 'Not generating' };

    try {
      await client.interruptTurn(target, turnId, 'Cancelled from Lifeline');
      return { commandId, ok: true };
    }
    catch (err) {
      return this.fail(commandId, err, target);
    }
  }

  async switchTab(
    commandId: string,
    _title: string,
    _selectorPath?: string,
    opts?: { composerId?: string; sameTitleIndex?: number; section?: string },
  ): Promise<CommandResult> {
    const composerId = opts?.composerId?.trim();
    if (!composerId)
      return { commandId, ok: false, error: 'missing composerId' };

    // Pure non-blocking local switch: never rejects freshly created sessions not
    // yet echoed by WatchSessions and never sends SetSessionUnread write RPCs.
    this.activateSession(composerId);
    this.onImmediateFlush?.();
    return { commandId, ok: true, data: { landedComposerId: composerId } };
  }

  async activateCurrentTab(commandId = ''): Promise<CommandResult> {
    return { commandId, ok: true };
  }

  async newChat(commandId: string, opts?: { section?: string; windowId?: string }): Promise<CommandResult> {
    const client = this.context.client();
    if (client === null)
      return notConnected(commandId);

    const isExplicitWorkspace = typeof opts?.windowId === 'string'
      && opts.windowId.startsWith(HUB_WORKSPACE_PREFIX);
    const workspacePaths = this.resolveWorkspacePaths(opts?.windowId);
    if (isExplicitWorkspace && workspacePaths === undefined)
      return { commandId, ok: false, error: 'Workspace not found' };

    try {
      const sessionId = await this.createAndActivateSession(client, workspacePaths);
      return { commandId, ok: true, data: { sessionId } };
    }
    catch (err) {
      return this.fail(commandId, err, null);
    }
  }

  async setMode(commandId = '', modeId = ''): Promise<CommandResult> {
    const client = this.context.client();
    if (client === null)
      return notConnected(commandId);

    const canonical = modeId.trim().toLowerCase();
    if (agentModeEnumOf(canonical) === undefined)
      return { commandId, ok: false, error: `Unknown mode: ${modeId}` };

    const mode = canonical as GrokModeId;
    const active = this.getActiveFn();
    if (active !== null && active.length > 0)
      this.context.setModeOverride(active, mode);
    else
      this.pendingNewMode = mode;

    this.onImmediateFlush?.();
    return { commandId, ok: true, data: { modeId: mode } };
  }

  async setPermissionMode(commandId = '', _permissionId = ''): Promise<CommandResult> {
    return { commandId, ok: false, error: 'Permission switching is not supported for Grok Build' };
  }

  async setModel(commandId = '', modelId = ''): Promise<CommandResult> {
    const client = this.context.client();
    if (client === null)
      return notConnected(commandId);

    const trimmed = modelId.trim();
    if (trimmed.length === 0)
      return { commandId, ok: false, error: 'Missing modelId' };

    const catalog = await this.context.refreshModelCatalog();
    if (catalog === null)
      return { commandId, ok: false, error: this.context.lastError() || 'Failed to load Grok Build models' };

    const entry = findCatalogEntry(catalog, trimmed);
    if (entry === undefined)
      return { commandId, ok: false, error: `Unknown model: ${trimmed}` };

    const active = this.getActiveFn();
    this.context.modelSelections.setSelection(active, { id: entry.id, label: entry.label });
    this.onImmediateFlush?.();
    return { commandId, ok: true, data: { modelId: entry.id, label: entry.label } };
  }

  async getModelOptions(commandId = ''): Promise<CommandResult> {
    const client = this.context.client();
    if (client === null)
      return notConnected(commandId);

    const catalog = await this.context.refreshModelCatalog({ force: true });
    if (catalog === null)
      return { commandId, ok: false, error: this.context.lastError() || 'Failed to load Grok Build models' };

    const data: ModelOptionsData = {
      options: catalog.options,
      groups: catalog.groups,
    };
    return { commandId, ok: true, data };
  }

  async getPlanModelOptions(commandId = '', _selectorPath = ''): Promise<CommandResult> {
    return notSupported(commandId);
  }

  async setPlanModel(commandId = '', _selectorPath = '', _planModelId = ''): Promise<CommandResult> {
    return notSupported(commandId);
  }

  async clickAction(
    commandId: string,
    selectorPath: string,
    _label?: string,
    opts?: ClickActionOptions,
  ): Promise<CommandResult> {
    const interaction = opts?.interaction ?? this.resolveInteraction(undefined, undefined, selectorPath);
    const action = hubActionOf(selectorPath) ?? (opts?.answers !== undefined ? 'submit' : null);
    if (interaction === undefined || action === null)
      return cannotAnswer(commandId);

    if (interaction.kind !== 'ask_question') {
      if (action === 'skip' || action === 'submit')
        return cannotAnswer(commandId);
      return this.answerApproval(commandId, interaction, action === 'allow');
    }

    if (action !== 'skip' && action !== 'submit')
      return cannotAnswer(commandId);

    const client = this.context.client();
    if (client === null)
      return notConnected(commandId);

    const pending = this.lookupPendingInteraction(interaction.conversationId, interaction.trajectoryId);
    const built = action === 'skip'
      ? buildAskQuestionSkipPayload(interaction, pending)
      : buildAskQuestionSubmitPayload(interaction, pending, opts?.answers);
    if ('error' in built)
      return { commandId, ok: false, error: built.error };

    return this.sendInteractionResponse(client, commandId, interaction.conversationId, built.payload);
  }

  // --- Internal helpers ---

  private async createAndActivateSession(
    client: GrokBuildClientLike,
    workspacePaths?: string[],
  ): Promise<string> {
    const explicitPaths = normalizeWorkspacePaths(workspacePaths);
    const cleanPaths = explicitPaths.length > 0 ? explicitPaths : this.resolveFallbackWorkspacePaths();
    if (cleanPaths.length === 0)
      throw new Error(NO_WORKSPACE);

    const sessionId = this.randomId();
    const clientInstanceId = this.resolveClientInstanceIdFn(cleanPaths, client.currentDaemon()?.rootPath);
    await client.createSession(
      sessionId,
      cleanPaths,
      clientInstanceId ? { clientInstanceId } : undefined,
    );
    if (clientInstanceId) {
      this.rememberCreatedSessionOwner(sessionId, clientInstanceId);
      await this.tryPushCreatedSessionPermissions(client, sessionId);
    }

    const pendingModel = this.context.modelSelections.takeNewSelection();
    if (pendingModel !== undefined)
      this.context.modelSelections.setSelection(sessionId, pendingModel);

    if (this.pendingNewMode !== undefined) {
      this.context.setModeOverride(sessionId, this.pendingNewMode);
      this.pendingNewMode = undefined;
    }

    this.onSessionCreated?.(sessionId);

    const nowIso = new Date(this.now()).toISOString();
    const optimistic: GrokBuildSessionSummary = {
      sessionId,
      status: 'AGENT_HOST_SESSION_STATUS_IDLE',
      title: '',
      createdAt: nowIso,
      updatedAt: nowIso,
      workspace: { workspacePaths: cleanPaths },
    };
    this.context.addOptimisticSession(optimistic);
    this.activateSession(sessionId);
    this.onImmediateFlush?.();
    return sessionId;
  }

  /**
   * Empirically (Grok Build 3.35.11), `CreateSession` rejects empty `workspacePaths`
   * with HTTP 400 `invalid_argument`. When no explicit workspace bucket is given
   * (⌘K New Chat, empty-slot first send), fall back to the active session's
   * workspace or the most recently updated root session's workspace.
   */
  private resolveFallbackWorkspacePaths(): string[] {
    const active = this.getActiveFn();
    if (active !== null && active.length > 0) {
      const activePaths = normalizeWorkspacePaths(this.findSummary(active)?.workspace?.workspacePaths);
      if (activePaths.length > 0)
        return activePaths;
    }

    const sessions = this.context.sessionsSnapshot();
    const pickLatest = (candidates: GrokBuildSessionSummary[]): string[] => {
      const sorted = candidates
        .map(s => ({ s, paths: normalizeWorkspacePaths(s.workspace?.workspacePaths) }))
        .filter(item => item.paths.length > 0)
        .sort((a, b) => {
          const diff = parseSessionTimestampMs(b.s.updatedAt) - parseSessionTimestampMs(a.s.updatedAt);
          return diff !== 0 ? diff : a.s.sessionId.localeCompare(b.s.sessionId);
        });
      return sorted[0]?.paths ?? [];
    };

    const fromRoots = pickLatest(sessions.filter(s => !isChildSession(s)));
    if (fromRoots.length > 0)
      return fromRoots;
    return pickLatest(sessions);
  }

  private activateSession(sessionId: string | null): void {
    if (this.setActiveFn) {
      this.setActiveFn(sessionId);
      return;
    }
    this.context.setActiveSession(sessionId);
    this.runtime?.setActiveSession(sessionId);
  }

  private resolveWorkspacePaths(windowId: string | undefined): string[] | undefined {
    if (typeof windowId !== 'string' || windowId.length === 0 || windowId === HUB_WINDOW_ID)
      return undefined;
    if (!windowId.startsWith(HUB_WORKSPACE_PREFIX))
      return undefined;

    const fromSlot = this.resolveWorkspacePathsFn?.(windowId);
    if (fromSlot && fromSlot.length > 0) {
      const normalized = normalizeWorkspacePaths(fromSlot);
      if (normalized.length > 0)
        return normalized;
    }

    for (const summary of this.context.sessionsSnapshot()) {
      const normalized = normalizeWorkspacePaths(summary.workspace?.workspacePaths);
      if (normalized.length > 0 && workspaceWindowId(normalized[0]) === windowId)
        return normalized;
    }
    return undefined;
  }

  private rememberTitledSession(sessionId: string): void {
    this.titledSessionIds.delete(sessionId);
    this.titledSessionIds.add(sessionId);
    while (this.titledSessionIds.size > MAX_TITLED_SESSION_CACHE) {
      const oldest = this.titledSessionIds.values().next().value;
      if (oldest === undefined)
        break;
      this.titledSessionIds.delete(oldest);
    }
  }

  private rememberCreatedSessionOwner(sessionId: string, clientInstanceId: string): void {
    this.createdSessionOwners.delete(sessionId);
    this.createdSessionOwners.set(sessionId, { clientInstanceId, permissionsAccepted: false });
    while (this.createdSessionOwners.size > MAX_CREATED_SESSION_OWNERS) {
      const oldest = this.createdSessionOwners.keys().next().value;
      if (oldest === undefined)
        break;
      this.createdSessionOwners.delete(oldest);
    }
  }

  /**
   * Push default workspace read-write + allowlist permissions for sessions
   * created by Lifeline only. Existing IDE-created sessions are never touched
   * so user-configured IDE permissions (e.g. unrestricted/custom allowlist) are preserved.
   */
  private async tryPushCreatedSessionPermissions(
    client: GrokBuildClientLike,
    sessionId: string,
  ): Promise<void> {
    const owner = this.createdSessionOwners.get(sessionId);
    if (!owner || owner.permissionsAccepted)
      return;
    try {
      const res = await client.pushSessionPermissions({
        sessionId,
        clientInstanceId: owner.clientInstanceId,
        permissions: DEFAULT_GROK_BUILD_SESSION_PERMISSIONS,
      });
      if (res.accepted === true)
        owner.permissionsAccepted = true;
    }
    catch {
      // Best-effort: older/stub daemons or transient failures should not block session creation or sending.
    }
  }

  private findSummary(sessionId: string): GrokBuildSessionSummary | undefined {
    return this.context.sessionsSnapshot().find(s => s.sessionId === sessionId);
  }

  private findRunningTurnId(sessionId: string): string | undefined {
    const summary = this.findSummary(sessionId);
    const fromSummary = typeof summary?.runningTurnId === 'string' ? summary.runningTurnId.trim() : '';
    if (fromSummary.length > 0)
      return fromSummary;

    const snapshot = this.context.sessionSnapshot(sessionId);
    if (snapshot) {
      for (let i = snapshot.overlays.length - 1; i >= 0; i--) {
        const overlay = snapshot.overlays[i];
        if (!overlay.settled && overlay.turnId.length > 0 && !overlay.turnId.startsWith('live-'))
          return overlay.turnId;
      }
    }
    return undefined;
  }

  private resolveInteraction(
    explicit: HubInteraction | undefined,
    approvalId: string | undefined,
    selectorPath: string | undefined,
  ): HubInteraction | undefined {
    if (explicit !== undefined)
      return explicit;
    const id = approvalId !== undefined && approvalId.length > 0 ? approvalId : selectorPath;
    if (id === undefined || id.length === 0 || hubActionOf(id) !== null)
      return undefined;

    const resolved = this.interactionResolver(id);
    if (resolved !== undefined)
      return resolved;

    const active = this.getActiveFn();
    if (active) {
      const livePending = this.context.pendingInteractions(active);
      this.rememberPendingInteractions(active, livePending);
      const mapped = mapGrokInteractions(active, livePending);
      const matched = mapped.approvals.find(a => a.id === id)?.interaction;
      if (matched !== undefined)
        return matched;
    }
    return undefined;
  }

  private lookupPendingInteraction(
    sessionId: string,
    interactionId: string,
  ): GrokBuildPendingInteraction | undefined {
    const live = this.context.getPendingInteraction(sessionId, interactionId);
    if (live !== undefined) {
      this.rememberPendingInteractions(sessionId, [live]);
      return live;
    }
    return this.recentPendingInteractions.get(`${sessionId}\0${interactionId}`);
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

    const pending = this.lookupPendingInteraction(interaction.conversationId, interaction.trajectoryId);
    const built = buildApprovalResponsePayload(interaction, pending, allow);
    if ('error' in built)
      return { commandId, ok: false, error: built.error };

    return this.sendInteractionResponse(client, commandId, interaction.conversationId, built.payload);
  }

  private async sendInteractionResponse(
    client: GrokBuildClientLike,
    commandId: string,
    sessionId: string,
    payload: Record<string, unknown>,
  ): Promise<CommandResult> {
    try {
      const res = await client.respondToInteraction(payload);
      return this.interpretInteractionResponse(commandId, res);
    }
    catch (err) {
      if (err instanceof GrokBuildNotFoundError)
        return { commandId, ok: false, error: 'approval not found' };
      return this.fail(commandId, err, sessionId);
    }
  }

  private interpretInteractionResponse(
    commandId: string,
    res: GrokBuildRespondInteractionResponse,
  ): CommandResult {
    const status = typeof res.status === 'string' ? res.status.trim().toUpperCase() : '';
    if (
      status === 'AGENT_HOST_INTERACTION_RESPONSE_STATUS_ALREADY_RESOLVED'
      || status === 'ALREADY_RESOLVED'
    ) {
      // Idempotent success when desktop and Lifeline resolve concurrently.
      this.onImmediateFlush?.();
      return { commandId, ok: true };
    }
    if (
      status === 'AGENT_HOST_INTERACTION_RESPONSE_STATUS_NOT_FOUND'
      || status === 'NOT_FOUND'
    ) {
      return { commandId, ok: false, error: 'approval not found' };
    }
    if (
      status === 'AGENT_HOST_INTERACTION_RESPONSE_STATUS_UNSPECIFIED'
      || res.accepted === false
    ) {
      return { commandId, ok: false, error: 'interaction not accepted' };
    }
    this.onImmediateFlush?.();
    return { commandId, ok: true };
  }

  private fail(commandId: string, err: unknown, sessionId: string | null): CommandResult {
    if (err instanceof GrokBuildAuthError)
      return { commandId, ok: false, error: err.message || NOT_CONNECTED };
    if (err instanceof GrokBuildNotFoundError) {
      if (sessionId !== null && sessionId.length > 0 && this.getActiveFn() === sessionId)
        this.activateSession(null);
      return { commandId, ok: false, error: 'session not found' };
    }
    return { commandId, ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

// --- Pure interaction payload builders ---

function isSessionBusy(
  summary: GrokBuildSessionSummary | undefined,
  snapshot: GrokBuildSessionSnapshot | null,
): boolean {
  const status = typeof summary?.status === 'string' ? summary.status.trim().toUpperCase() : '';
  if (
    status === 'RUNNING'
    || status === 'AGENT_HOST_SESSION_STATUS_RUNNING'
    || status === 'AWAITING_INPUT'
    || status === 'AGENT_HOST_SESSION_STATUS_AWAITING_INPUT'
  ) {
    return true;
  }
  if (typeof summary?.runningTurnId === 'string' && summary.runningTurnId.trim().length > 0)
    return true;
  return snapshot?.overlays.some(o => !o.settled) === true;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return null;
  return value as Record<string, unknown>;
}

function stringField(record: Record<string, unknown> | null | undefined, keys: readonly string[]): string | undefined {
  if (!record)
    return undefined;
  for (const key of keys) {
    const val = record[key];
    if (typeof val === 'string' && val.length > 0)
      return val;
  }
  return undefined;
}

function nonNegIntField(record: Record<string, unknown> | null | undefined, keys: readonly string[]): number | undefined {
  if (!record)
    return undefined;
  for (const key of keys) {
    const val = record[key];
    if (typeof val === 'number' && Number.isInteger(val) && val >= 0 && Number.isSafeInteger(val))
      return val;
    if (typeof val === 'string' && /^\d+$/.test(val)) {
      const parsed = Number(val);
      if (Number.isInteger(parsed) && parsed >= 0 && Number.isSafeInteger(parsed))
        return parsed;
    }
  }
  return undefined;
}

function findCatalogEntry(catalog: GrokBuildModelCatalog, rawId: string): GrokBuildCatalogEntry | undefined {
  const direct = catalog.byId.get(rawId);
  if (direct !== undefined)
    return direct;
  const defId = catalog.defaultByModelId.get(rawId);
  return defId !== undefined ? catalog.byId.get(defId) : undefined;
}

function buildApprovalResponsePayload(
  interaction: HubInteraction,
  pending: GrokBuildPendingInteraction | undefined,
  allow: boolean,
): BuildPayloadResult {
  const sessionId = interaction.conversationId;
  const interactionId = interaction.trajectoryId;
  const rec = asRecord(pending);

  if (rec) {
    const execApproval = asRecord(rec.execApproval) ?? asRecord(rec.exec_approval);
    if (execApproval) {
      return {
        payload: {
          sessionId,
          interactionId,
          execApproval: {
            approved: allow,
            answeredByThePerson: true,
          },
        },
      };
    }

    const query = asRecord(rec.interactionQuery) ?? asRecord(rec.interaction_query);
    if (query) {
      const queryId = nonNegIntField(query, ['id', 'queryId', 'query_id']) ?? interaction.stepIndex;
      const decision = allow ? { approved: {} } : { rejected: {} };

      if (asRecord(query.switchModeRequestQuery) ?? asRecord(query.switch_mode_request_query)) {
        return {
          payload: {
            sessionId,
            interactionId,
            interactionResponse: {
              id: queryId,
              switchModeRequestResponse: decision,
            },
          },
        };
      }
      if (asRecord(query.webSearchRequestQuery) ?? asRecord(query.web_search_request_query)) {
        return {
          payload: {
            sessionId,
            interactionId,
            interactionResponse: {
              id: queryId,
              webSearchRequestResponse: decision,
            },
          },
        };
      }
      if (asRecord(query.webFetchRequestQuery) ?? asRecord(query.web_fetch_request_query)) {
        return {
          payload: {
            sessionId,
            interactionId,
            interactionResponse: {
              id: queryId,
              webFetchRequestResponse: decision,
            },
          },
        };
      }
      return { error: CANNOT_ANSWER };
    }
  }

  // Fallback for exec_approval when the desktop cleared the stream milliseconds
  // before Lifeline's click arrived: let the daemon reply ALREADY_RESOLVED.
  if (interaction.kind === 'run_command' || interaction.kind === 'permission') {
    return {
      payload: {
        sessionId,
        interactionId,
        execApproval: {
          approved: allow,
          answeredByThePerson: true,
        },
      },
    };
  }

  return { error: 'approval not found' };
}

function buildAskQuestionSkipPayload(
  interaction: HubInteraction,
  pending: GrokBuildPendingInteraction | undefined,
): BuildPayloadResult {
  const rec = asRecord(pending);
  const query = asRecord(rec?.interactionQuery) ?? asRecord(rec?.interaction_query);
  const queryId = nonNegIntField(query, ['id', 'queryId', 'query_id']) ?? interaction.stepIndex;

  return {
    payload: {
      sessionId: interaction.conversationId,
      interactionId: interaction.trajectoryId,
      interactionResponse: {
        id: queryId,
        askQuestionInteractionResponse: {
          result: {
            rejected: {},
          },
        },
      },
    },
  };
}

function buildAskQuestionSubmitPayload(
  interaction: HubInteraction,
  pending: GrokBuildPendingInteraction | undefined,
  answers: QuestionAnswer[] | undefined,
): BuildPayloadResult {
  if (answers === undefined)
    return { error: ANSWER_ALL_QUESTIONS };

  const rec = asRecord(pending);
  if (!rec)
    return { error: 'approval not found' };

  const query = asRecord(rec.interactionQuery) ?? asRecord(rec.interaction_query);
  const ask = asRecord(query?.askQuestionInteractionQuery) ?? asRecord(query?.ask_question_interaction_query);
  if (!query || !ask)
    return { error: CANNOT_ANSWER };

  const queryId = nonNegIntField(query, ['id', 'queryId', 'query_id']) ?? interaction.stepIndex;
  const payload = asRecord(ask.args) ?? ask;
  const rawQuestions = Array.isArray(payload.questions) ? payload.questions : [];
  if (rawQuestions.length === 0 || answers.length !== rawQuestions.length)
    return { error: ANSWER_ALL_QUESTIONS };

  const mappedAnswers: GrokAskQuestionAnswer[] = [];
  for (let i = 0; i < rawQuestions.length; i++) {
    const q = asRecord(rawQuestions[i]) ?? {};
    const questionId = stringField(q, ['id', 'questionId', 'question_id']) ?? String(i + 1);
    const answer = answers[i];

    if (answer.skipped === true) {
      mappedAnswers.push({
        questionId,
        selectedOptionIds: [],
        freeformText: '',
      });
      continue;
    }

    const freeformText = typeof answer.writeInResponse === 'string' ? answer.writeInResponse.trim() : '';
    const selectedOptionIds = Array.isArray(answer.selectedOptionIds)
      ? answer.selectedOptionIds.filter(id => typeof id === 'string' && id.length > 0)
      : [];

    if (freeformText.length > 0) {
      const isMulti = answer.isMultiSelect === true
        || q.allowMultiple === true
        || q.allow_multiple === true
        || q.isMultiSelect === true
        || q.is_multi_select === true;
      mappedAnswers.push({
        questionId,
        selectedOptionIds: isMulti ? selectedOptionIds : [],
        freeformText,
      });
      continue;
    }

    if (selectedOptionIds.length === 0)
      return { error: ANSWER_ALL_QUESTIONS };

    mappedAnswers.push({
      questionId,
      selectedOptionIds,
      freeformText: '',
    });
  }

  return {
    payload: {
      sessionId: interaction.conversationId,
      interactionId: interaction.trajectoryId,
      interactionResponse: {
        id: queryId,
        askQuestionInteractionResponse: {
          result: {
            success: {
              answers: mappedAnswers,
            },
          },
        },
      },
    },
  };
}

function notConnected(commandId: string): CommandResult {
  return { commandId, ok: false, error: NOT_CONNECTED };
}

function cannotAnswer(commandId: string): CommandResult {
  return { commandId, ok: false, error: CANNOT_ANSWER };
}

function notSupported(commandId: string): CommandResult {
  return { commandId, ok: false, error: NOT_SUPPORTED };
}
