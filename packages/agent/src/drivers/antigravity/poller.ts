import type { ContentLiveRuntime } from '../../content-runtime.js';
import type { AgentStatus, ChatTab, CursorState, CursorWindow } from '../../types.js';
import type { HubConversation, HubStep, HubTrajectorySummary } from './client.js';
import type { HubContext, HubHeads } from './context.js';
import type { MappedSteps } from './map.js';
import { basename, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { emptyCursorState } from '../../types.js';
import { hubEndpointOf } from './discovery.js';
import { mapSteps } from './map.js';
import {
  formatBackgroundSubagentText,
  hubConversationTitle,
  isHubRunningStatus,
  isHubSubagent,
  runningSubagentsByRoot,
} from './meta.js';
import { lastModelIdFromSteps } from './model-catalog.js';
import { buildPermissionInfo, normalizePreset } from './permissions.js';

const DEFAULT_POLL_INTERVAL_MS = 1_000;
/** How often a historical synthetic tab outside heads re-fetches runState/title. */
const SYNTHETIC_TTL_MS = 2_000;
/** Retry delay before re-attempting a failed or incomplete model/permission prefetch. */
const PREFETCH_RETRY_MS = 30_000;
/** Consecutive heads-refresh failures back off 1s → 2s → 5s → 10s; one success restores the interval. */
const BACKOFF_MS = [1_000, 2_000, 5_000, 10_000] as const;

const HUB_WINDOW_ID = 'hub';
const HUB_WINDOW_TITLE = 'Antigravity Hub';
const HUB_UNGROUPED_TITLE = '未归属项目';
const HUB_PROJECT_PREFIX = 'hub:project:';
const HUB_WORKSPACE_PREFIX = 'hub:ws:';
const OUTSIDE_OF_PROJECT = 'outside-of-project';
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const IDLE_STATES = new Set(['RUN_STATE_IDLE', 'CASCADE_RUN_STATUS_IDLE']);

const SYSTEM_STEP = 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE';
const CHECKPOINT_STEP = 'CORTEX_STEP_TYPE_CHECKPOINT';
const EPHEMERAL_STEP = 'CORTEX_STEP_TYPE_EPHEMERAL_MESSAGE';
const USER_STEP = 'CORTEX_STEP_TYPE_USER_INPUT';
const PLANNER_STEP = 'CORTEX_STEP_TYPE_PLANNER_RESPONSE';
const ERROR_STEP = 'CORTEX_STEP_TYPE_ERROR_MESSAGE';
const ASK_STEP = 'CORTEX_STEP_TYPE_ASK_QUESTION';
const STATUS_RUNNING = 'CORTEX_STEP_STATUS_RUNNING';

const BOOKKEEPING_STEPS = new Set([SYSTEM_STEP, CHECKPOINT_STEP, EPHEMERAL_STEP]);
const NON_TOOL_STEPS = new Set([USER_STEP, PLANNER_STEP, ERROR_STEP, ASK_STEP, ...BOOKKEEPING_STEPS]);

/**
 * Polls the Antigravity Hub snapshots into one synthetic `CursorState`.
 *
 * The poller is the periodic writer of `HubContext` (`refreshHeads` /
 * `refreshSteps`); `HubExecutor` also writes after commands. `AntigravitySource`
 * reads the sync snapshots and never fetches. `state()` deliberately omits a
 * real `windows` list: `StateManager` owns windows, so `HubSlot` updates them
 * from `windows()` first and only then feeds `state()` to `onExtraction`.
 */
export class HubPoller {
  private readonly context: HubContext;
  private readonly runtime: Pick<ContentLiveRuntime, 'getActiveSession'>;
  private readonly nowFn: () => number;
  private readonly intervalMs: number;
  private readonly onHeadsFailure?: (error: string | null, consecutiveFailures: number) => void;
  private readonly onHeadsSuccess?: () => void;

  private lastFailureTime: number | null = null;

  /** Last heads-refresh failure time, or null after a success. Diagnostics only; error text stays in the context. */
  get lastFailureAt(): number | null {
    return this.lastFailureTime;
  }

  private connected = false;
  private localActive: string | null = null;
  private resolvedActive: string | null = null;
  /** Id the last poll proved missing; stale runtime/local selections must not revive it. */
  private droppedActive: string | null = null;
  /** A conversation outside the first page + loaded summaries, periodically refreshed for runState/title. */
  private synthetic: HubConversation | null = null;
  private syntheticFetchedAt = 0;
  private snapshot: CursorState;
  private windowList: CursorWindow[] = [];
  private currentWindowId = HUB_WINDOW_ID;
  private readonly projectWorkspaces = new Map<string, string>();
  private readonly workspaceToProject = new Map<string, string>();
  private failures = 0;
  private inFlight: Promise<void> | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private started = false;
  private paused = false;
  private ticking = false;
  private wakePending = false;
  private prefetchInFlight = false;
  private lastPrefetchAttemptAt: number | null = null;
  private onState: ((state: CursorState) => void) | undefined;
  private lastEmittedJson: string | undefined;
  /** Reference memo for compose(): skip mapSteps/buildTabs when no input changed. */
  private lastComposeInputs: {
    heads: HubHeads | null;
    steps: HubStep[] | null;
    active: string | null;
    synthetic: HubConversation | null;
    dropped: string | null;
    connected: boolean;
    controlsVersion: number;
  } | null = null;

  constructor(opts: {
    context: HubContext;
    runtime: Pick<ContentLiveRuntime, 'getActiveSession'>;
    now?: () => number;
    pollIntervalMs?: number;
    onHeadsFailure?: (error: string | null, consecutiveFailures: number) => void;
    onHeadsSuccess?: () => void;
  }) {
    this.context = opts.context;
    this.runtime = opts.runtime;
    this.nowFn = opts.now ?? Date.now;
    this.intervalMs = Math.max(1, opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
    this.onHeadsFailure = opts.onHeadsFailure;
    this.onHeadsSuccess = opts.onHeadsSuccess;
    this.snapshot = { ...emptyCursorState(), activeWindowId: HUB_WINDOW_ID };
  }

  state(): CursorState {
    const base = this.snapshot;
    return {
      ...base,
      connected: this.connected,
      inputAvailable: this.connected && base.questionnaire === null,
    };
  }

  /** Active window id owning the current session, or the first window / 'hub' fallback. */
  activeWindowId(): string {
    return this.currentWindowId;
  }

  /**
   * Virtual Hub project windows. Kept out of `CursorState`: StateManager copies its
   * own `windows` back over whatever `onExtraction` produced.
   */
  windows(): CursorWindow[] {
    const daemon = this.context.discover();
    const endpoint = daemon === null ? null : hubEndpointOf(daemon);
    const url = endpoint === null ? '' : `${endpoint.scheme}://127.0.0.1:${endpoint.port}/`;
    if (this.windowList.length === 0) {
      return [{
        id: HUB_WINDOW_ID,
        title: HUB_WINDOW_TITLE,
        url,
        kind: 'project',
        chatTabs: [],
      }];
    }
    return this.windowList.map(win => ({
      ...win,
      url,
      chatTabs: (win.chatTabs ?? []).map(tab => ({ ...tab })),
    }));
  }

  setActive(conversationId: string | null): void {
    this.localActive = conversationId;
    if (conversationId === null)
      this.resolvedActive = null;
    else
      this.droppedActive = null;
  }

  /**
   * Immediately project and emit a tab switch using cached heads/steps so the
   * browser's pendingSwitch reconciles in <50ms instead of waiting behind a
   * multi-megabyte steps download.
   */
  emitSwitchNow(conversationId: string): void {
    this.setActive(conversationId);
    if (this.context.headsSnapshot() === null)
      return;
    this.compose(conversationId);
    this.emit();
  }

  /**
   * Runtime (web) selection wins unless it was proven missing; a dropped id is
   * skipped so a stale runtime active cannot keep addressing a dead session.
   */
  active(): string | null {
    const dropped = this.droppedActive;
    const runtimeActive = this.runtime.getActiveSession();
    if (runtimeActive !== null && runtimeActive !== dropped)
      return runtimeActive;
    if (this.localActive !== null && this.localActive !== dropped)
      return this.localActive;
    if (this.resolvedActive !== null && this.resolvedActive !== dropped)
      return this.resolvedActive;
    return defaultActive(this.context.headsSnapshot(), dropped);
  }

  /**
   * Runs a fresh poll after any in-flight round. Command handlers call this for
   * an authoritative post-command state; joining the previous round could report
   * pre-command approvals/status. Interval ticks use `pollShared()` instead.
   */
  async pollOnce(conversationId?: string | null, opts?: { force?: boolean }): Promise<void> {
    if (conversationId !== undefined)
      this.localActive = conversationId;
    while (this.inFlight !== null)
      await this.inFlight;
    await this.startPoll(opts?.force === true);
  }

  /** Interval ticks join an in-flight round instead of queueing a second one. */
  private pollShared(): Promise<void> {
    return this.inFlight ?? this.startPoll(false);
  }

  private startPoll(forceHeads: boolean): Promise<void> {
    const run = this.runPoll(forceHeads);
    this.inFlight = run;
    const clear = (): void => {
      if (this.inFlight === run)
        this.inFlight = null;
    };
    void run.then(clear, clear);
    return run;
  }

  start(onState: (state: CursorState) => void): void {
    this.onState = onState;
    this.lastEmittedJson = undefined;
    this.started = true;
    this.paused = false;
    this.wakePending = false;
    this.failures = 0;
    this.lastFailureTime = null;
    this.lastPrefetchAttemptAt = null;
    this.clearTimer();
    void this.prefetch();
    void this.tick();
  }

  stop(): void {
    this.started = false;
    this.paused = false;
    this.wakePending = false;
    this.onState = undefined;
    this.clearTimer();
  }

  pause(): void {
    this.paused = true;
    this.clearTimer();
  }

  resume(): void {
    this.paused = false;
    if (!this.started || this.timer !== undefined || this.ticking)
      return;
    void this.tick();
  }

  setConnected(connected: boolean): void {
    const wasConnected = this.connected;
    this.connected = connected;
    if (connected !== wasConnected)
      this.lastComposeInputs = null;
    if (connected && !wasConnected) {
      // Hub just came online: drop any 10s offline backoff and poll immediately.
      // If a stale offline tick is still finishing, queue an immediate follow-up.
      this.failures = 0;
      this.lastFailureTime = null;
      this.lastPrefetchAttemptAt = null;
      if (this.started && !this.paused) {
        void this.prefetch();
        if (this.ticking) {
          this.wakePending = true;
        }
        else {
          this.clearTimer();
          void this.tick();
        }
      }
    }
  }

  private async tick(): Promise<void> {
    if (!this.started || this.paused || this.ticking)
      return;
    this.ticking = true;
    try {
      await this.pollShared();
    }
    catch {
      // runPoll already converts every failure into backoff; never let a tick reject.
    }
    finally {
      this.ticking = false;
    }

    if (!this.started || this.paused)
      return;

    if (this.wakePending) {
      this.wakePending = false;
      this.failures = 0;
      this.lastFailureTime = null;
      void this.tick();
      return;
    }

    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.tick();
    }, this.nextDelayMs());
    this.timer.unref();
  }

  private nextDelayMs(): number {
    if (this.failures === 0)
      return this.intervalMs;
    return BACKOFF_MS[Math.min(this.failures - 1, BACKOFF_MS.length - 1)];
  }

  private clearTimer(): void {
    if (this.timer === undefined)
      return;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private async runPoll(forceHeads: boolean): Promise<void> {
    let headsFailed = false;
    try {
      headsFailed = await this.refreshAndCompose(forceHeads);
    }
    catch {
      headsFailed = true;
    }

    if (headsFailed) {
      this.failures++;
      this.lastFailureTime = this.nowFn();
      this.onHeadsFailure?.(this.context.lastError?.() ?? null, this.failures);
    }
    else {
      this.failures = 0;
      this.lastFailureTime = null;
      this.onHeadsSuccess?.();
      this.maybeRetryPrefetch();
    }

    this.emit();
  }

  private maybeRetryPrefetch(): void {
    const controls = this.context.controls;
    if (!controls)
      return;
    const needCatalog = controls.catalogSnapshot() === null;
    const needGlobal = controls.globalSnapshot() === undefined || controls.isGlobalStale();
    if (!needCatalog && !needGlobal)
      return;
    const now = this.nowFn();
    if (this.lastPrefetchAttemptAt !== null && now - this.lastPrefetchAttemptAt < PREFETCH_RETRY_MS)
      return;
    void this.prefetch({ catalog: needCatalog, global: needGlobal });
  }

  private async prefetch(opts: { catalog?: boolean; global?: boolean } = {}): Promise<void> {
    if (this.prefetchInFlight)
      return;
    const controls = this.context.controls;
    if (!controls)
      return;
    const client = this.context.client();
    if (client === null)
      return;
    const canCatalog = opts.catalog !== false && typeof client.getCascadeModelConfigData === 'function';
    const canGlobal = opts.global !== false && typeof client.getPermissionSettings === 'function';
    if (!canCatalog && !canGlobal)
      return;

    this.prefetchInFlight = true;
    this.lastPrefetchAttemptAt = this.nowFn();
    const onFetched = (): void => {
      this.compose(this.active());
      this.emit();
    };
    try {
      await Promise.allSettled([
        canCatalog ? controls.catalog(client).then(onFetched, () => {}) : Promise.resolve(),
        canGlobal ? controls.globalPermission(client).then(onFetched, () => {}) : Promise.resolve(),
      ]);
    }
    finally {
      this.prefetchInFlight = false;
    }
  }

  /**
   * Refreshes heads and the selected conversation, composing the final state in
   * the same tick. Returns true only when the heads refresh failed: a slow or
   * failing steps/synthetic read must not back the next heads poll off.
   */
  private async refreshAndCompose(forceHeads: boolean): Promise<boolean> {
    const headsFailed = (await this.context.refreshHeads(forceHeads ? { force: true } : undefined)) === null;
    const heads = this.context.headsSnapshot();

    let active = this.nextActive(heads);
    if (active === null) {
      this.synthetic = null;
      this.syntheticFetchedAt = 0;
    }
    else {
      active = await this.revalidateActive(active, heads);
      if (active === null) {
        // The selected conversation is gone; compose the fallback in this same
        // tick so active() and state().activeComposerId cannot disagree.
        const fallback = this.nextActive(heads);
        active = fallback === null ? null : await this.revalidateActive(fallback, heads);
      }
    }

    this.compose(active);
    return headsFailed;
  }

  /** Refresh steps and validate existence; drops the id on a definitive 404. */
  private async revalidateActive(active: string, heads: HubHeads | null): Promise<string | null> {
    await this.context.refreshSteps(active, { tail: true });

    if (this.context.knownMissing().has(active))
      return this.dropActive(active);

    if (isInHeads(heads, active)) {
      this.synthetic = null;
      return active;
    }

    // A historical conversation opened from the sidebar is still a valid
    // target; GetConversation supplies the tab row heads cannot.
    const synthetic = await this.loadSynthetic(active);
    if (synthetic === 'missing') {
      this.context.markMissing(active);
      return this.dropActive(active);
    }
    // 'unavailable' keeps the active: an offline Hub is not proof it is gone.
    return active;
  }

  /** Runtime active, then the local selection, then the poll-time default; dropped ids are skipped. */
  private nextActive(heads: HubHeads | null): string | null {
    const dropped = this.droppedActive;
    const runtimeActive = this.runtime.getActiveSession();
    if (runtimeActive !== null && runtimeActive !== dropped)
      return runtimeActive;
    if (this.localActive !== null && this.localActive !== dropped)
      return this.localActive;
    return defaultActive(heads, dropped);
  }

  private dropActive(id: string): null {
    this.droppedActive = id;
    if (this.localActive === id)
      this.localActive = null;
    this.synthetic = null;
    this.resolvedActive = null;
    return null;
  }

  private async loadSynthetic(id: string): Promise<'ok' | 'missing' | 'unavailable'> {
    const now = this.nowFn();
    if (this.synthetic?.id === id && now - this.syntheticFetchedAt < SYNTHETIC_TTL_MS)
      return 'ok';

    const client = this.context.client();
    if (client === null)
      return 'unavailable';

    try {
      const conversation = await client.getConversation(id);
      if (conversation === null) {
        this.synthetic = null;
        this.syntheticFetchedAt = 0;
        return 'missing';
      }
      this.synthetic = conversation.id === id ? conversation : { ...conversation, id };
      this.syntheticFetchedAt = this.nowFn();
      return 'ok';
    }
    catch {
      // Transient failure: keep watching the conversation, keep any prior synthetic metadata.
      return 'unavailable';
    }
  }

  private compose(active: string | null): void {
    const heads = this.context.headsSnapshot();
    const stepsRef = active === null ? null : this.context.stepsSnapshot(active);
    const controlsVersion = this.context.controls?.version() ?? 0;
    const prev = this.lastComposeInputs;
    if (
      prev !== null
      && prev.heads === heads
      && prev.steps === stepsRef
      && prev.active === active
      && prev.synthetic === this.synthetic
      && prev.dropped === this.droppedActive
      && prev.connected === this.connected
      && prev.controlsVersion === controlsVersion
    ) {
      this.resolvedActive = active;
      return;
    }
    this.lastComposeInputs = {
      heads,
      steps: stepsRef,
      active,
      synthetic: this.synthetic,
      dropped: this.droppedActive,
      connected: this.connected,
      controlsVersion,
    };

    const steps = stepsRef ?? [];
    const mapped = mapSteps(steps, { conversationId: active ?? '' });
    const conversation = active === null ? undefined : this.activeConversation(active, heads);
    const runState = conversation?.state?.runState
      ?? (active === null ? undefined : heads?.summaries[active]?.status);

    const controls = this.context.controls;
    const selection = active !== null ? controls?.selectionFor(active) : controls?.newSelection();
    const lastUsed = lastModelIdFromSteps(steps);
    const catalog = controls?.catalogSnapshot() ?? null;
    const modelId = selection?.id ?? lastUsed ?? catalog?.defaultModelId ?? '';
    const option = modelId.length > 0 ? catalog?.byId.get(modelId) : undefined;
    const modelLabel = selection?.label ?? option?.label ?? modelId;
    const model = modelId.length > 0
      ? { current: modelLabel || modelId, currentId: modelId }
      : { current: 'Auto', currentId: '' };

    const summary = active === null ? undefined : heads?.summaries[active];
    const overridePreset = normalizePreset(summary?.annotations?.permissionPreset);
    const globalPreset = controls?.globalSnapshot();
    const permission = buildPermissionInfo(overridePreset, globalPreset);

    this.resolvedActive = active;
    const grouped = buildProjectWindows(
      active,
      heads,
      this.synthetic,
      id => this.isConfirmedEmpty(id),
      this.droppedActive,
      this.projectWorkspaces,
      this.workspaceToProject,
    );
    this.windowList = grouped.windows;
    this.currentWindowId = grouped.activeWindowId;
    this.snapshot = {
      ...emptyCursorState(),
      connected: this.connected,
      agentStatus: deriveAgentStatus(active, runState, steps, mapped),
      pendingApprovals: mapped.approvals,
      questionnaire: mapped.questionnaire,
      composerQueue: mapped.queuedInputs.length > 0
        ? { items: mapped.queuedInputs, queueLabel: `${mapped.queuedInputs.length} Queued` }
        : { items: [] },
      inputAvailable: this.connected && mapped.questionnaire === null,
      chatTabs: grouped.activeTabs,
      activeComposerId: active ?? '',
      model,
      permission,
      windows: [],
      activeWindowId: grouped.activeWindowId,
      contentSource: 'ok',
    };
  }

  private activeConversation(id: string, heads: HubHeads | null): HubConversation | undefined {
    if (this.synthetic?.id === id)
      return this.synthetic;
    return heads?.conversations.find(conversation => conversation.id === id);
  }

  /**
   * A draft is only an active conversation with no visible steps. A loaded
   * snapshot wins (SYSTEM-only and empty-planner conversations are still
   * drafts); without one, `summaries[id].stepCount === 0` is the only evidence
   * (a missing stepCount stays false, so old sessions are not drafts).
   */
  private isConfirmedEmpty(id: string): boolean {
    const steps = this.context.stepsSnapshot(id);
    if (steps !== null)
      return !steps.some(isVisibleStep);
    return this.context.headsSnapshot()?.summaries[id]?.stepCount === 0;
  }

  private emit(): void {
    const onState = this.onState;
    if (onState === undefined)
      return;
    const state = this.state();
    const json = JSON.stringify(state);
    if (json === this.lastEmittedJson)
      return;
    this.lastEmittedJson = json;
    try {
      onState(state);
    }
    catch {
      // A consumer callback must not break the poll loop.
    }
  }
}

/** First RUNNING top-level conversation, else first with a running subagent, else the first top-level row; dropped and subagent ids are skipped. */
function defaultActive(heads: HubHeads | null, dropped: string | null): string | null {
  if (heads === null)
    return null;

  for (const conversation of heads.conversations) {
    if (conversation.id === dropped || isHubSubagent(conversation.id, conversation, heads.summaries[conversation.id]))
      continue;
    if (isRunning(conversation.state?.runState ?? heads.summaries[conversation.id]?.status))
      return conversation.id;
  }

  const page = new Set(heads.conversations.map(conversation => conversation.id));
  for (const [id, summary] of Object.entries(heads.summaries)) {
    if (id !== dropped && !page.has(id) && !isHubSubagent(id, undefined, summary) && isRunning(summary.status))
      return id;
  }

  const subagentsByRoot = runningSubagentsByRoot(heads);
  if (subagentsByRoot.size > 0) {
    for (const conversation of heads.conversations) {
      if (conversation.id === dropped || isHubSubagent(conversation.id, conversation, heads.summaries[conversation.id]))
        continue;
      if (subagentsByRoot.has(conversation.id))
        return conversation.id;
    }
    for (const [id, summary] of Object.entries(heads.summaries)) {
      if (id !== dropped && !page.has(id) && !isHubSubagent(id, undefined, summary) && subagentsByRoot.has(id))
        return id;
    }
  }

  const firstRoot = heads.conversations.find(
    conversation => conversation.id !== dropped && !isHubSubagent(conversation.id, conversation, heads.summaries[conversation.id]),
  );
  if (firstRoot !== undefined)
    return firstRoot.id;

  for (const [id, summary] of Object.entries(heads.summaries)) {
    if (id !== dropped && !page.has(id) && !isHubSubagent(id, undefined, summary))
      return id;
  }
  return null;
}

function isInHeads(heads: HubHeads | null, id: string): boolean {
  if (heads === null)
    return false;
  return heads.conversations.some(conversation => conversation.id === id)
    || Object.hasOwn(heads.summaries, id);
}

interface GroupedWindows {
  windows: CursorWindow[];
  activeWindowId: string;
  activeTabs: ChatTab[];
}

interface WindowBucket {
  id: string;
  projectId?: string;
  workspacePath?: string;
  tabs: ChatTab[];
}

function buildProjectWindows(
  active: string | null,
  heads: HubHeads | null,
  synthetic: HubConversation | null,
  isConfirmedEmpty: (id: string) => boolean,
  dropped: string | null,
  projectWorkspaces: Map<string, string>,
  workspaceToProject: Map<string, string>,
): GroupedWindows {
  const rows = new Map<string, { conversation?: HubConversation; summary?: HubTrajectorySummary }>();
  if (heads !== null) {
    for (const conversation of heads.conversations) {
      rows.set(conversation.id, {
        conversation,
        summary: heads.summaries[conversation.id],
      });
    }
    for (const [id, summary] of Object.entries(heads.summaries)) {
      if (!rows.has(id))
        rows.set(id, { summary });
    }
  }
  if (active !== null && !rows.has(active) && synthetic?.id === active)
    rows.set(active, { conversation: synthetic });

  // Learn projectId <-> workspacePath pairs whenever both appear together
  // (including subagent trajectories, before filtering subagents out of tabs).
  for (const row of rows.values()) {
    const projectId = realProjectId(
      row.conversation?.metadata?.projectId ?? row.summary?.trajectoryMetadata?.projectId,
    );
    const workspacePath = workspacePathOf(row.summary);
    if (projectId !== undefined && workspacePath !== undefined) {
      projectWorkspaces.set(projectId, workspacePath);
      workspaceToProject.set(workspacePath, projectId);
    }
  }

  const subagentsByRoot = runningSubagentsByRoot(heads);
  const buckets = new Map<string, WindowBucket>();
  let activeWindowId: string | null = null;

  for (const [id, row] of rows) {
    if (id === dropped)
      continue;
    if (id !== active && isHubSubagent(id, row.conversation, row.summary))
      continue;
    const directProjectId = realProjectId(
      row.conversation?.metadata?.projectId ?? row.summary?.trajectoryMetadata?.projectId,
    );
    const directWorkspace = workspacePathOf(row.summary);
    const mappedProjectId = directProjectId ?? (directWorkspace ? workspaceToProject.get(directWorkspace) : undefined);

    let windowId: string;
    let workspacePath: string | undefined;
    if (mappedProjectId !== undefined) {
      windowId = `${HUB_PROJECT_PREFIX}${mappedProjectId}`;
      workspacePath = directWorkspace ?? projectWorkspaces.get(mappedProjectId);
    }
    else if (directWorkspace !== undefined) {
      windowId = `${HUB_WORKSPACE_PREFIX}${directWorkspace}`;
      workspacePath = directWorkspace;
    }
    else {
      windowId = HUB_WINDOW_ID;
    }

    let bucket = buckets.get(windowId);
    if (bucket === undefined) {
      bucket = {
        id: windowId,
        ...(mappedProjectId !== undefined ? { projectId: mappedProjectId } : {}),
        ...(workspacePath !== undefined ? { workspacePath } : {}),
        tabs: [],
      };
      buckets.set(windowId, bucket);
    }
    else if (bucket.workspacePath === undefined && workspacePath !== undefined) {
      bucket.workspacePath = workspacePath;
    }

    const runState = row.conversation?.state?.runState ?? row.summary?.status;
    const ownRunning = isRunning(runState);
    const runningSubs = subagentsByRoot.get(id);
    const hasRunningSubagents = runningSubs !== undefined && runningSubs.length > 0;
    const backgroundRunning = !ownRunning && hasRunningSubagents;
    const backgroundLabel = backgroundRunning ? formatBackgroundSubagentText(runningSubs) : undefined;
    const isActive = id === active;
    bucket.tabs.push({
      composerId: id,
      title: hubConversationTitle(row.conversation, row.summary),
      isActive,
      status: ownRunning || hasRunningSubagents ? 'generating' : tabStatus(runState),
      selectorPath: '',
      windowId,
      isDraft: isActive && isConfirmedEmpty(id),
      ...(backgroundRunning ? { backgroundRunning: true } : {}),
      ...(backgroundLabel !== undefined ? { backgroundLabel } : {}),
    });
    if (isActive)
      activeWindowId = windowId;
  }

  // Keep all project/workspace groups first (most recently active first) and
  // place the ungrouped `未归属项目` bucket at the end, matching Hub's sidebar.
  const allBuckets = [...buckets.values()];
  const bucketList = [
    ...allBuckets.filter(b => b.id !== HUB_WINDOW_ID),
    ...allBuckets.filter(b => b.id === HUB_WINDOW_ID),
  ];
  if (bucketList.length === 0) {
    return {
      windows: [],
      activeWindowId: HUB_WINDOW_ID,
      activeTabs: [],
    };
  }

  const hasGroupedProject = bucketList.some(b => b.id !== HUB_WINDOW_ID);
  const titles = resolveBucketTitles(bucketList, hasGroupedProject);
  const windows: CursorWindow[] = bucketList.map(bucket => ({
    id: bucket.id,
    title: titles.get(bucket.id) ?? HUB_WINDOW_TITLE,
    url: '',
    kind: 'project',
    ...(bucket.workspacePath !== undefined ? { workspacePath: bucket.workspacePath } : {}),
    chatTabs: bucket.tabs,
  }));

  const resolvedWindowId = activeWindowId ?? windows[0]?.id ?? HUB_WINDOW_ID;
  const activeTabs = buckets.get(resolvedWindowId)?.tabs ?? [];
  return {
    windows,
    activeWindowId: resolvedWindowId,
    activeTabs,
  };
}

function realProjectId(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string')
    return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed === OUTSIDE_OF_PROJECT)
    return undefined;
  return trimmed;
}

