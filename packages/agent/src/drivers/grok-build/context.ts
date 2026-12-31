import type { IdeKind, SessionMeta } from '@lifeline/protocol';
import type { HubStepLoadStatus } from '../local-api/session-get.js';
import type { DecodedTurn } from './blobs.js';
import type {
  GrokBuildAttachEvent,
  GrokBuildClient,
  GrokBuildConversationState,
  GrokBuildConversationTodo,
  GrokBuildInteractionUpdate,
  GrokBuildPendingInteraction,
  GrokBuildRequestedModel,
  GrokBuildSessionSummary,
  GrokBuildTransport,
  GrokBuildWatchInteractionsEvent,
  GrokBuildWatchSessionsEvent,
  StreamHandle,
  StreamHandlers,
} from './client.js';
import type { GrokBuildDaemon } from './discovery.js';
import type { GrokModeId, LiveOverlayTool, LiveTurnOverlay } from './map.js';
import type { GrokBuildModelCatalog } from './model-catalog.js';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { defaultCursorMoltenPrefs, defaultCursorVscdb } from '../../content-runtime.js';
import { loadBetterSqlite3 } from '../../load-sqlite.js';
import { stableHash } from '../local-api/hash.js';
import { ModelSelectionStore } from '../local-api/model-selection.js';
import { GrokBuildBlobStore } from './blobs.js';
import {
  GrokBuildAuthError,
  GrokBuildNotFoundError,
  GrokBuildTooLargeError,
  GrokBuildTransientError,
  GrokBuildClient as RealGrokBuildClient,
} from './client.js';
import { discoverGrokBuildDaemon, grokBuildDaemonRoot } from './discovery.js';
import {
  buildGrokBuildModelCatalog,
  canonicalSessionModelKey,
  doesSessionModelMatchSelection,
  parseDesktopComposerDefaultModel,
  parseMoltenPrefsLocalModel,
} from './model-catalog.js';

export type TimerHandle = ReturnType<typeof globalThis.setTimeout>;

export const DEFAULT_DISCOVER_INTERVAL_MS = 5_000;
export const DEFAULT_DEEP_LIST_COOLDOWN_MS = 60_000;
export const DEFAULT_DEEP_LIST_PAGE_SIZE = 200;
export const DEFAULT_DEEP_LIST_MAX_PAGES = 5;
export const DEFAULT_DEEP_LIST_MAX_ROOTS = 500;
export const DEFAULT_INITIAL_TAIL_TURNS = 20;
export const DEFAULT_MAX_CACHED_SESSIONS = 8;
export const DEFAULT_SHORT_STREAM_TIMEOUT_MS = 10_000;
export const DEFAULT_DELTA_THROTTLE_MS = 150;
export const DEFAULT_SETTLED_OVERLAY_FALLBACK_MS = 15_000;
/**
 * Silence watchdog timeout for `WatchSessions`. Disabled (`0`) by default:
 * empirically (Grok Build 3.35.11, verified live over 65s and statically in
 * `AgentHostSessionWatchers`), local `WatchSessions` only emits
 * `snapshot`/`added`/`updated`/`deleted` and does NOT send periodic `keepalive`
 * frames. Liveness relies on the 5s daemon check, 60s deep sweep, and HTTP/2
 * transport close/error/goaway events. Pass a positive `watchKeepaliveTimeoutMs`
 * to opt in.
 */
export const DEFAULT_WATCH_KEEPALIVE_TIMEOUT_MS = 0;
export const DEFAULT_MODEL_CATALOG_TTL_MS = 60_000;
export const DEFAULT_DESKTOP_MODEL_TTL_MS = 5_000;
export const DEFAULT_AUTH_RECOVERY_COOLDOWN_MS = 30_000;
export const DEFAULT_RECONNECT_BACKOFF_MS: readonly number[] = [1_000, 2_000, 5_000, 10_000];
export const DEFAULT_CONSECUTIVE_FAILURES_BEFORE_OFFLINE = 3;

const OFFLINE_DIR = '__offline__';
const MAX_BUFFERED_WATCH_EVENTS = 5_000;
const VALID_MODE_IDS: ReadonlySet<string> = new Set<GrokModeId>(['agent', 'plan', 'ask', 'debug']);
const CURSOR_APPLICATION_USER_KEY = 'src.vs.platform.reactivestorage.browser.reactiveStorageServiceImpl.persistentStorage.applicationUser';

export interface ReadDesktopDefaultModelOptions {
  /** Override path to Grok Build Desktop's live `molten/prefs.json` (pass `''` to skip). */
  moltenPrefsPath?: string;
  /** Override path to legacy Cursor `state.vscdb` fallback (pass `''` to skip). */
  dbPath?: string;
}

/**
 * Best-effort read-only lookup of Grok Build Desktop's composer default model:
 * 1. Live Molten preferences (`<Cursor userData>/molten/prefs.json`), which
 *    Grok Build Desktop updates on every model pick (skipping SQLite entirely).
 * 2. Fallback to legacy Cursor `state.vscdb` (`aiSettings.modelConfig.composer`)
 *    only when `molten/prefs.json` is missing, unreadable, or has no local model
 *    configured yet.
 * Never throws, never reads credential/auth files, and ignores all unrelated keys.
 */
export function readGrokBuildDesktopDefaultModel(
  opts: ReadDesktopDefaultModelOptions | string = {},
): GrokBuildRequestedModel | null {
  const moltenPrefsPath = typeof opts === 'string'
    ? ''
    : (opts.moltenPrefsPath ?? defaultCursorMoltenPrefs());
  const dbPath = typeof opts === 'string'
    ? opts
    : (opts.dbPath ?? defaultCursorVscdb());

  if (moltenPrefsPath && existsSync(moltenPrefsPath)) {
    try {
      const raw = readFileSync(moltenPrefsPath, 'utf8');
      const parsed = parseMoltenPrefsLocalModel(raw);
      if (parsed.configured)
        return parsed.model;
    }
    catch {
      /* fall through to legacy state.vscdb */
    }
  }

  if (!dbPath || !existsSync(dbPath))
    return null;
  let db: { close: () => void; pragma: (sql: string) => unknown; prepare: (sql: string) => { get: (key: string) => { value?: unknown } | undefined } } | null = null;
  try {
    const Database = loadBetterSqlite3();
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    db.pragma('busy_timeout = 1000');
    const row = db.prepare('SELECT value FROM ItemTable WHERE key = ?').get(CURSOR_APPLICATION_USER_KEY);
    if (typeof row?.value !== 'string')
      return null;
    return parseDesktopComposerDefaultModel(row.value);
  }
  catch {
    return null;
  }
  finally {
    try {
      db?.close();
    }
    catch {
      /* ignore close errors */
    }
  }
}

export type GrokBuildClientLike = Pick<
  GrokBuildClient,
  | 'currentDaemon'
  | 'getDaemonInfo'
  | 'listSessions'
  | 'listModels'
  | 'getSessionBlobs'
  | 'createSession'
  | 'pushSessionPermissions'
  | 'setSessionTitle'
  | 'sendMessage'
  | 'sendAction'
  | 'interruptTurn'
  | 'respondToInteraction'
  | 'watchSessions'
  | 'attachSession'
  | 'watchSessionInteractions'
  | 'close'
>;

export interface GrokBuildHealth {
  ok: boolean;
  rootPath: string;
  error?: string;
}

export interface GrokBuildQueuedTurn {
  turnId: string;
  text: string;
  queuedAtMs: number;
}

export interface GrokBuildSessionSnapshot {
  readonly sessionId: string;
  readonly turns: readonly DecodedTurn[];
  readonly overlays: readonly LiveTurnOverlay[];
  readonly totalTurnCount: number;
  readonly startTurnOffset: number;
  readonly backfillTooLarge: boolean;
  readonly mode?: string;
  readonly todos?: readonly GrokBuildConversationTodo[];
  readonly subagentStates?: Readonly<Record<string, unknown>>;
  readonly routedModelDisplayName?: string;
  readonly version: number;
}

export interface GrokBuildContextOptions {
  discover?: () => GrokBuildDaemon | null;
  createClient?: (daemon: GrokBuildDaemon) => GrokBuildClientLike;
  transport?: (daemon: GrokBuildDaemon) => GrokBuildTransport;
  blobStore?: GrokBuildBlobStore;
  rootPath?: string;
  now?: () => number;
  setTimeout?: (fn: () => void, ms: number) => TimerHandle;
  clearTimeout?: (handle: TimerHandle) => void;
  setInterval?: (fn: () => void, ms: number) => TimerHandle;
  clearInterval?: (handle: TimerHandle) => void;
  discoverIntervalMs?: number;
  deepListCooldownMs?: number;
  deepListPageSize?: number;
  deepListMaxPages?: number;
  deepListMaxRoots?: number;
  initialTailTurns?: number;
  maxCachedSessions?: number;
  shortStreamTimeoutMs?: number;
  deltaThrottleMs?: number;
  settledOverlayFallbackMs?: number;
  watchKeepaliveTimeoutMs?: number;
  modelCatalogTtlMs?: number;
  desktopDefaultModelTtlMs?: number;
  readDesktopDefaultModel?: () => GrokBuildRequestedModel | null;
  authRecoveryCooldownMs?: number;
  reconnectBackoffMs?: readonly number[];
  consecutiveFailuresBeforeOffline?: number;
}

interface TimerApi {
  now: () => number;
  setTimeout: (fn: () => void, ms: number) => TimerHandle;
  clearTimeout: (handle: TimerHandle) => void;
  setInterval: (fn: () => void, ms: number) => TimerHandle;
  clearInterval: (handle: TimerHandle) => void;
}

interface SessionCacheEntry {
  loaded: boolean;
  turnBlobIds: string[];
  decodedTurns: DecodedTurn[];
  startTurnOffset: number;
  mode?: string;
  todos?: GrokBuildConversationTodo[];
  subagentStates?: Record<string, unknown>;
  routedModelDisplayName?: string;
  version: number;
  snapshot: GrokBuildSessionSnapshot;
}

interface QueuedTurnRecord extends GrokBuildQueuedTurn {
  seenInDaemonQueue: boolean;
}

interface DeltaThrottleState {
  lastEmitAt: number;
  timer: TimerHandle | null;
}

interface EnsureInFlightEntry {
  full: boolean;
  promise: Promise<HubStepLoadStatus>;
  abort: () => void;
}

interface DeepSweepResult {
  sessions: Map<string, GrokBuildSessionSummary>;
  capped: boolean;
}

// --- Pure helpers ---

function unrefTimer(handle: TimerHandle): TimerHandle {
  const maybe = handle as unknown as { unref?: () => void };
  maybe.unref?.();
  return handle;
}

function sameDaemon(a: GrokBuildDaemon, b: GrokBuildDaemon): boolean {
  return a.pid === b.pid
    && a.startTime === b.startTime
    && a.endpoint.path === b.endpoint.path
    && a.rootPath === b.rootPath;
}

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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

function numberField(record: Record<string, unknown> | null | undefined, keys: readonly string[]): number | undefined {
  if (!record)
    return undefined;
  for (const key of keys) {
    const val = record[key];
    if (typeof val === 'number' && Number.isFinite(val))
      return val;
    if (typeof val === 'string' && /^\d+$/.test(val.trim())) {
      const parsed = Number(val.trim());
      if (Number.isFinite(parsed))
        return parsed;
    }
  }
  return undefined;
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length)
    return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i])
      return false;
  }
  return true;
}

function cloneOverlay(overlay: LiveTurnOverlay): LiveTurnOverlay {
  return {
    ...overlay,
    tools: overlay.tools.map(t => ({ ...t })),
  };
}

function extractWatchSummary(
  value: GrokBuildSessionSummary | { session?: GrokBuildSessionSummary; [k: string]: unknown } | undefined,
): GrokBuildSessionSummary | null {
  if (!isRecord(value))
    return null;
  if (isRecord(value.session) && typeof value.session.sessionId === 'string' && value.session.sessionId.length > 0)
    return value.session as unknown as GrokBuildSessionSummary;
  if (typeof value.sessionId === 'string' && value.sessionId.length > 0)
    return value as unknown as GrokBuildSessionSummary;
  return null;
}

function extractDeletedId(
  value: string | { sessionId?: string; [k: string]: unknown } | undefined,
): string | null {
  if (typeof value === 'string' && value.length > 0)
    return value;
  if (isRecord(value) && typeof value.sessionId === 'string' && value.sessionId.length > 0)
    return value.sessionId;
  return null;
}

function latestRoutedModelFromTurns(turns: readonly DecodedTurn[]): string | undefined {
  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i];
    if (turn.kind === 'agent' && turn.routedModelDisplayName && turn.routedModelDisplayName.trim().length > 0)
      return turn.routedModelDisplayName.trim();
  }
  return undefined;
}

function decodedUserMessageIdsOf(turns: readonly DecodedTurn[]): Set<string> {
  const ids = new Set<string>();
  for (const turn of turns) {
    if (turn.kind !== 'agent')
      continue;
    if (turn.userMessageId && turn.userMessageId.length > 0)
      ids.add(turn.userMessageId);
    if (turn.userMessage?.messageId && turn.userMessage.messageId.length > 0)
      ids.add(turn.userMessage.messageId);
  }
  return ids;
}

