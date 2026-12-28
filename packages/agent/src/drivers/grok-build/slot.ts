import type { IdeSlot } from '../../ide-slot.js';
import type {
  AgentStatus,
  ChatTab,
  ComposerQueueItem,
  ComposerQueueState,
  CursorState,
  CursorWindow,
} from '../../types.js';
import type { WindowBucket } from '../local-api/windows.js';
import type { LocalApiSlotOptions } from '../types.js';
import type { GrokBuildSessionSummary } from './client.js';
import type { GrokBuildContext, GrokBuildSessionSnapshot } from './context.js';
import { StateManager } from '../../state-manager.js';
import { emptyCursorState } from '../../types.js';
import { resolveHubInteraction } from '../local-api/interaction.js';
import {
  HUB_WINDOW_ID,
  HUB_WORKSPACE_PREFIX,
  resolveBucketTitles,
} from '../local-api/windows.js';
import {
  getGrokBuildContext,
  GROK_UNTITLED_SESSION_TITLE,
  grokSessionTitle,
  isChildSession,
  parseSessionTimestampMs,
} from './context.js';
import {
  GrokBuildExecutor,
  normalizeWorkspacePaths,
  workspaceWindowId,
} from './executor.js';
import { mapGrokInteractions, modeInfoFromAgentMode } from './map.js';
import { resolveSessionModelDisplay } from './model-catalog.js';

const GROK_BUILD_WINDOW_TITLE = 'Grok Build';
const BACKGROUND_LABEL_MAX_CHARS = 32;

export interface CreateGrokBuildSlotOptions extends LocalApiSlotOptions {
  /** Test hook: defaults to the shared `GrokBuildContext` for `kind`. */
  context?: GrokBuildContext;
  /** Test hook: injectable UUID generator passed to `GrokBuildExecutor`. */
  randomId?: () => string;
  /** Test hook: injectable clock passed to `GrokBuildExecutor`. */
  now?: () => number;
}

interface GroupedVirtualWindows {
  windows: CursorWindow[];
  activeWindowId: string;
  activeTabs: ChatTab[];
}

/**
 * Assemble one Grok Build local-API slot: `GrokBuildContext` streams ->
 * virtual workspace windows & `StateManager` -> `state:patch` + `GrokBuildExecutor`.
 *
 * Key invariants:
 * - Always calls `stateManager.updateWindows(windows, activeWindowId, { replaceEmptyTabs: true })`
 *   BEFORE `stateManager.onExtraction(state)`.
 * - `agentActivityText` is always `null`; `permission` is always `null`.
 * - `pauseLive()` pauses `runtime.pauseTicks()` ONLY and never closes daemon streams.
 * - `stop()` calls `context.stop()`.
 */