function workspacePathOf(summary: HubTrajectorySummary | undefined): string | undefined {
  const entries = summary?.workspaces;
  if (!Array.isArray(entries))
    return undefined;
  for (const entry of entries) {
    const uri = entry?.workspaceFolderAbsoluteUri;
    if (typeof uri !== 'string' || uri.length === 0)
      continue;
    const parsed = parseLocalWorkspaceUri(uri);
    if (parsed !== undefined)
      return parsed;
  }
  return undefined;
}

function parseLocalWorkspaceUri(uri: string): string | undefined {
  let raw: string | undefined;
  if (uri.startsWith('file://')) {
    try {
      raw = fileURLToPath(uri);
    }
    catch {
      try {
        raw = decodeURIComponent(uri.slice('file://'.length));
      }
      catch {
        raw = uri.slice('file://'.length);
      }
    }
  }
  else if (uri.startsWith('/') || /^[A-Z]:[\\/]/i.test(uri)) {
    raw = uri;
  }
  if (!raw)
    return undefined;
  const trimmed = raw.replace(/[\\/]+$/, '');
  return trimmed.length > 0 ? trimmed : raw;
}

function resolveBucketTitles(buckets: WindowBucket[], hasGroupedProject: boolean): Map<string, string> {
  const baseById = new Map<string, string>();
  const baseCounts = new Map<string, number>();

  for (const bucket of buckets) {
    let base: string;
    if (bucket.id === HUB_WINDOW_ID) {
      base = hasGroupedProject ? HUB_UNGROUPED_TITLE : HUB_WINDOW_TITLE;
    }
    else if (bucket.workspacePath !== undefined) {
      base = basename(bucket.workspacePath) || bucket.workspacePath;
    }
    else {
      base = fallbackProjectTitle(bucket.projectId ?? bucket.id);
    }
    baseById.set(bucket.id, base);
    baseCounts.set(base, (baseCounts.get(base) ?? 0) + 1);
  }

  const withParent = new Map<string, string>();
  const parentCounts = new Map<string, number>();
  for (const bucket of buckets) {
    const base = baseById.get(bucket.id) ?? HUB_WINDOW_TITLE;
    let label = base;
    if ((baseCounts.get(base) ?? 0) > 1 && bucket.workspacePath !== undefined) {
      const parent = basename(dirname(bucket.workspacePath));
      if (parent && parent !== '.' && parent !== '/')
        label = `${parent}/${base}`;
    }
    withParent.set(bucket.id, label);
    parentCounts.set(label, (parentCounts.get(label) ?? 0) + 1);
  }

  const resolved = new Map<string, string>();
  for (const bucket of buckets) {
    const label = withParent.get(bucket.id) ?? HUB_WINDOW_TITLE;
    if ((parentCounts.get(label) ?? 0) > 1 && bucket.projectId) {
      resolved.set(bucket.id, `${label} (${bucket.projectId.slice(0, 8)})`);
    }
    else {
      resolved.set(bucket.id, label);
    }
  }
  return resolved;
}