function normalizeModeOverride(raw: string | null | undefined): GrokModeId | undefined {
  if (typeof raw !== 'string')
    return undefined;
  const cleaned = raw.trim().toLowerCase().replace(/^agent_mode_/, '');
  return VALID_MODE_IDS.has(cleaned) ? (cleaned as GrokModeId) : undefined;
}

/** Whether `session` is a subagent child rather than a top-level root session. */
export function isChildSession(session: GrokBuildSessionSummary): boolean {
  return session.parent !== undefined && session.parent !== null;
}

/** Parse ISO-8601 or numeric millisecond timestamp fields from Grok Build summaries. */
export function parseSessionTimestampMs(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0)
    return Math.floor(value);
  if (typeof value !== 'string')
    return 0;
  const trimmed = value.trim();
  if (trimmed.length === 0)
    return 0;
  if (/^\d+$/.test(trimmed)) {
    const n = Number(trimmed);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

/** Placeholder title for untitled Grok Build sessions (matches Grok Build Desktop). */
export const GROK_UNTITLED_SESSION_TITLE = '新建智能体';

/** Display title for a Grok Build session summary. */
export function grokSessionTitle(session: GrokBuildSessionSummary): string {
  const title = typeof session.title === 'string' ? session.title.trim() : '';
  return title.length > 0 ? title : GROK_UNTITLED_SESSION_TITLE;
}

function isRunningStatus(status: string | undefined): boolean {
  if (typeof status !== 'string')
    return false;
  const upper = status.trim().toUpperCase();
  return upper === 'RUNNING' || upper === 'AGENT_HOST_SESSION_STATUS_RUNNING';
}

/** Map a Grok Build session status plus running-subagent flag onto Lifeline `SessionMeta['status']`. */
export function grokSessionStatus(
  status: string | undefined,
  hasRunningChild: boolean,
): SessionMeta['status'] {
  if (hasRunningChild)
    return 'generating';
  if (typeof status !== 'string')
    return 'idle';
  const upper = status.trim().toUpperCase();
  if (
    upper === 'RUNNING'
    || upper === 'AGENT_HOST_SESSION_STATUS_RUNNING'
    || upper === 'AWAITING_INPUT'
    || upper === 'AGENT_HOST_SESSION_STATUS_AWAITING_INPUT'
  ) {
    return 'generating';
  }
  if (
    upper === 'ABORTED'
    || upper === 'INTERRUPTED'
    || upper === 'AGENT_HOST_SESSION_STATUS_ABORTED'
    || upper === 'AGENT_HOST_SESSION_STATUS_INTERRUPTED'
  ) {
    return 'aborted';
  }
  if (
    upper === 'COMPLETED'
    || upper === 'DONE'
    || upper === 'AGENT_HOST_SESSION_STATUS_COMPLETED'
  ) {
    return 'completed';
  }
  return 'idle';
}

/** Find all root session IDs that currently have at least one running descendant subagent. */
export function runningSubagentRoots(sessions: Iterable<GrokBuildSessionSummary>): Set<string> {
  const byId = new Map<string, GrokBuildSessionSummary>();
  for (const s of sessions)
    byId.set(s.sessionId, s);

  const roots = new Set<string>();
  for (const s of byId.values()) {
    if (!isChildSession(s) || !isRunningStatus(s.status))
      continue;
    let cursor: GrokBuildSessionSummary | undefined = s;
    const visited = new Set<string>([s.sessionId]);
    let rootId: string | undefined;
    while (cursor && isChildSession(cursor)) {
      const parentId = cursor.parent?.parentSessionId || cursor.parent?.sessionId;
      if (!parentId || visited.has(parentId))
        break;
      visited.add(parentId);
      rootId = parentId;
      cursor = byId.get(parentId);
    }
    if (rootId)
      roots.add(rootId);
  }
  return roots;
}

// --- Internal stream-lifecycle helper (deduplicates Streams 1, 2, and 3) ---

interface ManagedStreamOptions<T> {
  timers: TimerApi;
  open: (handlers: StreamHandlers<T>) => StreamHandle;
  onMessage: (event: T) => void;
  /** Returns `true` when the error is terminal and should halt auto-reconnect. */
  onError: (err: Error) => boolean;
  onUnexpectedClose?: () => void;
  canReconnect: () => boolean;
  backoffDelay: (attempt: number) => number;
  /** Optional silence watchdog (ONLY armed for streams with keepalive frames, i.e. WatchSessions). */
  watchdogTimeoutMs?: number;
  onWatchdogTimeout?: () => void;
}

class ManagedStream<T> {
  private handle: StreamHandle | null = null;
  private reconnectTimer: TimerHandle | null = null;
  private watchdogTimer: TimerHandle | null = null;
  private reconnectAttempt = 0;
  private generation = 0;

  constructor(private readonly opts: ManagedStreamOptions<T>) {}

  start(): void {
    this.stop();
    this.reconnectAttempt = 0;
    this.openNow();
  }

  stop(): void {
    this.generation++;
    this.clearTimers();
    if (this.handle !== null) {
      const h = this.handle;
      this.handle = null;
      h.close();
    }
  }

  isActive(): boolean {
    return this.handle !== null || this.reconnectTimer !== null;
  }

  private openNow(): void {
    this.clearTimers();
    if (!this.opts.canReconnect())
      return;

    const myGen = ++this.generation;
    let intentionalClose = false;
    let fatal = false;
    let closedSync = false;
    let wrapper: StreamHandle | null = null;

    const rawHandle = this.opts.open({
      onMessage: (event) => {
        if (myGen !== this.generation || intentionalClose)
          return;
        this.reconnectAttempt = 0;
        this.armWatchdog(myGen, () => {
          intentionalClose = true;
          rawHandle.close();
        });
        this.opts.onMessage(event);
      },
      onError: (err) => {
        if (myGen !== this.generation || intentionalClose)
          return;
        this.clearWatchdog();
        if (this.opts.onError(err))
          fatal = true;
      },
      onClose: () => {
        closedSync = true;
        if (wrapper !== null && this.handle === wrapper)
          this.handle = null;
        this.clearWatchdog();
        if (myGen !== this.generation || intentionalClose || fatal)
          return;
        this.opts.onUnexpectedClose?.();
        if (!this.opts.canReconnect())
          return;
        const delay = this.opts.backoffDelay(this.reconnectAttempt++);
        this.reconnectTimer = this.opts.timers.setTimeout(() => {
          this.reconnectTimer = null;
          if (myGen !== this.generation || !this.opts.canReconnect())
            return;
          this.openNow();
        }, delay);
      },
    });

    if (closedSync)
      return;

    wrapper = {
      close: () => {
        intentionalClose = true;
        this.clearWatchdog();
        rawHandle.close();
      },
    };
    this.handle = wrapper;
    this.armWatchdog(myGen, () => {
      intentionalClose = true;
      rawHandle.close();
    });
  }

  private armWatchdog(myGen: number, closeStalled: () => void): void {
    this.clearWatchdog();
    const timeoutMs = this.opts.watchdogTimeoutMs;
    if (timeoutMs === undefined)
      return;
    this.watchdogTimer = this.opts.timers.setTimeout(() => {
      this.watchdogTimer = null;
      if (myGen !== this.generation)
        return;
      closeStalled();
      this.handle = null;
      this.opts.onWatchdogTimeout?.();
      if (this.opts.canReconnect())
        this.openNow();
    }, timeoutMs);
  }

  private clearWatchdog(): void {
    if (this.watchdogTimer !== null) {
      this.opts.timers.clearTimeout(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  private clearTimers(): void {
    this.clearWatchdog();
    if (this.reconnectTimer !== null) {
      this.opts.timers.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }
}

// --- Internal live-turn overlay & delta-throttle state machine ---

interface InteractionUpdateOutcome {
  routedModel?: string;
  structural: boolean;
  delta: boolean;
  flushPending: boolean;
}

function computeNewOverlayBaseTurnCount(
  persistedTurnCount: number | null,
  existingOverlays: readonly LiveTurnOverlay[],
): number {
  if (persistedTurnCount === null)
    return Number.POSITIVE_INFINITY;
  // Do not double-count settled overlays already reflected in `persistedTurnCount`
  // (e.g. when a new turn starts while the previous turn's `conversationState` is decoding).
  let uncounted = 0;
  for (const o of existingOverlays) {
    if (!(o.settled && persistedTurnCount > o.baseTurnCount))
      uncounted++;
  }
  return persistedTurnCount + uncounted;
}

class LiveOverlayController {
  private readonly overlaysBySession = new Map<string, LiveTurnOverlay[]>();
  private readonly deltaThrottle = new Map<string, DeltaThrottleState>();
  private readonly settledFallbackTimers = new Map<string, TimerHandle>();
  private nextFallbackTurnSeq = 1;

  constructor(
    private readonly timers: TimerApi,
    private readonly deltaThrottleMs: number,
    private readonly settledOverlayFallbackMs: number,
    private readonly onFallbackExpire: (sid: string) => void,
    private readonly onDeltaFlush: () => void,
  ) {}

  snapshotOf(sid: string): LiveTurnOverlay[] {
    return (this.overlaysBySession.get(sid) ?? []).map(cloneOverlay);
  }

  handleTurnStarted(
    sid: string,
    started: NonNullable<GrokBuildAttachEvent['turnStarted']>,
    persistedTurnCount: number | null,
  ): string {
    this.flushDeltaImmediate(sid, false);
    const rec = isRecord(started) ? started : {};
    const turnId = stringField(rec, ['turnId', 'turn_id']) ?? `live-${this.nextFallbackTurnSeq++}`;
    const userMessageId = stringField(rec, ['userMessageId', 'user_message_id']);
    const userText = stringField(rec, ['text', 'userText', 'user_text']);

    const overlays = this.overlaysBySession.get(sid) ?? [];
    let overlay = overlays.find(o => o.turnId === turnId);
    if (!overlay) {
      const baseTurnCount = computeNewOverlayBaseTurnCount(persistedTurnCount, overlays);
      overlay = {
        turnId,
        baseTurnCount,
        ...(userMessageId ? { userMessageId } : {}),
        ...(userText ? { userText } : {}),
        startedAtMs: this.timers.now(),
        thinkingText: '',
        assistantText: '',
        tools: [],
        settled: false,
      };
      overlays.push(overlay);
      this.overlaysBySession.set(sid, overlays);
    }
    else {
      overlay.settled = false;
      delete overlay.settledAtMs;
      this.clearSettledFallbackTimer(sid, turnId);
      if (userMessageId && !overlay.userMessageId)
        overlay.userMessageId = userMessageId;
      if (userText && !overlay.userText)
        overlay.userText = userText;
    }

    return turnId;
  }

  handleInteractionUpdate(
    sid: string,
    update: GrokBuildInteractionUpdate,
    persistedTurnCount: number | null,
  ): InteractionUpdateOutcome {
    let routedModel: string | undefined;
    let structural = false;
    let delta = false;

    if (update.routedModel && isRecord(update.routedModel)) {
      routedModel = stringField(update.routedModel, [
        'displayName',
        'display_name',
        'modelDisplayName',
        'model_display_name',
        'name',
        'modelId',
        'model_id',
      ]);
    }

    if (update.userMessageAppended && isRecord(update.userMessageAppended)) {
      const raw = update.userMessageAppended;
      const nested = isRecord(raw.userMessage) ? raw.userMessage : isRecord(raw.user_message) ? raw.user_message : raw;
      const text = stringField(nested, ['text', 'content']) ?? stringField(raw, ['text', 'content']);
      const messageId = stringField(nested, ['messageId', 'message_id', 'id']) ?? stringField(raw, ['messageId', 'message_id']);
      const overlay = this.findOrCreateTargetOverlay(sid, update, persistedTurnCount);
      if (text !== undefined)
        overlay.userText = text;
      if (messageId !== undefined)
        overlay.userMessageId = messageId;
      structural = true;
    }

    if (update.thinkingDelta && isRecord(update.thinkingDelta)) {
      const chunk = typeof update.thinkingDelta.delta === 'string'
        ? update.thinkingDelta.delta
        : typeof update.thinkingDelta.text === 'string'
          ? update.thinkingDelta.text
          : '';
      if (chunk.length > 0) {
        const overlay = this.findOrCreateTargetOverlay(sid, update, persistedTurnCount);
        overlay.thinkingText += chunk;
        delta = true;
      }
    }

    if (update.thinkingCompleted && isRecord(update.thinkingCompleted)) {
      const durationMs = numberField(update.thinkingCompleted, [
        'thinkingDurationMs',
        'thinking_duration_ms',
        'durationMs',
        'duration_ms',
      ]);
      const overlay = this.findOrCreateTargetOverlay(sid, update, persistedTurnCount);
      if (durationMs !== undefined)
        overlay.thinkingDurationMs = durationMs;
      structural = true;
    }

    if (update.textDelta && isRecord(update.textDelta)) {
      const chunk = typeof update.textDelta.delta === 'string'
        ? update.textDelta.delta
        : typeof update.textDelta.text === 'string'
          ? update.textDelta.text
          : '';
      if (chunk.length > 0) {
        const overlay = this.findOrCreateTargetOverlay(sid, update, persistedTurnCount);
        overlay.assistantText += chunk;
        delta = true;
      }
    }

    if (update.toolCallStarted && isRecord(update.toolCallStarted)) {
      const overlay = this.findOrCreateTargetOverlay(sid, update, persistedTurnCount);
      this.applyOverlayToolEvent(overlay, update.toolCallStarted, 'loading');
      structural = true;
    }

    if (update.toolCallCompleted && isRecord(update.toolCallCompleted)) {
      const overlay = this.findOrCreateTargetOverlay(sid, update, persistedTurnCount);
      this.applyOverlayToolEvent(overlay, update.toolCallCompleted, 'completed');
      structural = true;
    }

    const flushPending = Boolean(update.stepCompleted || update.turnEnded);
    return { routedModel, structural, delta, flushPending };
  }

  handleTurnSettled(
    sid: string,
    settled: NonNullable<GrokBuildAttachEvent['turnSettled']>,
    isAlreadyPersisted: (overlay: LiveTurnOverlay) => boolean,
  ): { turnId?: string; changed: boolean } {
    this.flushDeltaImmediate(sid, false);
    const rec = isRecord(settled) ? settled : {};
    const turnId = stringField(rec, ['turnId', 'turn_id']);

    const overlays = this.overlaysBySession.get(sid);
    if (!overlays || overlays.length === 0)
      return { turnId, changed: false };

    let target: LiveTurnOverlay | undefined;
    if (turnId)
      target = overlays.find(o => o.turnId === turnId);
    if (!target) {
      for (let i = overlays.length - 1; i >= 0; i--) {
        if (!overlays[i].settled) {
          target = overlays[i];
          break;
        }
      }
    }
    if (!target)
      return { turnId, changed: false };

    target.settled = true;
    target.settledAtMs = this.timers.now();

    if (isAlreadyPersisted(target)) {
      const remaining = overlays.filter(o => o !== target);
      if (remaining.length > 0)
        this.overlaysBySession.set(sid, remaining);
      else
        this.overlaysBySession.delete(sid);
      this.clearSettledFallbackTimer(sid, target.turnId);
    }
    else {
      this.armSettledFallback(sid, target.turnId);
    }

    return { turnId: turnId ?? target.turnId, changed: true };
  }

  /**
   * Drop settled overlays now covered by persisted turns and anchor any
   * pre-`conversationState` overlays (`baseTurnCount === Infinity`) that survived.
   */
  reconcilePersisted(
    sid: string,
    persistedTurnCount: number,
    decodedUserIds: ReadonlySet<string>,
  ): void {
    const overlays = this.overlaysBySession.get(sid);
    if (!overlays || overlays.length === 0)
      return;

    const remaining: LiveTurnOverlay[] = [];
    for (const overlay of overlays) {
      const coveredByCount = overlay.settled && persistedTurnCount > overlay.baseTurnCount;
      const coveredById = overlay.settled && overlay.userMessageId !== undefined && decodedUserIds.has(overlay.userMessageId);
      if (coveredByCount || coveredById) {
        this.clearSettledFallbackTimer(sid, overlay.turnId);
        continue;
      }
      if (!Number.isFinite(overlay.baseTurnCount))
        overlay.baseTurnCount = persistedTurnCount + remaining.length;
      remaining.push(overlay);
    }

    if (remaining.length > 0)
      this.overlaysBySession.set(sid, remaining);
    else
      this.overlaysBySession.delete(sid);
  }

  /**
   * Mark any unsettled overlays as settled with a fallback timer when Stream 2
   * drops mid-turn so reconnected `conversationState` reconciles or expires them.
   */
  settleAllForDisconnect(sid: string): boolean {
    const overlays = this.overlaysBySession.get(sid);
    if (!overlays || overlays.length === 0)
      return false;

    this.flushDeltaImmediate(sid, false);
    let changed = false;
    const at = this.timers.now();
    for (const overlay of overlays) {
      if (!overlay.settled) {
        overlay.settled = true;
        overlay.settledAtMs = at;
        this.armSettledFallback(sid, overlay.turnId);
        changed = true;
      }
    }
    return changed;
  }

  scheduleDeltaNotify(sid: string): void {
    const at = this.timers.now();
    let state = this.deltaThrottle.get(sid);
    if (!state) {
      state = { lastEmitAt: -Infinity, timer: null };
      this.deltaThrottle.set(sid, state);
    }

    if (this.deltaThrottleMs <= 0 || at - state.lastEmitAt >= this.deltaThrottleMs) {
      if (state.timer !== null) {
        this.timers.clearTimeout(state.timer);
        state.timer = null;
      }
      state.lastEmitAt = at;
      this.onDeltaFlush();
      return;
    }

    if (state.timer !== null)
      return;

    const remaining = Math.max(0, this.deltaThrottleMs - (at - state.lastEmitAt));
    state.timer = this.timers.setTimeout(() => {
      const current = this.deltaThrottle.get(sid);
      if (current) {
        current.timer = null;
        current.lastEmitAt = this.timers.now();
      }
      this.onDeltaFlush();
    }, remaining);
  }

  flushDeltaImmediate(sid: string, emitIfPending: boolean): void {
    const state = this.deltaThrottle.get(sid);
    if (!state || state.timer === null)
      return;
    this.timers.clearTimeout(state.timer);
    state.timer = null;
    state.lastEmitAt = this.timers.now();
    if (emitIfPending)
      this.onDeltaFlush();
  }

  clearSession(sid: string): boolean {
    const hadOverlays = this.overlaysBySession.delete(sid);
    const state = this.deltaThrottle.get(sid);
    if (state) {
      if (state.timer !== null)
        this.timers.clearTimeout(state.timer);
      this.deltaThrottle.delete(sid);
    }
    const prefix = `${sid}\0`;
    for (const [key, timer] of Array.from(this.settledFallbackTimers.entries())) {
      if (key.startsWith(prefix)) {
        this.timers.clearTimeout(timer);
        this.settledFallbackTimers.delete(key);
      }
    }
    return hadOverlays;
  }

  clearAll(): void {
    this.overlaysBySession.clear();
    for (const state of this.deltaThrottle.values()) {
      if (state.timer !== null)
        this.timers.clearTimeout(state.timer);
    }
    this.deltaThrottle.clear();
    for (const timer of this.settledFallbackTimers.values())
      this.timers.clearTimeout(timer);
    this.settledFallbackTimers.clear();
  }

  private findOrCreateTargetOverlay(
    sid: string,
    update: GrokBuildInteractionUpdate,
    persistedTurnCount: number | null,
  ): LiveTurnOverlay {
    const overlays = this.overlaysBySession.get(sid) ?? [];
    const rec = isRecord(update) ? update : {};
    const explicitTurnId = stringField(rec, ['turnId', 'turn_id']);
    if (explicitTurnId) {
      const byId = overlays.find(o => o.turnId === explicitTurnId);
      if (byId)
        return byId;
    }
    for (let i = overlays.length - 1; i >= 0; i--) {
      if (!overlays[i].settled)
        return overlays[i];
    }
    const baseTurnCount = computeNewOverlayBaseTurnCount(persistedTurnCount, overlays);
    const created: LiveTurnOverlay = {
      turnId: explicitTurnId ?? `live-${this.nextFallbackTurnSeq++}`,
      baseTurnCount,
      startedAtMs: this.timers.now(),
      thinkingText: '',
      assistantText: '',
      tools: [],
      settled: false,
    };
    overlays.push(created);
    this.overlaysBySession.set(sid, overlays);
    return created;
  }

  private applyOverlayToolEvent(
    overlay: LiveTurnOverlay,
    raw: Record<string, unknown>,
    defaultStatus: 'loading' | 'completed',
  ): void {
    const nested = isRecord(raw.toolCall) ? raw.toolCall : isRecord(raw.tool_call) ? raw.tool_call : raw;
    const toolCallId = stringField(nested, ['toolCallId', 'tool_call_id', 'id'])
      ?? stringField(raw, ['toolCallId', 'tool_call_id', 'id'])
      ?? `live-tool-${overlay.tools.length + 1}`;
    const toolName = stringField(nested, ['toolName', 'tool_name', 'name']) ?? stringField(raw, ['toolName', 'tool_name', 'name']);
    const filename = stringField(nested, ['filename', 'path', 'filePath', 'file_path']);
    const command = stringField(nested, ['command', 'commandLine', 'command_line']);
    const details = stringField(nested, ['details', 'output']) ?? command ?? filename ?? '';
    const explicitAction = stringField(nested, ['action', 'title']) ?? (toolName ? `Run ${toolName}` : undefined);
    const summaryText = stringField(nested, ['summaryText', 'summary_text']) ?? command ?? filename;
    const diffString = stringField(nested, ['diffString', 'diff_string']);
    const additions = numberField(nested, ['additions', 'linesAdded', 'lines_added']);
    const deletions = numberField(nested, ['deletions', 'linesRemoved', 'lines_removed']);

    let status: LiveOverlayTool['status'] = defaultStatus;
    if (defaultStatus === 'completed') {
      const rawStatus = stringField(nested, ['status']) ?? stringField(raw, ['status']);
      const lower = rawStatus?.toLowerCase();
      if (nested.rejected === true || raw.rejected === true || lower === 'cancelled' || lower === 'canceled' || lower === 'rejected')
        status = 'cancelled';
      else if (nested.error !== undefined || raw.error !== undefined || lower === 'error' || lower === 'failed')
        status = 'error';
      else
        status = 'completed';
    }

    const existing = overlay.tools.find(t => t.toolCallId === toolCallId);
    if (existing) {
      existing.status = status;
      if (toolName)
        existing.toolName = toolName;
      if (explicitAction !== undefined)
        existing.action = explicitAction;
      if (details)
        existing.details = details;
      if (summaryText)
        existing.summaryText = summaryText;
      if (filename)
        existing.filename = filename;
      if (diffString)
        existing.diffString = diffString;
      if (additions !== undefined)
        existing.additions = additions;
      if (deletions !== undefined)
        existing.deletions = deletions;
      if (status !== 'loading')
        existing.completedAtMs = this.timers.now();
      return;
    }

    overlay.tools.push({
      toolCallId,
      ...(toolName ? { toolName } : {}),
      status,
      action: explicitAction ?? 'Tool call',
      details,
      ...(summaryText ? { summaryText } : {}),
      ...(filename ? { filename } : {}),
      ...(diffString ? { diffString } : {}),
      ...(additions !== undefined ? { additions } : {}),
      ...(deletions !== undefined ? { deletions } : {}),
      startedAtMs: this.timers.now(),
      ...(status !== 'loading' ? { completedAtMs: this.timers.now() } : {}),
    });
  }

  private armSettledFallback(sid: string, turnId: string): void {
    this.clearSettledFallbackTimer(sid, turnId);
    const key = `${sid}\0${turnId}`;
    const timer = this.timers.setTimeout(() => {
      this.settledFallbackTimers.delete(key);
      const overlays = this.overlaysBySession.get(sid);
      if (!overlays)
        return;
      const next = overlays.filter(o => o.turnId !== turnId);
      if (next.length === overlays.length)
        return;
      if (next.length > 0)
        this.overlaysBySession.set(sid, next);
      else
        this.overlaysBySession.delete(sid);
      this.onFallbackExpire(sid);
    }, this.settledOverlayFallbackMs);
    this.settledFallbackTimers.set(key, timer);
  }

  private clearSettledFallbackTimer(sid: string, turnId: string): void {
    const key = `${sid}\0${turnId}`;
    const timer = this.settledFallbackTimers.get(key);
    if (timer !== undefined) {
      this.timers.clearTimeout(timer);
      this.settledFallbackTimers.delete(key);
    }
  }
}

/**
 * Bridge between Grok Build's async Connect-JSON streams / RPCs and synchronous
 * `GrokBuildSource` + `StateManager` projections.
 *
 * Manages at most 3 long-lived streams (`WatchSessions`, active `AttachSession`,
 * active `WatchSessionInteractions`), a bounded `ListSessions` deep sweep,
 * atomic `LiveTurnOverlay` handoff, and bounded short-stream `ensureSessionSteps`.
 */
export class GrokBuildContext {
  readonly modelSelections = new ModelSelectionStore();

  private readonly discoverFn: () => GrokBuildDaemon | null;
  private readonly createClientFn: (daemon: GrokBuildDaemon) => GrokBuildClientLike;
  private readonly readDesktopDefaultModelFn: () => GrokBuildRequestedModel | null;
  private readonly blobStore: GrokBuildBlobStore;
  private readonly timers: TimerApi;

  private readonly discoverIntervalMs: number;
  private readonly deepListCooldownMs: number;
  private readonly deepListPageSize: number;
  private readonly deepListMaxPages: number;
  private readonly deepListMaxRoots: number;
  private readonly initialTailTurns: number;
  private readonly maxCachedSessions: number;
  private readonly shortStreamTimeoutMs: number;
  private readonly watchKeepaliveTimeoutMs: number | undefined;
  private readonly modelCatalogTtlMs: number;
  private readonly desktopDefaultModelTtlMs: number;
  private readonly authRecoveryCooldownMs: number;
  private readonly reconnectBackoffMs: readonly number[];
  private readonly consecutiveFailuresBeforeOffline: number;

  private readonly overlays: LiveOverlayController;

  private started = false;
  private stopped = false;
  private epoch = 0;

  /** Last seen daemon identity (preserved across temporary offline gaps to detect PID/startTime changes). */
  private knownDaemon: GrokBuildDaemon | null = null;
  private liveDaemon: GrokBuildDaemon | null = null;
  private lastKnownRootPath: string;
  private activeClient: GrokBuildClientLike | null = null;

  private isConnected = false;
  private apiDown = false;
  private authFailed = false;
  private authFailedAt: number | null = null;
  private authRecoveryInFlight = false;
  private bootstrapInFlight = false;
  private isHeadsReady = false;
  private pendingInitialSweep = false;
  private consecutiveFailures = 0;
  private lastErr: string | null = null;

  private activeSid: string | null = null;
  private signalSeq = 0;
  private cachedIndexHash = 0;

  private readonly sessionsById = new Map<string, GrokBuildSessionSummary>();
  private readonly optimisticSessionIds = new Set<string>();
  private readonly knownMissingSet = new Set<string>();
  private bufferedWatchEvents: GrokBuildWatchSessionsEvent[] = [];
  private backgroundSweepTouched: Set<string> | null = null;

  private readonly sessionCaches = new Map<string, SessionCacheEntry>();
  private readonly sessionGens = new Map<string, number>();
  private readonly knownTurnCountBySession = new Map<string, number>();
  private readonly decodeInFlightGen = new Map<string, number>();
  private readonly backfillTooLargeSet = new Set<string>();
  private readonly ensureInFlight = new Map<string, EnsureInFlightEntry>();

  private readonly pendingInteractionsBySession = new Map<string, GrokBuildPendingInteraction[]>();
  private readonly queuedTurnsBySession = new Map<string, QueuedTurnRecord[]>();
  private readonly modeOverrides = new Map<string, GrokModeId>();

  private catalog: GrokBuildModelCatalog | null = null;
  private catalogFetchedAt: number | null = null;
  private catalogInFlight: Promise<GrokBuildModelCatalog | null> | null = null;
  private desktopDefaultModelCache: GrokBuildRequestedModel | null = null;
  private desktopDefaultModelKey = '';
  private desktopDefaultModelFetchedAt: number | null = null;

  private discoverTimer: TimerHandle | null = null;
  private bootstrapRetryTimer: TimerHandle | null = null;
  private deepListTimer: TimerHandle | null = null;
  private bootstrapRetryAttempt = 0;

  private watchStream: ManagedStream<GrokBuildWatchSessionsEvent> | null = null;
  private attachStream: ManagedStream<GrokBuildAttachEvent> | null = null;
  private interactionsStream: ManagedStream<GrokBuildWatchInteractionsEvent> | null = null;

  private readonly activeAborts = new Set<AbortController>();
  private readonly shortStreamTimers = new Set<TimerHandle>();
  private readonly listeners = new Set<() => void>();

  constructor(opts: GrokBuildContextOptions = {}) {
    this.discoverFn = opts.discover ?? (() => discoverGrokBuildDaemon());
    this.createClientFn = opts.createClient ?? (daemon => new RealGrokBuildClient({
      daemon,
      ...(opts.transport ? { transport: opts.transport(daemon) } : {}),
    }));
    this.readDesktopDefaultModelFn = opts.readDesktopDefaultModel ?? (
      opts.discover === undefined && opts.createClient === undefined && opts.transport === undefined
        ? () => readGrokBuildDesktopDefaultModel()
        : () => null
    );
    this.blobStore = opts.blobStore ?? new GrokBuildBlobStore();
    this.lastKnownRootPath = opts.rootPath ?? grokBuildDaemonRoot();

    this.timers = {
      now: opts.now ?? Date.now,
      setTimeout: opts.setTimeout ?? ((fn, ms) => unrefTimer(globalThis.setTimeout(fn, ms))),
      clearTimeout: opts.clearTimeout ?? (h => globalThis.clearTimeout(h)),
      setInterval: opts.setInterval ?? ((fn, ms) => unrefTimer(globalThis.setInterval(fn, ms))),
      clearInterval: opts.clearInterval ?? (h => globalThis.clearInterval(h)),
    };

    this.discoverIntervalMs = Math.max(100, opts.discoverIntervalMs ?? DEFAULT_DISCOVER_INTERVAL_MS);
    this.deepListCooldownMs = Math.max(1_000, opts.deepListCooldownMs ?? DEFAULT_DEEP_LIST_COOLDOWN_MS);
    this.deepListPageSize = Math.max(1, opts.deepListPageSize ?? DEFAULT_DEEP_LIST_PAGE_SIZE);
    this.deepListMaxPages = Math.max(1, opts.deepListMaxPages ?? DEFAULT_DEEP_LIST_MAX_PAGES);
    this.deepListMaxRoots = Math.max(1, opts.deepListMaxRoots ?? DEFAULT_DEEP_LIST_MAX_ROOTS);
    this.initialTailTurns = Math.max(1, opts.initialTailTurns ?? DEFAULT_INITIAL_TAIL_TURNS);
    this.maxCachedSessions = Math.max(1, opts.maxCachedSessions ?? DEFAULT_MAX_CACHED_SESSIONS);
    this.shortStreamTimeoutMs = Math.max(50, opts.shortStreamTimeoutMs ?? DEFAULT_SHORT_STREAM_TIMEOUT_MS);
    const rawWatchKeepalive = opts.watchKeepaliveTimeoutMs ?? DEFAULT_WATCH_KEEPALIVE_TIMEOUT_MS;
    this.watchKeepaliveTimeoutMs = Number.isFinite(rawWatchKeepalive) && rawWatchKeepalive > 0
      ? Math.max(100, rawWatchKeepalive)
      : undefined;
    this.modelCatalogTtlMs = Math.max(0, opts.modelCatalogTtlMs ?? DEFAULT_MODEL_CATALOG_TTL_MS);
    this.desktopDefaultModelTtlMs = Math.max(0, opts.desktopDefaultModelTtlMs ?? DEFAULT_DESKTOP_MODEL_TTL_MS);
    this.authRecoveryCooldownMs = Math.max(100, opts.authRecoveryCooldownMs ?? DEFAULT_AUTH_RECOVERY_COOLDOWN_MS);
    this.reconnectBackoffMs = opts.reconnectBackoffMs && opts.reconnectBackoffMs.length > 0
      ? opts.reconnectBackoffMs
      : DEFAULT_RECONNECT_BACKOFF_MS;
    this.consecutiveFailuresBeforeOffline = Math.max(
      1,
      opts.consecutiveFailuresBeforeOffline ?? DEFAULT_CONSECUTIVE_FAILURES_BEFORE_OFFLINE,
    );

    this.overlays = new LiveOverlayController(
      this.timers,
      Math.max(0, opts.deltaThrottleMs ?? DEFAULT_DELTA_THROTTLE_MS),
      Math.max(100, opts.settledOverlayFallbackMs ?? DEFAULT_SETTLED_OVERLAY_FALLBACK_MS),
      (sid) => {
        if (this.stopped)
          return;
        this.refreshSessionSnapshotInPlace(sid);
        this.signalSeq++;
        this.notifyChange();
      },
      () => {
        if (this.stopped)
          return;
        this.signalSeq++;
        this.notifyChange();
      },
    );
  }

  // --- Lifecycle ---

  start(): void {
    if (this.started)
      return;
    this.started = true;
    this.stopped = false;
    this.checkDaemon();
    if (this.discoverTimer !== null)
      this.timers.clearInterval(this.discoverTimer);
    this.discoverTimer = this.timers.setInterval(() => {
      this.checkDaemon();
    }, this.discoverIntervalMs);
  }

  stop(): void {
    this.started = false;
    this.stopped = true;
    this.epoch++;

    if (this.discoverTimer !== null) {
      this.timers.clearInterval(this.discoverTimer);
      this.discoverTimer = null;
    }

    this.teardownConnectionResources();
    this.overlays.clearAll();

    const wasConnected = this.isConnected;
    this.isConnected = false;
    this.liveDaemon = null;
    if (wasConnected)
      this.notifyChange();
  }

  checkDaemon(): GrokBuildDaemon | null {
    if (this.stopped)
      return null;

    let next: GrokBuildDaemon | null;
    try {
      next = this.discoverFn();
    }
    catch (err) {
      this.lastErr = describeError(err);
      next = null;
    }

    if (next === null) {
      const hadLive = this.liveDaemon !== null || this.activeClient !== null || this.isConnected;
      if (hadLive) {
        this.epoch++;
        this.teardownConnectionResources();
        this.liveDaemon = null;
        this.isConnected = false;
        this.apiDown = false;
        this.authFailed = false;
        this.authFailedAt = null;
        this.authRecoveryInFlight = false;
        this.signalSeq++;
        this.notifyChange();
      }
      return null;
    }

    if (this.liveDaemon !== null && sameDaemon(this.liveDaemon, next) && this.activeClient !== null) {
      if (this.isConnected && this.refreshDesktopDefaultModel())
        this.notifyChange();
      // Allow slow periodic recovery after GrokBuildAuthError so signing back in on the
      // same daemon PID automatically restores the slot without tight-looping.
      if (
        this.authFailed
        && !this.authRecoveryInFlight
        && !this.bootstrapInFlight
        && this.bootstrapRetryTimer === null
        && this.authFailedAt !== null
        && this.timers.now() - this.authFailedAt >= this.authRecoveryCooldownMs
      ) {
        this.authRecoveryInFlight = true;
        this.authFailedAt = this.timers.now();
        this.runBootstrap(this.epoch, this.activeClient);
      }
      return this.liveDaemon;
    }

    const pidChanged = this.knownDaemon !== null && !sameDaemon(this.knownDaemon, next);
    this.epoch++;
    this.teardownConnectionResources();

    this.knownDaemon = next;
    this.liveDaemon = next;
    this.lastKnownRootPath = next.rootPath;
    this.consecutiveFailures = 0;
    this.apiDown = false;
    this.authFailed = false;
    this.authFailedAt = null;
    this.authRecoveryInFlight = false;
    this.lastErr = null;
    this.bootstrapRetryAttempt = 0;

    if (pidChanged) {
      // Clear cached model catalog while keeping sticky per-session `modelSelections`
      // and preserving `sessionsById` (#51-#500) until the new daemon's deep sweep reconciles.
      this.catalog = null;
      this.catalogFetchedAt = null;
      this.catalogInFlight = null;

      this.pendingInteractionsBySession.clear();
      this.overlays.clearAll();
      this.queuedTurnsBySession.clear();
      this.sessionCaches.clear();
      this.sessionGens.clear();
      this.knownTurnCountBySession.clear();
      this.decodeInFlightGen.clear();
      this.backfillTooLargeSet.clear();
      this.isHeadsReady = false;
      this.cachedIndexHash = 0;
    }

    try {
      this.activeClient = this.createClientFn(next);
    }
    catch (err) {
      this.lastErr = describeError(err);
      this.apiDown = true;
      this.isConnected = false;
      this.activeClient = null;
      this.signalSeq++;
      this.notifyChange();
      return null;
    }

    this.runBootstrap(this.epoch, this.activeClient);
    this.notifyChange();
    return next;
  }

  setActiveSession(sid: string | null): void {
    const normalized = sid && sid.length > 0 ? sid : null;
    if (this.activeSid === normalized)
      return;

    const prevSid = this.activeSid;
    this.closeActiveSessionStreams();

    if (prevSid !== null) {
      const hadOverlays = this.overlays.clearSession(prevSid);
      this.pendingInteractionsBySession.delete(prevSid);
      if (hadOverlays) {
        this.refreshSessionSnapshotInPlace(prevSid);
        this.signalSeq++;
      }
    }

    this.activeSid = normalized;

    if (normalized !== null && this.activeClient !== null && this.isConnected && !this.apiDown && !this.stopped)
      this.openActiveSessionStreams(this.epoch, this.activeClient, normalized);

    this.notifyChange();
  }

  // --- Async mutations / loads ---

  async ensureSessionSteps(sid: string, opts?: { full?: boolean }): Promise<HubStepLoadStatus> {
    const wantFull = opts?.full === true;
    const cached = this.sessionCaches.get(sid);

    if (cached && cached.loaded) {
      if (!wantFull || cached.startTurnOffset <= 0) {
        this.touchSessionLru(sid, cached);
        return 'ok';
      }
      if (this.backfillTooLargeSet.has(sid))
        return 'too-large';
    }

    const activeClient = this.activeClient;
    if (activeClient === null || this.stopped || this.apiDown)
      return 'transient';

    // Single-flight deduplication (upgrade partial -> full by superseding).
    const existingInFlight = this.ensureInFlight.get(sid);
    if (existingInFlight !== undefined) {
      if (!wantFull || existingInFlight.full)
        return await existingInFlight.promise;
      existingInFlight.abort();
      this.ensureInFlight.delete(sid);
      this.nextSessionGen(sid);
    }

    const epoch = this.epoch;
    const ac = new AbortController();
    this.activeAborts.add(ac);

    // Active session `full: true` backfill reuses Stream 2's cached `turns[]` without opening a redundant AttachSession.
    const canReuseActiveTurns = wantFull
      && sid === this.activeSid
      && cached !== undefined
      && cached.loaded
      && cached.startTurnOffset > 0;

    const run = canReuseActiveTurns
      ? this.backfillActiveSessionPrefix(epoch, activeClient, sid, ac)
      : this.fetchSessionViaShortStream(epoch, activeClient, sid, wantFull, ac);

    const entry: EnsureInFlightEntry = {
      full: wantFull,
      promise: run,
      abort: () => ac.abort(),
    };
    this.ensureInFlight.set(sid, entry);

    try {
      return await run;
    }
    finally {
      this.activeAborts.delete(ac);
      if (this.ensureInFlight.get(sid) === entry)
        this.ensureInFlight.delete(sid);
    }
  }

  async refreshModelCatalog(opts?: { force?: boolean }): Promise<GrokBuildModelCatalog | null> {
    const force = opts?.force === true;
    const at = this.timers.now();
    if (!force && this.catalog !== null && this.catalogFetchedAt !== null && at - this.catalogFetchedAt < this.modelCatalogTtlMs)
      return this.catalog;
    if (!force && this.catalogInFlight !== null)
      return await this.catalogInFlight;

    const activeClient = this.activeClient;
    if (activeClient === null || this.stopped)
      return null;

    const epoch = this.epoch;
    const ac = new AbortController();
    this.activeAborts.add(ac);

    const run = (async (): Promise<GrokBuildModelCatalog | null> => {
      try {
        const res = await activeClient.listModels({ refresh: force, signal: ac.signal });
        if (epoch !== this.epoch || this.stopped)
          return null;
        const built = buildGrokBuildModelCatalog(res, this.timers.now());
        this.catalog = built;
        this.catalogFetchedAt = this.timers.now();
        this.notifyChange();
        return built;
      }
      catch (err) {
        if (epoch === this.epoch && !this.stopped)
          this.lastErr = describeError(err);
        return null;
      }
      finally {
        this.activeAborts.delete(ac);
      }
    })();

    this.catalogInFlight = run;
    try {
      return await run;
    }
    finally {
      if (this.catalogInFlight === run)
        this.catalogInFlight = null;
    }
  }

  addOptimisticSession(session: GrokBuildSessionSummary): void {
    if (!session.sessionId)
      return;
    const sid = session.sessionId;
    this.sessionsById.set(sid, { ...session });
    this.optimisticSessionIds.add(sid);
    this.knownMissingSet.delete(sid);
    this.backgroundSweepTouched?.add(sid);
    this.recomputeIndexSignal();
    this.signalSeq++;
    this.notifyChange();
  }

  noteQueuedTurn(sid: string, turnId: string, text: string): void {
    if (!sid || !turnId)
      return;
    const list = this.queuedTurnsBySession.get(sid) ?? [];
    const existing = list.find(item => item.turnId === turnId);
    if (existing) {
      existing.text = text;
    }
    else {
      list.push({ turnId, text, queuedAtMs: this.timers.now(), seenInDaemonQueue: false });
      this.queuedTurnsBySession.set(sid, list);
    }
    this.signalSeq++;
    this.notifyChange();
  }

  // --- Sync snapshot getters ---

  connected(): boolean {
    return this.isConnected && !this.apiDown && this.liveDaemon !== null;
  }

  headsReady(): boolean {
    return this.isHeadsReady;
  }

  sessionsSnapshot(): GrokBuildSessionSummary[] {
    return Array.from(this.sessionsById.values());
  }

  sessionSnapshot(sid: string): GrokBuildSessionSnapshot | null {
    const entry = this.sessionCaches.get(sid);
    if (!entry || !entry.loaded)
      return null;
    return entry.snapshot;
  }

  pendingInteractions(sid: string): readonly GrokBuildPendingInteraction[] {
    return this.pendingInteractionsBySession.get(sid) ?? [];
  }

  getPendingInteraction(sid: string, interactionId: string): GrokBuildPendingInteraction | undefined {
    const list = this.pendingInteractionsBySession.get(sid);
    if (!list)
      return undefined;
    return list.find(item => item.interactionId === interactionId);
  }

  queuedTurns(sid: string): GrokBuildQueuedTurn[] {
    const summary = this.sessionsById.get(sid);
    const localList = this.queuedTurnsBySession.get(sid) ?? [];
    const localById = new Map(localList.map(q => [q.turnId, q]));
    const daemonIds = Array.isArray(summary?.queuedTurnIds) ? summary.queuedTurnIds : [];
    const runningId = summary?.runningTurnId;

    const out: GrokBuildQueuedTurn[] = [];
    const seen = new Set<string>();

    for (const id of daemonIds) {
      if (!id || id === runningId || seen.has(id))
        continue;
      seen.add(id);
      const local = localById.get(id);
      out.push({ turnId: id, text: local?.text ?? '', queuedAtMs: local?.queuedAtMs ?? 0 });
    }

    for (const local of localList) {
      if (seen.has(local.turnId) || local.turnId === runningId)
        continue;
      seen.add(local.turnId);
      out.push({ turnId: local.turnId, text: local.text, queuedAtMs: local.queuedAtMs });
    }

    return out;
  }

  activeSessionId(): string | null {
    return this.activeSid;
  }

  signal(): number {
    return this.signalSeq;
  }

  indexSignal(): number {
    return this.cachedIndexHash;
  }

  knownMissing(): ReadonlySet<string> {
    return this.knownMissingSet;
  }

  health(): GrokBuildHealth {
    if (this.liveDaemon === null || this.apiDown || this.activeClient === null) {
      return {
        ok: false,
        rootPath: join(this.lastKnownRootPath, OFFLINE_DIR),
        error: this.lastErr === null
          ? 'Grok Build daemon is not running'
          : `Grok Build daemon unavailable: ${this.lastErr}`,
      };
    }
    return { ok: true, rootPath: this.liveDaemon.rootPath };
  }

  hasEarlierTurns(sid: string): boolean {
    return this.turnsStartOffset(sid) > 0 && !this.backfillTooLargeSet.has(sid);
  }

  turnsStartOffset(sid: string): number {
    return this.sessionCaches.get(sid)?.startTurnOffset ?? 0;
  }

  isBackfillTooLarge(sid: string): boolean {
    return this.backfillTooLargeSet.has(sid);
  }

  client(): GrokBuildClientLike | null {
    return this.activeClient;
  }

  daemon(): GrokBuildDaemon | null {
    return this.liveDaemon;
  }

  lastError(): string | null {
    return this.lastErr;
  }

  catalogSnapshot(): GrokBuildModelCatalog | null {
    return this.catalog;
  }

  /**
   * Resolve the fallback `RequestedModel` for a brand-new or unset-model session:
   * 1. Grok Build Desktop's live persisted default (`molten/prefs.json`, falling back to `state.vscdb`), cached by TTL
   * 2. Most recently updated root session's `requestedModel`
   * 3. `null` (caller falls back to `catalog.defaultOptionId`)
   */
  defaultRequestedModel(): GrokBuildRequestedModel | null {
    this.refreshDesktopDefaultModel();
    if (this.desktopDefaultModelCache !== null)
      return this.desktopDefaultModelCache;

    let best: GrokBuildRequestedModel | null = null;
    let bestTs = -1;
    for (const s of this.sessionsById.values()) {
      if (isChildSession(s))
        continue;
      const req = s.requestedModel;
      if (!req || typeof req.modelId !== 'string' || req.modelId.trim().length === 0)
        continue;
      const ts = parseSessionTimestampMs(s.updatedAt ?? s.createdAt);
      if (best === null || ts > bestTs) {
        best = req;
        bestTs = ts;
      }
    }
    return best;
  }

  private refreshDesktopDefaultModel(): boolean {
    const now = this.timers.now();
    if (
      this.desktopDefaultModelFetchedAt !== null
      && now - this.desktopDefaultModelFetchedAt < this.desktopDefaultModelTtlMs
    ) {
      return false;
    }
    this.desktopDefaultModelFetchedAt = now;
    let next: GrokBuildRequestedModel | null = null;
    try {
      next = this.readDesktopDefaultModelFn();
    }
    catch {
      next = null;
    }
    const nextKey = next ? JSON.stringify(next) : '';
    const changed = nextKey !== this.desktopDefaultModelKey;
    this.desktopDefaultModelCache = next;
    this.desktopDefaultModelKey = nextKey;
    return changed;
  }

  modeOverride(sid: string): GrokModeId | undefined {
    return this.modeOverrides.get(sid);
  }

  setModeOverride(sid: string, modeId: GrokModeId | string | null | undefined): void {
    if (!sid)
      return;
    if (modeId === null || modeId === undefined) {
      if (this.modeOverrides.delete(sid))
        this.notifyChange();
      return;
    }
    const normalized = normalizeModeOverride(modeId);
    if (!normalized || this.modeOverrides.get(sid) === normalized)
      return;
    this.modeOverrides.set(sid, normalized);
    this.notifyChange();
  }

  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  // --- Internal bootstrap & stream orchestration ---

  private backoffDelay(attempt: number): number {
    const idx = Math.max(0, Math.min(attempt, this.reconnectBackoffMs.length - 1));
    return this.reconnectBackoffMs[idx];
  }

  private nextSessionGen(sid: string): number {
    const next = (this.sessionGens.get(sid) ?? 0) + 1;
    this.sessionGens.set(sid, next);
    return next;
  }

  private isDecodeInFlight(sid: string): boolean {
    const gen = this.decodeInFlightGen.get(sid);
    return gen !== undefined && gen === this.sessionGens.get(sid);
  }

  private observedPersistedTurnCount(sid: string): number | null {
    const cached = this.sessionCaches.get(sid)?.turnBlobIds.length;
    const known = this.knownTurnCountBySession.get(sid);
    if (cached === undefined && known === undefined)
      return null;
    return Math.max(cached ?? 0, known ?? 0);
  }

  private notifyChange(): void {
    for (const fn of Array.from(this.listeners)) {
      try {
        fn();
      }
      catch {
        // Isolate listener failures so stream state updates still complete.
      }
    }
  }

  private recordFailure(err: unknown): boolean {
    this.lastErr = describeError(err);
    this.consecutiveFailures++;
    if (err instanceof GrokBuildAuthError) {
      this.authFailed = true;
      this.authFailedAt = this.timers.now();
    }
    const becameOffline = this.authFailed
      || this.consecutiveFailures >= this.consecutiveFailuresBeforeOffline;
    if (becameOffline) {
      this.apiDown = true;
      this.isConnected = false;
    }
    return becameOffline;
  }

  private recordSuccess(reopenActive = true): void {
    const wasDown = this.apiDown || !this.isConnected;
    this.consecutiveFailures = 0;
    this.apiDown = false;
    this.authFailed = false;
    this.authFailedAt = null;
    this.authRecoveryInFlight = false;
    this.lastErr = null;
    if (this.liveDaemon !== null)
      this.isConnected = true;
    if (wasDown) {
      if (reopenActive && this.activeSid !== null && this.activeClient !== null && !this.stopped) {
        if (!this.attachStream?.isActive())
          this.openAttachStream(this.epoch, this.activeClient, this.activeSid);
        if (!this.interactionsStream?.isActive())
          this.openInteractionsStream(this.epoch, this.activeClient, this.activeSid);
      }
      this.notifyChange();
    }
  }

  private runBootstrap(epoch: number, client: GrokBuildClientLike): void {
    if (this.bootstrapRetryTimer !== null) {
      this.timers.clearTimeout(this.bootstrapRetryTimer);
      this.bootstrapRetryTimer = null;
    }
    this.bootstrapInFlight = true;
    const ac = new AbortController();
    this.activeAborts.add(ac);

    void (async () => {
      try {
        await client.getDaemonInfo({ signal: ac.signal });
      }
      catch (err) {
        this.activeAborts.delete(ac);
        if (epoch !== this.epoch || this.stopped)
          return;
        this.bootstrapInFlight = false;
        this.authRecoveryInFlight = false;
        const offline = this.recordFailure(err);
        if (offline)
          this.notifyChange();
        if (err instanceof GrokBuildAuthError)
          return;
        this.scheduleBootstrapRetry(epoch, client);
        return;
      }

      this.activeAborts.delete(ac);
      if (epoch !== this.epoch || this.stopped)
        return;

      this.bootstrapInFlight = false;
      this.bootstrapRetryAttempt = 0;
      this.recordSuccess(false);

      // Open Stream 1 (WatchSessions) concurrently with initial ListSessions deep sweep
      // so deltas occurring mid-sweep (including across transient sweep retries) are buffered
      // and merged before `pendingInitialSweep` clears and `headsReady` flips true.
      this.bufferedWatchEvents = [];
      this.pendingInitialSweep = true;
      this.openWatchSessionsStream(epoch, client);
      this.runInitialDeepSweep(epoch, client);

      if (this.activeSid !== null)
        this.openActiveSessionStreams(epoch, client, this.activeSid);
    })();
  }

  private scheduleBootstrapRetry(epoch: number, client: GrokBuildClientLike): void {
    if (this.bootstrapRetryTimer !== null) {
      this.timers.clearTimeout(this.bootstrapRetryTimer);
      this.bootstrapRetryTimer = null;
    }
    const delay = this.backoffDelay(this.bootstrapRetryAttempt++);
    this.bootstrapRetryTimer = this.timers.setTimeout(() => {
      this.bootstrapRetryTimer = null;
      if (epoch !== this.epoch || this.stopped || this.activeClient !== client)
        return;
      this.runBootstrap(epoch, client);
    }, delay);
  }

  private async deepListSessions(
    client: GrokBuildClientLike,
    signal: AbortSignal,
  ): Promise<DeepSweepResult> {
    const sessions = new Map<string, GrokBuildSessionSummary>();
    let rootCount = 0;
    let updatedBeforeMs: string | undefined;
    let updatedBeforeSessionId: string | undefined;
    let capped = false;

    for (let page = 0; page < this.deepListMaxPages; page++) {
      const batch = await client.listSessions({
        limit: this.deepListPageSize,
        ...(updatedBeforeMs !== undefined ? { updatedBeforeMs } : {}),
        ...(updatedBeforeSessionId !== undefined ? { updatedBeforeSessionId } : {}),
        includeChildren: true,
        signal,
      });

      let addedAny = false;
      for (const item of batch) {
        if (!item || typeof item.sessionId !== 'string' || item.sessionId.length === 0)
          continue;
        if (!sessions.has(item.sessionId)) {
          if (!isChildSession(item)) {
            if (rootCount >= this.deepListMaxRoots) {
              capped = true;
              continue;
            }
            rootCount++;
          }
          addedAny = true;
        }
        sessions.set(item.sessionId, item);
      }

      if (rootCount >= this.deepListMaxRoots) {
        capped = true;
        break;
      }
      if (batch.length < this.deepListPageSize) {
        capped = false;
        break;
      }
      if (page + 1 >= this.deepListMaxPages) {
        capped = true;
        break;
      }

      const last = batch[batch.length - 1];
      const lastMs = parseSessionTimestampMs(last?.updatedAt);
      const nextBeforeMs = lastMs > 0 ? String(lastMs) : undefined;
      const nextBeforeId = last?.sessionId;
      if (!addedAny || !nextBeforeId || (nextBeforeMs === updatedBeforeMs && nextBeforeId === updatedBeforeSessionId))
        break;

      updatedBeforeMs = nextBeforeMs;
      updatedBeforeSessionId = nextBeforeId;
    }

    return { sessions, capped };
  }

  private runInitialDeepSweep(epoch: number, client: GrokBuildClientLike): void {
    if (this.deepListTimer !== null) {
      this.timers.clearTimeout(this.deepListTimer);
      this.deepListTimer = null;
    }
    const ac = new AbortController();
    this.activeAborts.add(ac);
    this.pendingInitialSweep = true;

    void (async () => {
      let result: DeepSweepResult;
      try {
        result = await this.deepListSessions(client, ac.signal);
      }
      catch (err) {
        this.activeAborts.delete(ac);
        if (epoch !== this.epoch || this.stopped)
          return;
        const offline = this.recordFailure(err);
        if (offline)
          this.notifyChange();
        if (err instanceof GrokBuildAuthError) {
          this.closeStreamsOnly();
          return;
        }
        // Keep `pendingInitialSweep = true` during retry backoff so WatchSessions
        // deltas keep buffering until the sweep succeeds and reconciles cleanly.
        const delay = this.backoffDelay(this.bootstrapRetryAttempt++);
        this.deepListTimer = this.timers.setTimeout(() => {
          this.deepListTimer = null;
          if (epoch !== this.epoch || this.stopped || this.activeClient !== client || this.authFailed)
            return;
          this.runInitialDeepSweep(epoch, client);
        }, delay);
        return;
      }

      this.activeAborts.delete(ac);
      if (epoch !== this.epoch || this.stopped || this.authFailed)
        return;

      this.pendingInitialSweep = false;
      this.bootstrapRetryAttempt = 0;
      this.recordSuccess();

      // Merge swept entries into `sessionsById` and reconcile queued turns / mode & model overrides.
      // Only prune non-swept sessions when `!result.capped` so previously known sessions
      // beyond the 500-root cap (#501+) are never discarded.
      for (const [id, summary] of result.sessions) {
        const prev = this.sessionsById.get(id);
        this.sessionsById.set(id, summary);
        this.optimisticSessionIds.delete(id);
        this.knownMissingSet.delete(id);
        this.reconcileQueuedTurnsFromSummary(summary);
        this.reconcileModeOverride(id, prev?.mode, summary.mode);
        this.reconcileModelSelection(id, prev, summary);
      }

      if (!result.capped) {
        for (const existingId of Array.from(this.sessionsById.keys())) {
          if (result.sessions.has(existingId) || this.optimisticSessionIds.has(existingId))
            continue;
          this.sessionsById.delete(existingId);
        }
      }

      const buffered = this.bufferedWatchEvents;
      this.bufferedWatchEvents = [];
      for (const evt of buffered)
        this.applyWatchSessionsEvent(evt, true);

      this.isHeadsReady = true;
      this.recomputeIndexSignal();
      this.signalSeq++;
      this.notifyChange();

      this.scheduleNextBackgroundDeepSweep(epoch, client);
    })();
  }

  private scheduleNextBackgroundDeepSweep(epoch: number, client: GrokBuildClientLike): void {
    if (this.deepListTimer !== null) {
      this.timers.clearTimeout(this.deepListTimer);
      this.deepListTimer = null;
    }
    this.deepListTimer = this.timers.setTimeout(() => {
      this.deepListTimer = null;
      if (epoch !== this.epoch || this.stopped || this.activeClient !== client || !this.isConnected)
        return;
      this.runBackgroundDeepSweep(epoch, client);
    }, this.deepListCooldownMs);
  }

  private runBackgroundDeepSweep(epoch: number, client: GrokBuildClientLike): void {
    const ac = new AbortController();
    this.activeAborts.add(ac);
    const touchedDuringSweep = new Set<string>();
    this.backgroundSweepTouched = touchedDuringSweep;

    void (async () => {
      try {
        const result = await this.deepListSessions(client, ac.signal);
        this.activeAborts.delete(ac);
        if (this.backgroundSweepTouched === touchedDuringSweep)
          this.backgroundSweepTouched = null;
        if (epoch !== this.epoch || this.stopped)
          return;

        let changed = false;
        let stateMetadataChanged = false;
        for (const [id, summary] of result.sessions) {
          if (touchedDuringSweep.has(id))
            continue;
          const prev = this.sessionsById.get(id);
          this.sessionsById.set(id, summary);
          this.optimisticSessionIds.delete(id);
          this.knownMissingSet.delete(id);
          this.reconcileQueuedTurnsFromSummary(summary);
          const modeCleared = this.reconcileModeOverride(id, prev?.mode, summary.mode);
          const modelCleared = this.reconcileModelSelection(id, prev, summary);
          if (modeCleared || modelCleared || canonicalSessionModelKey(prev) !== canonicalSessionModelKey(summary))
            stateMetadataChanged = true;
          changed = true;
        }

        if (!result.capped) {
          for (const existingId of Array.from(this.sessionsById.keys())) {
            if (
              result.sessions.has(existingId)
              || touchedDuringSweep.has(existingId)
              || this.optimisticSessionIds.has(existingId)
            ) {
              continue;
            }
            this.sessionsById.delete(existingId);
            changed = true;
          }
        }

        if (changed) {
          const prevHash = this.cachedIndexHash;
          this.recomputeIndexSignal();
          if (this.cachedIndexHash !== prevHash || stateMetadataChanged) {
            this.signalSeq++;
            this.notifyChange();
          }
        }

        this.scheduleNextBackgroundDeepSweep(epoch, client);
      }
      catch {
        this.activeAborts.delete(ac);
        if (this.backgroundSweepTouched === touchedDuringSweep)
          this.backgroundSweepTouched = null;
        if (epoch !== this.epoch || this.stopped)
          return;
        this.scheduleNextBackgroundDeepSweep(epoch, client);
      }
    })();
  }

  // --- Streams 1, 2, 3 via ManagedStream ---

  private openWatchSessionsStream(epoch: number, client: GrokBuildClientLike): void {
    this.watchStream?.stop();
    const stream = new ManagedStream<GrokBuildWatchSessionsEvent>({
      timers: this.timers,
      open: handlers => client.watchSessions(handlers),
      onMessage: (event) => {
        if (epoch !== this.epoch || this.stopped)
          return;
        this.recordSuccess();
        if (!this.isHeadsReady || this.pendingInitialSweep) {
          if (this.bufferedWatchEvents.length < MAX_BUFFERED_WATCH_EVENTS)
            this.bufferedWatchEvents.push(event);
          return;
        }
        if (this.applyWatchSessionsEvent(event, false)) {
          this.recomputeIndexSignal();
          this.signalSeq++;
          this.notifyChange();
        }
      },
      onError: (err) => {
        if (epoch !== this.epoch || this.stopped)
          return true;
        const offline = this.recordFailure(err);
        if (err instanceof GrokBuildAuthError) {
          this.closeStreamsOnly();
          this.notifyChange();
          return true;
        }
        if (offline)
          this.notifyChange();
        return false;
      },
      canReconnect: () => epoch === this.epoch && !this.stopped && this.activeClient === client && !this.authFailed,
      backoffDelay: attempt => this.backoffDelay(attempt),
      watchdogTimeoutMs: this.watchKeepaliveTimeoutMs,
      onWatchdogTimeout: () => {
        if (epoch !== this.epoch || this.stopped)
          return;
        const offline = this.recordFailure(new GrokBuildTransientError('WatchSessions keepalive timed out'));
        if (offline)
          this.notifyChange();
      },
    });
    this.watchStream = stream;
    stream.start();
  }

  private openActiveSessionStreams(epoch: number, client: GrokBuildClientLike, sid: string): void {
    this.openAttachStream(epoch, client, sid);
    this.openInteractionsStream(epoch, client, sid);
  }

  private closeActiveSessionStreams(): void {
    this.attachStream?.stop();
    this.attachStream = null;
    this.interactionsStream?.stop();
    this.interactionsStream = null;
  }

  private openAttachStream(epoch: number, client: GrokBuildClientLike, sid: string): void {
    this.attachStream?.stop();
    const stream = new ManagedStream<GrokBuildAttachEvent>({
      timers: this.timers,
      open: handlers => client.attachSession(sid, handlers, { includeSavedConversationState: true }),
      onMessage: (event) => {
        if (epoch !== this.epoch || this.stopped || this.activeSid !== sid)
          return;
        this.handleAttachEvent(epoch, client, sid, event);
      },
      onError: (err) => {
        if (epoch !== this.epoch || this.stopped || this.activeSid !== sid)
          return true;
        if (err instanceof GrokBuildNotFoundError) {
          this.markSessionMissing(sid);
          return true;
        }
        if (err instanceof GrokBuildAuthError) {
          this.recordFailure(err);
          this.closeStreamsOnly();
          this.notifyChange();
          return true;
        }
        this.lastErr = describeError(err);
        return false;
      },
      onUnexpectedClose: () => {
        if (epoch !== this.epoch || this.stopped || this.activeSid !== sid)
          return;
        // Mark unsettled overlays settled + arm fallback so reconnected conversationState reconciles or expires them.
        if (this.overlays.settleAllForDisconnect(sid)) {
          this.refreshSessionSnapshotInPlace(sid);
          this.signalSeq++;
          this.notifyChange();
        }
      },
      canReconnect: () =>
        epoch === this.epoch
        && !this.stopped
        && this.activeSid === sid
        && this.activeClient === client
        && !this.apiDown
        && !this.authFailed,
      backoffDelay: attempt => this.backoffDelay(attempt),
    });
    this.attachStream = stream;
    stream.start();
  }

  /**
   * Stream 3 (`WatchSessionInteractions`) is the sole source of truth for
   * `pendingInteractions`. It has NO keepalive field in the proto schema, so
   * `watchdogTimeoutMs` is intentionally omitted.
   */
  private openInteractionsStream(epoch: number, client: GrokBuildClientLike, sid: string): void {
    this.interactionsStream?.stop();
    const stream = new ManagedStream<GrokBuildWatchInteractionsEvent>({
      timers: this.timers,
      open: handlers => client.watchSessionInteractions(sid, handlers),
      onMessage: (event) => {
        if (epoch !== this.epoch || this.stopped || this.activeSid !== sid)
          return;
        let nextList: GrokBuildPendingInteraction[] | undefined;
        if (event.snapshot !== undefined)
          nextList = Array.isArray(event.snapshot.interactions) ? [...event.snapshot.interactions] : [];
        else if (event.state !== undefined)
          nextList = Array.isArray(event.state.interactions) ? [...event.state.interactions] : [];

        if (nextList !== undefined) {
          this.pendingInteractionsBySession.set(sid, nextList);
          this.notifyChange();
        }
      },
      onError: (err) => {
        if (epoch !== this.epoch || this.stopped || this.activeSid !== sid)
          return true;
        if (err instanceof GrokBuildNotFoundError)
          return true;
        if (err instanceof GrokBuildAuthError) {
          this.recordFailure(err);
          this.closeStreamsOnly();
          this.notifyChange();
          return true;
        }
        this.lastErr = describeError(err);
        return false;
      },
      canReconnect: () =>
        epoch === this.epoch
        && !this.stopped
        && this.activeSid === sid
        && this.activeClient === client
        && !this.apiDown
        && !this.authFailed,
      backoffDelay: attempt => this.backoffDelay(attempt),
    });
    this.interactionsStream = stream;
    stream.start();
  }

  // --- WatchSessions merge & queued-turn reconciliation ---

  /**
   * Merge a `WatchSessions` event into `sessionsById`.
   * Reconnect snapshots (50 items) are strictly merge-only and NEVER prune #51-#500.
   */
  private applyWatchSessionsEvent(event: GrokBuildWatchSessionsEvent, isBufferedReplay: boolean): boolean {
    let changed = false;

    const snapshotSessions = event.snapshot?.sessions;
    if (Array.isArray(snapshotSessions)) {
      for (const s of snapshotSessions) {
        if (!s || typeof s.sessionId !== 'string' || s.sessionId.length === 0)
          continue;
        const prev = this.sessionsById.get(s.sessionId);
        if (isBufferedReplay) {
          if (prev && parseSessionTimestampMs(prev.updatedAt) > parseSessionTimestampMs(s.updatedAt))
            continue;
        }
        this.sessionsById.set(s.sessionId, s);
        this.optimisticSessionIds.delete(s.sessionId);
        this.knownMissingSet.delete(s.sessionId);
        this.reconcileQueuedTurnsFromSummary(s);
        this.reconcileModeOverride(s.sessionId, prev?.mode, s.mode);
        this.reconcileModelSelection(s.sessionId, prev, s);
        changed = true;
      }
    }

    for (const summary of [extractWatchSummary(event.added), extractWatchSummary(event.updated)]) {
      if (!summary)
        continue;
      const prev = this.sessionsById.get(summary.sessionId);
      this.sessionsById.set(summary.sessionId, summary);
      this.optimisticSessionIds.delete(summary.sessionId);
      this.knownMissingSet.delete(summary.sessionId);
      this.backgroundSweepTouched?.add(summary.sessionId);
      this.reconcileQueuedTurnsFromSummary(summary);
      this.reconcileModeOverride(summary.sessionId, prev?.mode, summary.mode);
      this.reconcileModelSelection(summary.sessionId, prev, summary);
      changed = true;
    }

    const deletedId = extractDeletedId(event.deleted);
    if (deletedId) {
      this.sessionsById.delete(deletedId);
      this.optimisticSessionIds.delete(deletedId);
      this.knownMissingSet.add(deletedId);
      this.backgroundSweepTouched?.add(deletedId);
      this.sessionCaches.delete(deletedId);
      this.knownTurnCountBySession.delete(deletedId);
      this.decodeInFlightGen.delete(deletedId);
      this.backfillTooLargeSet.delete(deletedId);
      this.pendingInteractionsBySession.delete(deletedId);
      this.queuedTurnsBySession.delete(deletedId);
      this.modeOverrides.delete(deletedId);
      this.modelSelections.clearSelection(deletedId);
      this.overlays.clearSession(deletedId);
      changed = true;
    }

    return changed;
  }

  private reconcileQueuedTurnsFromSummary(summary: GrokBuildSessionSummary): void {
    const sid = summary.sessionId;
    const localList = this.queuedTurnsBySession.get(sid);
    if (!localList || localList.length === 0)
      return;

    const daemonQueued = new Set(Array.isArray(summary.queuedTurnIds) ? summary.queuedTurnIds : []);
    const runningId = summary.runningTurnId;
    const notGenerating = grokSessionStatus(summary.status, false) !== 'generating';

    const kept: QueuedTurnRecord[] = [];
    for (const item of localList) {
      if (item.turnId === runningId)
        continue;
      if (daemonQueued.has(item.turnId)) {
        item.seenInDaemonQueue = true;
        kept.push(item);
        continue;
      }
      if (item.seenInDaemonQueue || notGenerating)
        continue;
      kept.push(item);
    }

    if (kept.length > 0)
      this.queuedTurnsBySession.set(sid, kept);
    else
      this.queuedTurnsBySession.delete(sid);
  }

  /**
   * Reconcile a Lifeline-local `modeOverride` against an incoming persisted mode:
   * - clear when the persisted mode now matches the override (our SendAction landed);
   * - clear when the persisted mode changed from `previousRawMode` (Desktop switched mode);
   * - keep when `previousRawMode` is undefined or unchanged and `incomingRawMode` does not
   *   match the override (e.g. initial attach or unchanged state before SendAction is sent).
   */
  private reconcileModeOverride(
    sid: string,
    previousRawMode: string | undefined,
    incomingRawMode: string | undefined,
  ): boolean {
    const override = this.modeOverrides.get(sid);
    if (override === undefined)
      return false;
    const incoming = normalizeModeOverride(incomingRawMode);
    if (incoming === undefined)
      return false;
    const previous = normalizeModeOverride(previousRawMode);
    if (incoming === override || (previous !== undefined && incoming !== previous)) {
      this.modeOverrides.delete(sid);
      return true;
    }
    return false;
  }

  /**
   * Reconcile a Lifeline-local sticky `modelSelections` entry against an incoming
   * daemon summary (`WatchSessions` / `ListSessions`):
   * - clear when the persisted model now matches the selection (our send landed);
   * - clear when a previously known session's persisted model changed (or transitioned
   *   from unset -> set, i.e. Desktop ran a turn with a model);
   * - keep when `previous` is undefined (initial hydration before send) or the
   *   persisted model is unchanged and does not match the selection.
   */
  private reconcileModelSelection(
    sid: string,
    previous: GrokBuildSessionSummary | undefined,
    incoming: GrokBuildSessionSummary,
  ): boolean {
    const selection = this.modelSelections.selectionFor(sid);
    if (selection === undefined)
      return false;
    const incomingKey = canonicalSessionModelKey(incoming);
    if (incomingKey === undefined)
      return false;
    if (doesSessionModelMatchSelection(incoming, selection, this.catalog)) {
      this.modelSelections.clearSelection(sid);
      return true;
    }
    if (previous === undefined)
      return false;
    const prevKey = canonicalSessionModelKey(previous);
    if (prevKey !== incomingKey) {
      this.modelSelections.clearSelection(sid);
      return true;
    }
    return false;
  }

  private removeQueuedTurn(sid: string, turnId: string | undefined): void {
    if (!turnId)
      return;
    const list = this.queuedTurnsBySession.get(sid);
    if (!list)
      return;
    const next = list.filter(item => item.turnId !== turnId);
    if (next.length === 0)
      this.queuedTurnsBySession.delete(sid);
    else if (next.length !== list.length)
      this.queuedTurnsBySession.set(sid, next);
  }

  // --- AttachSession event dispatch & atomic snapshot updates ---

  private handleAttachEvent(
    epoch: number,
    client: GrokBuildClientLike,
    sid: string,
    event: GrokBuildAttachEvent,
  ): void {
    if (event.conversationState)
      this.handleConversationState(epoch, client, sid, event.conversationState);

    if (event.turnStarted) {
      const turnId = this.overlays.handleTurnStarted(sid, event.turnStarted, this.observedPersistedTurnCount(sid));
      this.removeQueuedTurn(sid, turnId);
      this.refreshSessionSnapshotInPlace(sid);
      this.signalSeq++;
      this.notifyChange();
    }

    if (event.interactionUpdate) {
      const outcome = this.overlays.handleInteractionUpdate(
        sid,
        event.interactionUpdate,
        this.observedPersistedTurnCount(sid),
      );
      let structural = outcome.structural;
      if (outcome.routedModel) {
        const entry = this.sessionCaches.get(sid);
        if (entry && entry.routedModelDisplayName !== outcome.routedModel) {
          entry.routedModelDisplayName = outcome.routedModel;
          structural = true;
        }
      }
      if (outcome.flushPending)
        this.overlays.flushDeltaImmediate(sid, true);
      if (structural) {
        this.overlays.flushDeltaImmediate(sid, false);
        this.refreshSessionSnapshotInPlace(sid);
        this.signalSeq++;
        this.notifyChange();
      }
      else if (outcome.delta) {
        this.refreshSessionSnapshotInPlace(sid);
        this.overlays.scheduleDeltaNotify(sid);
      }
    }

    if (event.turnSettled) {
      const cached = this.sessionCaches.get(sid);
      const cachedDecodedUserIds = cached && cached.loaded ? decodedUserMessageIdsOf(cached.decodedTurns) : null;
      const res = this.overlays.handleTurnSettled(sid, event.turnSettled, (overlay) => {
        if (!cached || !cached.loaded || this.isDecodeInFlight(sid))
          return false;
        return cached.turnBlobIds.length > overlay.baseTurnCount
          || (overlay.userMessageId !== undefined && cachedDecodedUserIds?.has(overlay.userMessageId) === true);
      });
      this.removeQueuedTurn(sid, res.turnId);
      if (res.changed) {
        this.refreshSessionSnapshotInPlace(sid);
        this.signalSeq++;
        this.notifyChange();
      }
    }
  }

  private handleConversationState(
    epoch: number,
    client: GrokBuildClientLike,
    sid: string,
    state: GrokBuildConversationState,
  ): void {
    const turnBlobIds = Array.isArray(state.turns)
      ? state.turns.filter((id): id is string => typeof id === 'string' && id.length > 0)
      : [];
    // Record synchronously BEFORE awaiting `loadTurns` so live overlays starting mid-decode get accurate `baseTurnCount`.
    this.knownTurnCountBySession.set(sid, turnBlobIds.length);

    const existing = this.sessionCaches.get(sid);
    let targetStartOffset: number;
    if (existing && existing.loaded) {
      targetStartOffset = existing.startTurnOffset <= turnBlobIds.length
        ? existing.startTurnOffset
        : Math.max(0, turnBlobIds.length - this.initialTailTurns);
    }
    else {
      targetStartOffset = turnBlobIds.length > this.initialTailTurns
        ? turnBlobIds.length - this.initialTailTurns
        : 0;
    }

    if (turnBlobIds.length === 0) {
      this.nextSessionGen(sid);
      this.commitDecodedTurnsAtomically(sid, [], [], 0, state);
      return;
    }

    if (
      existing
      && existing.loaded
      && existing.startTurnOffset === targetStartOffset
      && sameStringArray(existing.turnBlobIds, turnBlobIds)
    ) {
      this.commitDecodedTurnsAtomically(sid, turnBlobIds, existing.decodedTurns, targetStartOffset, state);
      return;
    }

    const gen = this.nextSessionGen(sid);
    const sliceIds = turnBlobIds.slice(targetStartOffset);
    const ac = new AbortController();
    this.activeAborts.add(ac);
    this.decodeInFlightGen.set(sid, gen);

    void (async () => {
      try {
        const decodedTurns = await this.blobStore.loadTurns(client, sid, sliceIds, { signal: ac.signal });
        if (epoch !== this.epoch || this.sessionGens.get(sid) !== gen || this.stopped)
          return;
        // Never regress startTurnOffset if a concurrent full backfill finished while this tail decode was in flight.
        const latest = this.sessionCaches.get(sid);
        if (
          latest
          && latest.loaded
          && latest.startTurnOffset < targetStartOffset
          && sameStringArray(
            latest.turnBlobIds.slice(latest.startTurnOffset, targetStartOffset),
            turnBlobIds.slice(latest.startTurnOffset, targetStartOffset),
          )
        ) {
          const preservedPrefix = latest.decodedTurns.slice(0, targetStartOffset - latest.startTurnOffset);
          this.commitDecodedTurnsAtomically(
            sid,
            turnBlobIds,
            [...preservedPrefix, ...decodedTurns],
            latest.startTurnOffset,
            state,
          );
          return;
        }
        this.commitDecodedTurnsAtomically(sid, turnBlobIds, decodedTurns, targetStartOffset, state);
      }
      catch (err) {
        if (epoch !== this.epoch || this.sessionGens.get(sid) !== gen || this.stopped)
          return;
        if (err instanceof GrokBuildNotFoundError) {
          this.markSessionMissing(sid);
          return;
        }
        this.lastErr = describeError(err);
      }
      finally {
        this.activeAborts.delete(ac);
        if (this.decodeInFlightGen.get(sid) === gen)
          this.decodeInFlightGen.delete(sid);
      }
    })();
  }

  /**
   * Atomically write newly decoded turns AND drop settled overlays now covered by
   * the persisted `conversationState` in the exact same synchronous step.
   */
  private commitDecodedTurnsAtomically(
    sid: string,
    turnBlobIds: string[],
    decodedTurns: DecodedTurn[],
    startTurnOffset: number,
    state: GrokBuildConversationState,
  ): void {
    const existing = this.sessionCaches.get(sid);
    this.knownTurnCountBySession.set(sid, turnBlobIds.length);
    this.decodeInFlightGen.delete(sid);
    this.overlays.reconcilePersisted(sid, turnBlobIds.length, decodedUserMessageIdsOf(decodedTurns));

    if (startTurnOffset <= 0)
      this.backfillTooLargeSet.delete(sid);
    this.knownMissingSet.delete(sid);
    this.reconcileModeOverride(sid, existing?.mode, state.mode);

    const routedModelDisplayName = latestRoutedModelFromTurns(decodedTurns) ?? existing?.routedModelDisplayName;
    const mode = state.mode ?? existing?.mode;
    const todos = state.todos ?? existing?.todos;
    const subagentStates = state.subagentStates ?? existing?.subagentStates;

    const entryBase: Omit<SessionCacheEntry, 'snapshot'> = {
      loaded: true,
      turnBlobIds: [...turnBlobIds],
      decodedTurns,
      startTurnOffset,
      ...(mode !== undefined ? { mode } : {}),
      ...(todos !== undefined ? { todos } : {}),
      ...(subagentStates !== undefined ? { subagentStates } : {}),
      ...(routedModelDisplayName !== undefined ? { routedModelDisplayName } : {}),
      version: (existing?.version ?? 0) + 1,
    };
    const entry: SessionCacheEntry = {
      ...entryBase,
      snapshot: this.buildSnapshotFromEntry(sid, entryBase),
    };

    this.touchSessionLru(sid, entry);
    this.signalSeq++;
    this.notifyChange();
  }

  private buildSnapshotFromEntry(sid: string, entry: Omit<SessionCacheEntry, 'snapshot'>): GrokBuildSessionSnapshot {
    return {
      sessionId: sid,
      turns: entry.decodedTurns,
      overlays: this.overlays.snapshotOf(sid),
      totalTurnCount: entry.turnBlobIds.length,
      startTurnOffset: entry.startTurnOffset,
      backfillTooLarge: this.backfillTooLargeSet.has(sid),
      ...(entry.mode !== undefined ? { mode: entry.mode } : {}),
      ...(entry.todos !== undefined ? { todos: entry.todos } : {}),
      ...(entry.subagentStates !== undefined ? { subagentStates: entry.subagentStates } : {}),
      ...(entry.routedModelDisplayName !== undefined ? { routedModelDisplayName: entry.routedModelDisplayName } : {}),
      version: entry.version,
    };
  }

  private refreshSessionSnapshotInPlace(sid: string): void {
    const entry = this.sessionCaches.get(sid);
    if (!entry || !entry.loaded)
      return;
    entry.version++;
    entry.snapshot = this.buildSnapshotFromEntry(sid, entry);
  }

  // --- ensureSessionSteps helpers ---

  private async backfillActiveSessionPrefix(
    epoch: number,
    client: GrokBuildClientLike,
    sid: string,
    ac: AbortController,
  ): Promise<HubStepLoadStatus> {
    const initial = this.sessionCaches.get(sid);
    if (!initial || !initial.loaded || initial.startTurnOffset <= 0)
      return 'ok';

    const prefixCount = initial.startTurnOffset;
    const prefixBlobIds = initial.turnBlobIds.slice(0, prefixCount);

    try {
      const prefixTurns = await this.blobStore.loadTurns(client, sid, prefixBlobIds, { signal: ac.signal });
      if (epoch !== this.epoch || this.stopped)
        return 'transient';
      if (this.knownMissingSet.has(sid))
        return 'not-found';

      const current = this.sessionCaches.get(sid);
      if (!current || !current.loaded)
        return 'transient';

      let targetEntry: SessionCacheEntry;
      let combinedTurns: DecodedTurn[];

      if (
        current.startTurnOffset === prefixCount
        && current.turnBlobIds.length >= prefixCount
        && sameStringArray(current.turnBlobIds.slice(0, prefixCount), prefixBlobIds)
      ) {
        targetEntry = current;
        combinedTurns = [...prefixTurns, ...current.decodedTurns];
      }
      else {
        const expectedBlobIds = [...current.turnBlobIds];
        const fullTurns = await this.blobStore.loadTurns(client, sid, expectedBlobIds, { signal: ac.signal });
        if (epoch !== this.epoch || this.stopped)
          return 'transient';
        if (this.knownMissingSet.has(sid))
          return 'not-found';

        const latest = this.sessionCaches.get(sid);
        if (!latest || !latest.loaded)
          return 'transient';

        if (sameStringArray(latest.turnBlobIds, expectedBlobIds)) {
          targetEntry = latest;
          combinedTurns = fullTurns;
        }
        else if (
          latest.turnBlobIds.length > expectedBlobIds.length
          && latest.startTurnOffset <= expectedBlobIds.length
          && sameStringArray(latest.turnBlobIds.slice(0, expectedBlobIds.length), expectedBlobIds)
        ) {
          // Preserve turns appended onto `latest` while `fullTurns` was decoding.
          const tailOffsetInLatest = expectedBlobIds.length - latest.startTurnOffset;
          targetEntry = latest;
          combinedTurns = [...fullTurns, ...latest.decodedTurns.slice(tailOffsetInLatest)];
        }
        else {
          return 'transient';
        }
      }

      this.backfillTooLargeSet.delete(sid);
      targetEntry.decodedTurns = combinedTurns;
      targetEntry.startTurnOffset = 0;
      targetEntry.routedModelDisplayName = latestRoutedModelFromTurns(combinedTurns) ?? targetEntry.routedModelDisplayName;
      targetEntry.version++;
      targetEntry.snapshot = this.buildSnapshotFromEntry(sid, targetEntry);
      this.touchSessionLru(sid, targetEntry);
      this.signalSeq++;
      this.notifyChange();
      return 'ok';
    }
    catch (err) {
      if (epoch !== this.epoch || this.stopped)
        return 'transient';
      return this.handleEnsureError(sid, true, err);
    }
  }

  private async fetchSessionViaShortStream(
    epoch: number,
    client: GrokBuildClientLike,
    sid: string,
    wantFull: boolean,
    ac: AbortController,
  ): Promise<HubStepLoadStatus> {
    const gen = this.nextSessionGen(sid);
    let state: GrokBuildConversationState;

    try {
      state = await this.readFirstConversationState(client, sid, ac);
    }
    catch (err) {
      if (epoch !== this.epoch || this.sessionGens.get(sid) !== gen || this.stopped)
        return 'transient';
      return this.handleEnsureError(sid, wantFull, err);
    }

    if (epoch !== this.epoch || this.sessionGens.get(sid) !== gen || this.stopped)
      return 'transient';

    const turnBlobIds = Array.isArray(state.turns)
      ? state.turns.filter((id): id is string => typeof id === 'string' && id.length > 0)
      : [];
    const existing = this.sessionCaches.get(sid);

    let targetStartOffset: number;
    if (wantFull) {
      targetStartOffset = 0;
    }
    else if (existing && existing.loaded) {
      targetStartOffset = existing.startTurnOffset <= turnBlobIds.length
        ? existing.startTurnOffset
        : Math.max(0, turnBlobIds.length - this.initialTailTurns);
    }
    else {
      targetStartOffset = turnBlobIds.length > this.initialTailTurns
        ? turnBlobIds.length - this.initialTailTurns
        : 0;
    }

    if (turnBlobIds.length === 0) {
      this.commitDecodedTurnsAtomically(sid, [], [], 0, state);
      return 'ok';
    }

    try {
      const sliceIds = turnBlobIds.slice(targetStartOffset);
      const decodedTurns = await this.blobStore.loadTurns(client, sid, sliceIds, { signal: ac.signal });
      if (epoch !== this.epoch || this.sessionGens.get(sid) !== gen || this.stopped)
        return 'transient';
      this.commitDecodedTurnsAtomically(sid, turnBlobIds, decodedTurns, targetStartOffset, state);
      return 'ok';
    }
    catch (err) {
      if (epoch !== this.epoch || this.sessionGens.get(sid) !== gen || this.stopped)
        return 'transient';
      return this.handleEnsureError(sid, wantFull, err);
    }
  }

  private readFirstConversationState(
    client: GrokBuildClientLike,
    sid: string,
    ac: AbortController,
  ): Promise<GrokBuildConversationState> {
    return new Promise<GrokBuildConversationState>((resolve, reject) => {
      let settled = false;
      let streamHandle: StreamHandle | null = null;
      let timer: TimerHandle | null = null;

      const cleanup = (): void => {
        if (timer !== null) {
          this.timers.clearTimeout(timer);
          this.shortStreamTimers.delete(timer);
          timer = null;
        }
        ac.signal.removeEventListener('abort', onAbort);
      };

      const finishResolve = (state: GrokBuildConversationState): void => {
        if (settled)
          return;
        settled = true;
        cleanup();
        streamHandle?.close();
        resolve(state);
      };

      const finishReject = (err: Error): void => {
        if (settled)
          return;
        settled = true;
        cleanup();
        streamHandle?.close();
        reject(err);
      };

      function onAbort(): void {
        finishReject(new GrokBuildTransientError(`AttachSession short-stream aborted for ${sid}`));
      }

      if (ac.signal.aborted) {
        onAbort();
        return;
      }
      ac.signal.addEventListener('abort', onAbort, { once: true });

      timer = this.timers.setTimeout(() => {
        ac.abort();
        finishReject(new GrokBuildTransientError(
          `AttachSession short-stream timed out after ${this.shortStreamTimeoutMs}ms for ${sid}`,
          { code: 'deadline_exceeded' },
        ));
      }, this.shortStreamTimeoutMs);
      this.shortStreamTimers.add(timer);

      streamHandle = client.attachSession(
        sid,
        {
          onMessage: (event) => {
            if (settled)
              return;
            if (event.conversationState)
              finishResolve(event.conversationState);
          },
          onError: (err) => {
            finishReject(err);
          },
          onClose: () => {
            if (!settled)
              finishReject(new GrokBuildTransientError(`AttachSession short-stream closed before conversationState for ${sid}`));
          },
        },
        { includeSavedConversationState: true, signal: ac.signal },
      );
    });
  }

  private handleEnsureError(sid: string, wantFull: boolean, err: unknown): HubStepLoadStatus {
    if (err instanceof GrokBuildNotFoundError) {
      this.markSessionMissing(sid);
      return 'not-found';
    }
    if (err instanceof GrokBuildTooLargeError) {
      this.lastErr = describeError(err);
      if (wantFull && !this.backfillTooLargeSet.has(sid)) {
        this.backfillTooLargeSet.add(sid);
        this.refreshSessionSnapshotInPlace(sid);
        this.signalSeq++;
        this.notifyChange();
      }
      return 'too-large';
    }
    this.lastErr = describeError(err);
    return 'transient';
  }

  private markSessionMissing(sid: string): void {
    const added = !this.knownMissingSet.has(sid);
    this.knownMissingSet.add(sid);
    const evicted = this.sessionCaches.delete(sid);
    this.knownTurnCountBySession.delete(sid);
    this.decodeInFlightGen.delete(sid);
    this.backfillTooLargeSet.delete(sid);
    this.pendingInteractionsBySession.delete(sid);
    this.modeOverrides.delete(sid);
    this.modelSelections.clearSelection(sid);
    this.overlays.clearSession(sid);
    if (added || evicted) {
      this.signalSeq++;
      this.notifyChange();
    }
  }

  private touchSessionLru(sid: string, entry: SessionCacheEntry): void {
    this.sessionCaches.delete(sid);
    this.sessionCaches.set(sid, entry);
    while (this.sessionCaches.size > this.maxCachedSessions) {
      let evictId: string | undefined;
      for (const candidate of this.sessionCaches.keys()) {
        if (candidate !== sid && candidate !== this.activeSid) {
          evictId = candidate;
          break;
        }
      }
      if (evictId === undefined)
        break;
      this.sessionCaches.delete(evictId);
      this.knownTurnCountBySession.delete(evictId);
    }
  }

  private recomputeIndexSignal(): void {
    if (!this.isHeadsReady) {
      this.cachedIndexHash = 0;
      return;
    }
    const runningRoots = runningSubagentRoots(this.sessionsById.values());
    const rows: string[] = [];
    for (const s of this.sessionsById.values()) {
      if (isChildSession(s))
        continue;
      rows.push([
        s.sessionId,
        grokSessionTitle(s),
        grokSessionStatus(s.status, runningRoots.has(s.sessionId)),
        String(parseSessionTimestampMs(s.updatedAt)),
      ].join('\u0000'));
    }
    rows.sort();
    this.cachedIndexHash = stableHash(`ready\u0001${rows.join('\u0001')}`) || 1;
  }

  private closeStreamsOnly(): void {
    this.watchStream?.stop();
    this.watchStream = null;
    this.closeActiveSessionStreams();
    if (this.activeSid !== null && !this.stopped && this.overlays.settleAllForDisconnect(this.activeSid)) {
      this.refreshSessionSnapshotInPlace(this.activeSid);
      this.signalSeq++;
    }
    if (this.bootstrapRetryTimer !== null) {
      this.timers.clearTimeout(this.bootstrapRetryTimer);
      this.bootstrapRetryTimer = null;
    }
    if (this.deepListTimer !== null) {
      this.timers.clearTimeout(this.deepListTimer);
      this.deepListTimer = null;
    }
    this.pendingInitialSweep = false;
    this.bufferedWatchEvents = [];
  }

  private teardownConnectionResources(): void {
    this.closeStreamsOnly();

    for (const timer of this.shortStreamTimers)
      this.timers.clearTimeout(timer);
    this.shortStreamTimers.clear();

    for (const ac of Array.from(this.activeAborts))
      ac.abort();
    this.activeAborts.clear();
    this.ensureInFlight.clear();
    this.decodeInFlightGen.clear();
    this.bootstrapInFlight = false;
    this.backgroundSweepTouched = null;
    this.catalogInFlight = null;

    if (this.activeClient !== null) {
      const c = this.activeClient;
      this.activeClient = null;
      c.close();
    }
  }
}

const contexts = new Map<string, GrokBuildContext>();

/** Shared `GrokBuildContext` singleton keyed by `IdeKind` (zero hardcoded casts). */
export function getGrokBuildContext(kind?: IdeKind): GrokBuildContext {
  const key = kind ?? 'grok-build';
  let ctx = contexts.get(key);
  if (ctx === undefined) {
    ctx = new GrokBuildContext();
    contexts.set(key, ctx);
  }
  return ctx;
}