export function createGrokBuildSlot(opts: CreateGrokBuildSlotOptions): IdeSlot {
  const { kind, config, runtime, onPatch, onConnection } = opts;
  const context = opts.context ?? getGrokBuildContext(kind);
  const stateManager = new StateManager(config.debounceMs);

  const workspacePathsByWindowId = new Map<string, string[]>();
  const optimisticDraftIds = new Set<string>();

  let lastConnected = stateManager.getCurrentState().connected;
  let localActive: string | null = null;
  let stopped = false;
  let unsubscribeContext: (() => void) | null = null;

  let pushing = false;
  let dirty = false;
  let dirtyFlush = false;

  const resolveActive = (
    rootSessions: readonly GrokBuildSessionSummary[],
    runningChildrenByRoot: ReadonlyMap<string, GrokBuildSessionSummary[]>,
  ): string | null => {
    const missing = context.knownMissing();
    const knownRootIds = new Set(rootSessions.map(s => s.sessionId));
    const headsReady = context.headsReady();

    // Explicit user/command selection (switchTab / newChat) always wins unless
    // definitively missing — even for freshly created or historical (#501+) sessions.
    if (localActive !== null) {
      if (missing.has(localActive))
        localActive = null;
      else
        return localActive;
    }

    const runtimeActive = runtime?.getActiveSession() ?? null;
    if (runtimeActive !== null && !missing.has(runtimeActive) && (!headsReady || knownRootIds.has(runtimeActive)))
      return runtimeActive;

    const ctxActive = context.activeSessionId();
    if (ctxActive !== null && !missing.has(ctxActive) && (!headsReady || knownRootIds.has(ctxActive)))
      return ctxActive;

    return pickDefaultActive(rootSessions, runningChildrenByRoot, missing);
  };

  let pushState: (flushNow?: boolean) => void = () => {};

  const executor = new GrokBuildExecutor({
    context,
    runtime: runtime ?? undefined,
    getActive: () => {
      const all = context.sessionsSnapshot();
      const roots = sortedRootSessions(all, localActive);
      const runningByRoot = collectRunningChildrenByRoot(all);
      return resolveActive(roots, runningByRoot);
    },
    setActive: (id) => {
      localActive = id;
      context.setActiveSession(id);
      runtime?.setActiveSession(id);
    },
    resolveWorkspacePaths: windowId => workspacePathsByWindowId.get(windowId),
    onSessionCreated: (sessionId) => {
      optimisticDraftIds.add(sessionId);
      localActive = sessionId;
    },
    onImmediateFlush: () => {
      pushState(true);
    },
    randomId: opts.randomId,
    now: opts.now,
  });
  executor.setInteractionResolver(id => resolveHubInteraction(stateManager.getCurrentState(), id));

  const syncOnce = (flushNow: boolean): void => {
    const connected = context.connected();
    if (connected !== lastConnected) {
      lastConnected = connected;
      stateManager.onConnectionChanged(connected);
      if (connected && context.catalogSnapshot() === null)
        void context.refreshModelCatalog();
    }
    if (!connected)
      return;

    const allSessions = context.sessionsSnapshot();
    const runningChildrenByRoot = collectRunningChildrenByRoot(allSessions);
    const rootSessions = sortedRootSessions(allSessions, localActive);
    const active = resolveActive(rootSessions, runningChildrenByRoot);

    if (context.activeSessionId() !== active)
      context.setActiveSession(active);

    const activeSummary = active !== null ? allSessions.find(s => s.sessionId === active) : undefined;
    const activeSnapshot = active !== null ? context.sessionSnapshot(active) : null;

    pruneSettledDrafts(optimisticDraftIds, allSessions, id => context.sessionSnapshot(id));

    const grouped = buildVirtualWindows({
      rootSessions,
      active,
      runningChildrenByRoot,
      knownMissing: context.knownMissing(),
      optimisticDraftIds,
      snapshotOf: id => context.sessionSnapshot(id),
      workspacePathsByWindowId,
    });

    const pendingRaw = active !== null ? context.pendingInteractions(active) : [];
    if (active !== null && pendingRaw.length > 0)
      executor.rememberPendingInteractions(active, pendingRaw);
    const { approvals, questionnaire } = active !== null
      ? mapGrokInteractions(active, pendingRaw)
      : { approvals: [], questionnaire: null };

    const queued = active !== null ? context.queuedTurns(active) : [];
    const queueItems: ComposerQueueItem[] = queued.map(item => ({
      id: item.turnId,
      text: item.text,
    }));
    const composerQueue: ComposerQueueState = queueItems.length > 0
      ? { items: queueItems, queueLabel: `${queueItems.length} Queued` }
      : { items: [] };

    const rawMode = activeSnapshot?.mode ?? activeSummary?.mode;
    const overrideMode = active !== null ? context.modeOverride(active) : executor.pendingModeOverride();
    const mode = modeInfoFromAgentMode(rawMode, overrideMode);

    const modelSelection = active !== null
      ? context.modelSelections.selectionFor(active)
      : context.modelSelections.newSelection();
    const model = resolveSessionModelDisplay(
      activeSummary,
      context.catalogSnapshot(),
      modelSelection,
      activeSnapshot?.routedModelDisplayName,
      context.defaultRequestedModel(),
    );

    const state: CursorState = {
      ...emptyCursorState(),
      connected: true,
      agentStatus: deriveAgentStatus(active, activeSummary, activeSnapshot, approvals.length > 0 || questionnaire !== null),
      agentActivityText: null,
      agentActivityLive: false,
      agentActivitySource: 'none',
      pendingApprovals: approvals,
      questionnaire,
      composerQueue,
      inputAvailable: connected && questionnaire === null,
      chatTabs: grouped.activeTabs,
      activeComposerId: active ?? '',
      mode,
      permission: null,
      model,
      windows: [],
      activeWindowId: grouped.activeWindowId,
      contentSource: 'ok',
    };

    // StateManager owns `windows` and copies them over whatever `onExtraction` passes:
    // updateWindows MUST run first with `{ replaceEmptyTabs: true }`.
    stateManager.updateWindows(grouped.windows, grouped.activeWindowId, { replaceEmptyTabs: true });
    stateManager.onExtraction(state);
    if (flushNow)
      stateManager.flush();
  };

  pushState = (flushNow = false): void => {
    if (stopped)
      return;
    if (pushing) {
      dirty = true;
      if (flushNow)
        dirtyFlush = true;
      return;
    }
    pushing = true;
    try {
      while (true) {
        dirty = false;
        const shouldFlush = flushNow || dirtyFlush;
        dirtyFlush = false;
        flushNow = false;
        syncOnce(shouldFlush);
        if (!dirty || stopped)
          break;
      }
    }
    finally {
      pushing = false;
    }
  };

  stateManager.on('state:patch', (patch: Partial<CursorState>) => {
    if (typeof patch.activeComposerId === 'string')
      runtime?.setActiveSession(patch.activeComposerId || null);
    onPatch(patch);
  });
  if (onConnection !== undefined)
    stateManager.on('connection:changed', onConnection);

  return {
    kind,
    stateManager,
    executor,
    runtime,
    async start() {
      stopped = false;
      unsubscribeContext?.();
      unsubscribeContext = context.onChange(() => {
        pushState(false);
      });
      context.start();
      pushState(false);
    },
    async stop() {
      stopped = true;
      unsubscribeContext?.();
      unsubscribeContext = null;
      context.stop();
    },
    pauseLive() {
      // Pause ContentLiveRuntime ticks ONLY; never close daemon streams.
      runtime?.pauseTicks();
    },
    resumeLive() {
      runtime?.resumeTicks();
    },
    async waitUntilReady() {
      return context.connected() && context.client() !== null;
    },
    async refreshState() {
      if (context.connected() && context.catalogSnapshot() === null)
        void context.refreshModelCatalog();
      pushState(true);
    },
    async ensureSessionSteps(sessionId: string, stepOpts?: { full?: boolean }) {
      return await context.ensureSessionSteps(sessionId, stepOpts);
    },
  };
}