function fallbackProjectTitle(projectId: string): string {
  if (UUID_PATTERN.test(projectId) || projectId.length > 24)
    return `项目 ${projectId.slice(0, 8)}`;
  return `项目 ${projectId}`;
}

function tabStatus(runState: string | undefined): string {
  if (isRunning(runState))
    return 'generating';
  if (isIdle(runState))
    return 'idle';
  return 'unknown';
}

function isRunning(runState: string | undefined): boolean {
  return isHubRunningStatus(runState);
}

function isIdle(runState: string | undefined): boolean {
  return runState !== undefined && IDLE_STATES.has(runState);
}

/**
 * Waiting cards win; a running cascade is thinking / generating / running a
 * tool; otherwise an error is the last visible step, then idle.
 */
function deriveAgentStatus(
  active: string | null,
  runState: string | undefined,
  steps: HubStep[],
  mapped: MappedSteps,
): AgentStatus {
  if (mapped.approvals.length > 0 || mapped.questionnaire !== null)
    return 'waiting_approval';
  if (active === null)
    return 'idle';

  const lastVisible = lastVisibleStep(steps);
  if (isRunning(runState)) {
    if (lastVisible !== undefined && isToolStep(lastVisible.type) && lastVisible.status === STATUS_RUNNING)
      return 'running_tool';
    // Inspect the actual trailing non-system step so an empty streaming/thinking
    // PLANNER_RESPONSE reports 'thinking' instead of falling back to an earlier
    // turn's completed PLANNER_RESPONSE and falsely reporting 'generating'.
    const lastNonSystem = lastNonSystemStep(steps);
    if (lastNonSystem?.type === PLANNER_STEP)
      return plannerHasText(lastNonSystem) ? 'generating' : 'thinking';
    return 'thinking';
  }

  if (lastVisible?.type === ERROR_STEP)
    return 'error';
  return 'idle';
}

