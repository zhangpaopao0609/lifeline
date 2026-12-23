import type { HubInteraction } from '@lifeline/protocol';
import type { ContentLiveRuntime } from '../../content-runtime.js';
import type { IdeSlot } from '../../ide-slot.js';
import type { AgentConfig, CursorState, IdeKind } from '../../types.js';
import type { HubContext } from './context.js';
import { StateManager } from '../../state-manager.js';
import { getHubContext } from './context.js';
import { hubEndpointOf } from './discovery.js';
import { HubExecutor } from './executor.js';
import { HubPoller } from './poller.js';

/** How often the slot checks whether the Hub API is reachable. */
const CONNECTION_CHECK_MS = 5_000;
const MIN_HUB_POLL_INTERVAL_MS = 1_000;
const CONSECUTIVE_FAILURES_BEFORE_OFFLINE = 3;

export interface CreateHubSlotOptions {
  kind: IdeKind;
  config: AgentConfig;
  runtime: ContentLiveRuntime | null;
  onPatch: (patch: Partial<CursorState>) => void;
  onConnection?: (connected: boolean) => void;
  /** Test hook: default is the shared context of `kind`. */
  context?: HubContext;
  pollIntervalMs?: number;
  now?: () => number;
}

/**
 * The interaction a command names: a pending approval by its id. Action tokens
 * (`hub:allow` / `hub:deny`) are shared by every approval and are not ids, so
 * matching them here would answer whichever approval happens to be first.
 */
export function resolveHubInteraction(state: CursorState, id: string): HubInteraction | undefined {
  return state.pendingApprovals.find(entry => entry.id === id)?.interaction;
}

/**
 * Assemble one hub-API slot: poller -> StateManager -> patches, plus the
 * command executor. No CDP bridge, extractor or window monitor exists here;
 * the poller owns the synthetic Hub window and the slot only feeds it to
 * StateManager before an extraction (StateManager then preserves its own
 * window list over the state the poller emits).
 */
export function createHubSlot(opts: CreateHubSlotOptions): IdeSlot {
  const { kind, config, runtime, onPatch, onConnection } = opts;
  const context = opts.context ?? getHubContext(kind);
  const stateManager = new StateManager(config.debounceMs);

  let lastConnected = stateManager.getCurrentState().connected;
  let apiDown = false;
  let lastDaemonKey: string | null = null;
  let syncConnection: () => void = () => {};

  const poller = new HubPoller({
    context,
    runtime: runtime ?? { getActiveSession: () => null },
    pollIntervalMs: opts.pollIntervalMs ?? Math.max(config.pollIntervalMs, MIN_HUB_POLL_INTERVAL_MS),
    now: opts.now,
    onHeadsFailure: (error, failures) => {
      if (stateManager.getCurrentState().connected)
        stateManager.onExtractionFailure(error ?? 'Antigravity Hub poll failed');
      if (failures >= CONSECUTIVE_FAILURES_BEFORE_OFFLINE || context.lastErrorFatal?.() === true) {
        apiDown = true;
        syncConnection();
      }
    },
    onHeadsSuccess: () => {
      if (apiDown) {
        apiDown = false;
        syncConnection();
      }
    },
  });

  syncConnection = (): void => {
    const hasClient = context.client() !== null;
    const connected = hasClient && !apiDown && !(context.lastErrorFatal?.() === true);
    if (connected === lastConnected)
      return;
    lastConnected = connected;
    stateManager.onConnectionChanged(connected);
    poller.setConnected(connected);
  };
  const executor = new HubExecutor({
    context,
    runtime: runtime ?? undefined,
    getActive: () => poller.active(),
    setActive: (id) => {
      poller.setActive(id);
      if (id !== null) {
        poller.emitSwitchNow(id);
        stateManager.flush();
      }
    },
    getQuestionCount: (interaction) => {
      const q = stateManager.getCurrentState().questionnaire;
      const qi = q?.interaction;
      if (
        q
        && qi
        && qi.conversationId === interaction.conversationId
        && qi.trajectoryId === interaction.trajectoryId
        && qi.stepIndex === interaction.stepIndex
      ) {
        return q.questions.length;
      }
      return undefined;
    },
  });
  executor.setInteractionResolver(id => resolveHubInteraction(stateManager.getCurrentState(), id));

  stateManager.on('state:patch', (patch: Partial<CursorState>) => {
    // The poller prefers runtime.getActiveSession(): a session switch detected by
    // the poller must reach the runtime or the next tick falls back to the old id.
    if (typeof patch.activeComposerId === 'string')
      runtime?.setActiveSession(patch.activeComposerId || null);
    onPatch(patch);
  });
  if (onConnection !== undefined)
    stateManager.on('connection:changed', onConnection);

  let connectionTimer: ReturnType<typeof setInterval> | undefined;

  const checkConnection = (): void => {
    // Discovery is throttled by the shared context; running it first keeps the
    // client lookup on the same reachability check the console reports.
    const daemon = context.discover();
    let daemonKey: string | null = null;
    if (daemon !== null) {
      const endpoint = hubEndpointOf(daemon);
      daemonKey = `${daemon.pid}:${endpoint.scheme}:${endpoint.port}:${daemon.csrfToken}`;
    }
    if (daemonKey !== lastDaemonKey) {
      lastDaemonKey = daemonKey;
      // A newly discovered daemon gets a clean slate.
      if (daemonKey !== null)
        apiDown = false;
    }
    syncConnection();
  };

  return {
    kind,
    stateManager,
    executor,
    runtime,
    async start() {
      // Connection state first: the initial poll must not feed an extraction
      // before the slot knows whether the Hub is online.
      checkConnection();
      poller.start((state) => {
        stateManager.updateWindows(poller.windows(), poller.activeWindowId(), { replaceEmptyTabs: true });
        stateManager.onExtraction(state);
      });
      if (connectionTimer !== undefined)
        clearInterval(connectionTimer);
      connectionTimer = setInterval(checkConnection, CONNECTION_CHECK_MS);
      connectionTimer.unref();
    },
    async stop() {
      poller.stop();
      if (connectionTimer !== undefined) {
        clearInterval(connectionTimer);
        connectionTimer = undefined;
      }
    },
    pauseLive() {
      poller.pause();
      runtime?.pauseTicks();
    },
    resumeLive() {
      poller.resume();
      runtime?.resumeTicks();
    },
    async waitUntilReady() {
      // No active session needed: send creates one when the Hub is reachable.
      return context.client() !== null && !apiDown && !(context.lastErrorFatal?.() === true);
    },
    async refreshState() {
      await poller.pollOnce(undefined, { force: true });
      stateManager.flush();
    },
    async ensureSessionSteps(sessionId: string, stepOpts?: { full?: boolean }) {
      const loaded = await context.refreshSteps(
        sessionId,
        stepOpts?.full === true ? { full: true } : { tail: true },
      );
      if (loaded !== null)
        return 'ok';
      const err = context.lastStepError?.(sessionId);
      if (err)
        return err.kind;
      if (context.knownMissing().has(sessionId))
        return 'not-found';
      return 'transient';
    },
  };
}