// --- Pure helpers ---

function isGrokRunningStatus(status: string | undefined): boolean {
  if (typeof status !== 'string')
    return false;
  const upper = status.trim().toUpperCase();
  return upper === 'RUNNING' || upper === 'AGENT_HOST_SESSION_STATUS_RUNNING';
}

function isGrokAwaitingInputStatus(status: string | undefined): boolean {
  if (typeof status !== 'string')
    return false;
  const upper = status.trim().toUpperCase();
  return upper === 'AWAITING_INPUT' || upper === 'AGENT_HOST_SESSION_STATUS_AWAITING_INPUT';
}

function safeCut(value: string, max: number): number {
  let cut = Math.max(0, Math.min(max, value.length));
  if (cut > 0 && cut < value.length) {
    const code = value.charCodeAt(cut - 1);
    if (code >= 0xD800 && code <= 0xDBFF)
      cut--;
  }
  return cut;
}

function formatBackgroundSubagentLabel(children: readonly GrokBuildSessionSummary[]): string | undefined {
  if (children.length === 0)
    return undefined;
  if (children.length > 1)
    return `${children.length} 个子 Agent 运行中`;
  const raw = typeof children[0].title === 'string' ? children[0].title.trim() : '';
  if (!raw)
    return '子 Agent 运行中';
  const label = raw.length > BACKGROUND_LABEL_MAX_CHARS
    ? `${raw.slice(0, safeCut(raw, BACKGROUND_LABEL_MAX_CHARS))}…`
    : raw;
  return `子 Agent 运行中 · ${label}`;
}

function collectRunningChildrenByRoot(
  sessions: readonly GrokBuildSessionSummary[],
): Map<string, GrokBuildSessionSummary[]> {
  const byId = new Map<string, GrokBuildSessionSummary>();
  for (const s of sessions)
    byId.set(s.sessionId, s);

  const byRoot = new Map<string, GrokBuildSessionSummary[]>();
  for (const s of sessions) {
    if (!isChildSession(s) || !isGrokRunningStatus(s.status))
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
    if (!rootId)
      continue;
    const list = byRoot.get(rootId);
    if (list === undefined)
      byRoot.set(rootId, [s]);
    else
      list.push(s);
  }

  for (const list of byRoot.values())
    list.sort((a, b) => a.sessionId.localeCompare(b.sessionId));

  return byRoot;
}