function lastNonSystemStep(steps: HubStep[]): HubStep | undefined {
  for (let index = steps.length - 1; index >= 0; index--) {
    if (!BOOKKEEPING_STEPS.has(steps[index].type))
      return steps[index];
  }
  return undefined;
}

/**
 * Same visibility `mapSteps` uses: bookkeeping steps produce no row and an empty
 * PLANNER_RESPONSE produces no row, so neither can be the visible tail.
 */
function isVisibleStep(step: HubStep): boolean {
  if (BOOKKEEPING_STEPS.has(step.type))
    return false;
  if (step.type === PLANNER_STEP && !plannerHasText(step))
    return false;
  return true;
}

function lastVisibleStep(steps: HubStep[]): HubStep | undefined {
  for (let index = steps.length - 1; index >= 0; index--) {
    if (isVisibleStep(steps[index]))
      return steps[index];
  }
  return undefined;
}

function isToolStep(type: string): boolean {
  return !NON_TOOL_STEPS.has(type);
}

function plannerHasText(step: HubStep): boolean {
  const payload = asRecord(step.plannerResponse);
  if (payload === null)
    return false;
  for (const key of ['modifiedResponse', 'response']) {
    const value = payload[key];
    if (typeof value === 'string' && value.trim().length > 0)
      return true;
  }
  return false;
}

function asRecord(value: unknown): Record<string, any> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return null;
  return value as Record<string, any>;
}
