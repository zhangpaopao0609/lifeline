import type { ContentLiveRuntime } from '../../content-runtime.js';
import type { AgentStatus, ChatTab, CursorState, CursorWindow } from '../../types.js';
import type { HubConversation, HubStep, HubTrajectorySummary } from './client.js';
import type { HubContext, HubHeads } from './context.js';
import type { MappedSteps } from './map.js';
import { emptyCursorState } from '../../types.js';
import { mapSteps } from './map.js';

/** One session title must not push the tab row over the socket budget. */
const TITLE_MAX_CHARS = 120;
const DEFAULT_POLL_INTERVAL_MS = 1_000;
/** How often a historical synthetic tab outside heads re-fetches runState/title. */
const SYNTHETIC_TTL_MS = 2_000;
/** Consecutive heads-refresh failures back off 1s → 2s → 5s → 10s; one success restores the interval. */
const BACKOFF_MS = [1_000, 2_000, 5_000, 10_000] as const;

const HUB_WINDOW_ID = 'hub';
const HUB_WINDOW_TITLE = 'Antigravity Hub';

const RUNNING_STATES = new Set(['RUN_STATE_RUNNING', 'CASCADE_RUN_STATUS_RUNNING']);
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
  private tabs: ChatTab[] = [];
  private failures = 0;
  private inFlight: Promise<void> | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private started = false;
  private paused = false;
  private ticking = false;
  private wakePending = false;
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

  /**
   * The virtual Hub window. Kept out of `CursorState`: StateManager copies its
   * own `windows` back over whatever `onExtraction` produced.
   */
  windows(): CursorWindow[] {
    const daemon = this.context.discover();
    return [{
      id: HUB_WINDOW_ID,
      title: HUB_WINDOW_TITLE,
      url: daemon === null ? '' : `https://127.0.0.1:${daemon.httpsPort}/`,
      kind: 'project',
      chatTabs: this.tabs.map(tab => ({ ...tab })),
    }];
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
    this.clearTimer();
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
      if (this.started && !this.paused) {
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
    }

    this.emit();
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
    const prev = this.lastComposeInputs;
    if (
      prev !== null
      && prev.heads === heads
      && prev.steps === stepsRef
      && prev.active === active
      && prev.synthetic === this.synthetic
      && prev.dropped === this.droppedActive
      && prev.connected === this.connected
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
    };

    const steps = stepsRef ?? [];
    const mapped = mapSteps(steps, { conversationId: active ?? '' });
    const conversation = active === null ? undefined : this.activeConversation(active, heads);
    const runState = conversation?.state?.runState
      ?? (active === null ? undefined : heads?.summaries[active]?.status);

    this.resolvedActive = active;
    this.tabs = buildTabs(active, heads, this.synthetic, id => this.isConfirmedEmpty(id), this.droppedActive);
    this.snapshot = {
      ...emptyCursorState(),
      connected: this.connected,
      agentStatus: deriveAgentStatus(active, runState, steps, mapped),
      pendingApprovals: mapped.approvals,
      questionnaire: mapped.questionnaire,
      inputAvailable: this.connected && mapped.questionnaire === null,
      chatTabs: this.tabs,
      activeComposerId: active ?? '',
      windows: [],
      activeWindowId: HUB_WINDOW_ID,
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

/** First RUNNING conversation, else the first row of the first page; a dropped id is skipped. */
function defaultActive(heads: HubHeads | null, dropped: string | null): string | null {
  if (heads === null)
    return null;

  for (const conversation of heads.conversations) {
    if (conversation.id === dropped)
      continue;
    if (isRunning(conversation.state?.runState ?? heads.summaries[conversation.id]?.status))
      return conversation.id;
  }

  const page = new Set(heads.conversations.map(conversation => conversation.id));
  for (const [id, summary] of Object.entries(heads.summaries)) {
    if (id !== dropped && !page.has(id) && isRunning(summary.status))
      return id;
  }

  return heads.conversations.find(conversation => conversation.id !== dropped)?.id ?? null;
}

function isInHeads(heads: HubHeads | null, id: string): boolean {
  if (heads === null)
    return false;
  return heads.conversations.some(conversation => conversation.id === id)
    || Object.hasOwn(heads.summaries, id);
}

function buildTabs(
  active: string | null,
  heads: HubHeads | null,
  synthetic: HubConversation | null,
  isConfirmedEmpty: (id: string) => boolean,
  dropped: string | null,
): ChatTab[] {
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

  return [...rows]
    .filter(([id]) => id !== dropped)
    .map(([id, row]) => {
      const runState = row.conversation?.state?.runState ?? row.summary?.status;
      return {
        composerId: id,
        title: titleOf(row.conversation, id),
        isActive: id === active,
        status: tabStatus(runState),
        selectorPath: '',
        windowId: HUB_WINDOW_ID,
        isDraft: id === active && isConfirmedEmpty(id),
      };
    });
}

function tabStatus(runState: string | undefined): string {
  if (isRunning(runState))
    return 'generating';
  if (isIdle(runState))
    return 'idle';
  return 'unknown';
}

function titleOf(conversation: HubConversation | undefined, id: string): string {
  const annotated = conversation?.annotations?.title;
  const title = annotated !== undefined && annotated.length > 0
    ? annotated
    : firstLine(conversation?.state?.summary) ?? id;
  return title.length > TITLE_MAX_CHARS ? title.slice(0, safeCut(title, TITLE_MAX_CHARS)) : title;
}

/** Never end a truncated title between a high and low surrogate. */
function safeCut(value: string, max: number): number {
  let cut = Math.max(0, Math.min(max, value.length));
  if (cut > 0 && cut < value.length) {
    const code = value.charCodeAt(cut - 1);
    if (code >= 0xD800 && code <= 0xDBFF)
      cut--;
  }
  return cut;
}

function firstLine(value: string | undefined): string | undefined {
  if (typeof value !== 'string')
    return undefined;
  const line = value.split(/\r?\n/, 1)[0]?.trim();
  return line !== undefined && line.length > 0 ? line : undefined;
}

function isRunning(runState: string | undefined): boolean {
  return runState !== undefined && RUNNING_STATES.has(runState);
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