function sortedRootSessions(
  sessions: readonly GrokBuildSessionSummary[],
  explicitActive: string | null,
): GrokBuildSessionSummary[] {
  const roots = sessions.filter(s => !isChildSession(s) || s.sessionId === explicitActive);
  return roots.sort((a, b) => {
    const diff = parseSessionTimestampMs(b.updatedAt) - parseSessionTimestampMs(a.updatedAt);
    return diff !== 0 ? diff : a.sessionId.localeCompare(b.sessionId);
  });
}

function pickDefaultActive(
  rootSessions: readonly GrokBuildSessionSummary[],
  runningChildrenByRoot: ReadonlyMap<string, GrokBuildSessionSummary[]>,
  knownMissing: ReadonlySet<string>,
): string | null {
  for (const s of rootSessions) {
    if (knownMissing.has(s.sessionId))
      continue;
    if (isGrokRunningStatus(s.status) || isGrokAwaitingInputStatus(s.status))
      return s.sessionId;
  }
  for (const s of rootSessions) {
    if (knownMissing.has(s.sessionId))
      continue;
    if ((runningChildrenByRoot.get(s.sessionId)?.length ?? 0) > 0)
      return s.sessionId;
  }
  for (const s of rootSessions) {
    if (!knownMissing.has(s.sessionId))
      return s.sessionId;
  }
  return null;
}

function pruneSettledDrafts(
  optimisticDraftIds: Set<string>,
  sessions: readonly GrokBuildSessionSummary[],
  snapshotOf: (sid: string) => GrokBuildSessionSnapshot | null,
): void {
  if (optimisticDraftIds.size === 0)
    return;
  const byId = new Map(sessions.map(s => [s.sessionId, s]));
  for (const id of Array.from(optimisticDraftIds)) {
    const snap = snapshotOf(id);
    if (snap !== null && (snap.totalTurnCount > 0 || snap.overlays.length > 0)) {
      optimisticDraftIds.delete(id);
      continue;
    }
    const summary = byId.get(id);
    if (summary && (isGrokRunningStatus(summary.status) || isGrokAwaitingInputStatus(summary.status)))
      optimisticDraftIds.delete(id);
  }
}

function isTabDraft(
  id: string,
  isActive: boolean,
  ownActive: boolean,
  snapshot: GrokBuildSessionSnapshot | null,
  optimisticDraftIds: ReadonlySet<string>,
): boolean {
  if (!isActive)
    return false;
  if (snapshot !== null)
    return snapshot.totalTurnCount === 0 && snapshot.overlays.length === 0 && !ownActive;
  return optimisticDraftIds.has(id) && !ownActive;
}

function buildVirtualWindows(input: {
  rootSessions: readonly GrokBuildSessionSummary[];
  active: string | null;
  runningChildrenByRoot: ReadonlyMap<string, GrokBuildSessionSummary[]>;
  knownMissing: ReadonlySet<string>;
  optimisticDraftIds: ReadonlySet<string>;
  snapshotOf: (sid: string) => GrokBuildSessionSnapshot | null;
  workspacePathsByWindowId: Map<string, string[]>;
}): GroupedVirtualWindows {
  const {
    rootSessions,
    active,
    runningChildrenByRoot,
    knownMissing,
    optimisticDraftIds,
    snapshotOf,
    workspacePathsByWindowId,
  } = input;

  const buckets = new Map<string, WindowBucket>();
  const seenIds = new Set<string>();
  let activeWindowId: string | null = null;

  for (const s of rootSessions) {
    if (knownMissing.has(s.sessionId))
      continue;
    seenIds.add(s.sessionId);

    const normalizedPaths = normalizeWorkspacePaths(s.workspace?.workspacePaths);
    const primaryWorkspace = normalizedPaths[0];
    let windowId: string;
    let bucketHash: string | undefined;

    if (primaryWorkspace !== undefined) {
      windowId = workspaceWindowId(primaryWorkspace);
      bucketHash = windowId.slice(HUB_WORKSPACE_PREFIX.length);
      workspacePathsByWindowId.set(windowId, normalizedPaths);
    }
    else {
      windowId = HUB_WINDOW_ID;
    }

    let bucket = buckets.get(windowId);
    if (bucket === undefined) {
      bucket = {
        id: windowId,
        ...(bucketHash !== undefined ? { projectId: bucketHash } : {}),
        ...(primaryWorkspace !== undefined ? { workspacePath: primaryWorkspace } : {}),
        tabs: [],
      };
      buckets.set(windowId, bucket);
    }

    const ownRunning = isGrokRunningStatus(s.status);
    const ownAwaiting = isGrokAwaitingInputStatus(s.status);
    const runningChildren = runningChildrenByRoot.get(s.sessionId);
    const hasRunningSubagents = runningChildren !== undefined && runningChildren.length > 0;
    const backgroundRunning = !ownRunning && !ownAwaiting && hasRunningSubagents;
    const backgroundLabel = backgroundRunning ? formatBackgroundSubagentLabel(runningChildren) : undefined;
    const isActive = s.sessionId === active;
    const tabStatus = ownAwaiting
      ? 'waiting_approval'
      : (ownRunning || hasRunningSubagents)
          ? 'generating'
          : 'idle';

    bucket.tabs.push({
      composerId: s.sessionId,
      title: grokSessionTitle(s),
      isActive,
      status: tabStatus,
      selectorPath: '',
      windowId,
      isDraft: isTabDraft(s.sessionId, isActive, ownRunning || ownAwaiting, snapshotOf(s.sessionId), optimisticDraftIds),
      ...(backgroundRunning ? { backgroundRunning: true } : {}),
      ...(backgroundLabel !== undefined ? { backgroundLabel } : {}),
    });

    if (isActive)
      activeWindowId = windowId;
  }

  // Keep an explicitly switched session (e.g. historical #501 or pre-WatchSessions draft)
  // visible in chatTabs so pendingSwitch reconciles immediately on the web.
  if (active !== null && !seenIds.has(active) && !knownMissing.has(active)) {
    let hubBucket = buckets.get(HUB_WINDOW_ID);
    if (hubBucket === undefined) {
      hubBucket = { id: HUB_WINDOW_ID, tabs: [] };
      buckets.set(HUB_WINDOW_ID, hubBucket);
    }
    hubBucket.tabs.unshift({
      composerId: active,
      title: GROK_UNTITLED_SESSION_TITLE,
      isActive: true,
      status: 'idle',
      selectorPath: '',
      windowId: HUB_WINDOW_ID,
      isDraft: isTabDraft(active, true, false, snapshotOf(active), optimisticDraftIds),
    });
    activeWindowId = HUB_WINDOW_ID;
  }

  const allBuckets = [...buckets.values()];
  if (allBuckets.length === 0) {
    return {
      windows: [{
        id: HUB_WINDOW_ID,
        title: GROK_BUILD_WINDOW_TITLE,
        url: '',
        kind: 'project',
        chatTabs: [],
      }],
      activeWindowId: HUB_WINDOW_ID,
      activeTabs: [],
    };
  }

  const bucketList = [
    ...allBuckets.filter(b => b.id !== HUB_WINDOW_ID),
    ...allBuckets.filter(b => b.id === HUB_WINDOW_ID),
  ];
  const hasGroupedProject = bucketList.some(b => b.id !== HUB_WINDOW_ID);
  const titles = resolveBucketTitles(bucketList, hasGroupedProject, GROK_BUILD_WINDOW_TITLE);

  const windows: CursorWindow[] = bucketList.map(bucket => ({
    id: bucket.id,
    title: titles.get(bucket.id) ?? GROK_BUILD_WINDOW_TITLE,
    url: '',
    kind: 'project',
    ...(bucket.workspacePath !== undefined ? { workspacePath: bucket.workspacePath } : {}),
    chatTabs: bucket.tabs,
  }));

  const resolvedActiveWindowId = activeWindowId ?? windows[0]?.id ?? HUB_WINDOW_ID;
  const activeTabs = buckets.get(resolvedActiveWindowId)?.tabs ?? [];
  return {
    windows,
    activeWindowId: resolvedActiveWindowId,
    activeTabs,
  };
}

function deriveAgentStatus(
  active: string | null,
  summary: GrokBuildSessionSummary | undefined,
  snapshot: GrokBuildSessionSnapshot | null,
  hasPendingInteractiveCard: boolean,
): AgentStatus {
  if (hasPendingInteractiveCard)
    return 'waiting_approval';
  if (active === null)
    return 'idle';
  if (isGrokAwaitingInputStatus(summary?.status))
    return 'waiting_approval';

  const unsettled = snapshot?.overlays.filter(o => !o.settled) ?? [];
  const running = isGrokRunningStatus(summary?.status) || unsettled.length > 0;
  if (!running)
    return 'idle';

  const latest = unsettled.at(-1);
  if (latest) {
    if (latest.tools.some(t => t.status === 'loading'))
      return 'running_tool';
    if (latest.assistantText.trim().length > 0)
      return 'generating';
  }
  return 'thinking';
}
