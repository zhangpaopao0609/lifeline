import type { IdeKind } from '@lifeline/protocol';
import type { HubConversation, HubStep, HubTrajectorySummary, HubTransport } from './client.js';
import type { HubDaemon } from './discovery.js';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  createHttpsTransport,
  HubAuthError,
  HubCertError,
  HubClient,
  HubNotFoundError,
  HubTooLargeError,
} from './client.js';
import { discoverAntigravityHub } from './discovery.js';

/** The conversation page and trajectory summaries the Hub poller refreshes together. */
export interface HubHeads {
  conversations: HubConversation[];
  summaries: Record<string, HubTrajectorySummary>;
}

export interface HubHealth {
  ok: boolean;
  rootPath: string;
  error?: string;
}

export type HubStepErrorKind = 'not-found' | 'too-large' | 'transient';

export interface HubStepError {
  kind: HubStepErrorKind;
  message: string;
}

/**
 * The bridge between the async Hub API and the sync `ContentSource` interface.
 *
 * Only `HubPoller` / `HubExecutor` call the `refresh*` and `invalidate`
 * functions; the source only reads the sync snapshots. No HTTP ever happens in
 * a snapshot getter, so `readIndex` / `projectSession` stay synchronous.
 */
export interface HubContext {
  // async: only HubPoller / HubExecutor write
  refreshHeads: (opts?: { force?: boolean }) => Promise<HubHeads | null>;
  refreshSteps: (cid: string, opts?: { tail?: boolean }) => Promise<HubStep[] | null>;
  invalidate: (cid?: string) => void;
  /** A GetConversation 404 is authoritative: record it and evict that conversation's steps. */
  markMissing: (cid: string) => void;

  // sync: only ContentSource reads
  headsSnapshot: () => HubHeads | null;
  stepsSnapshot: (cid: string) => HubStep[] | null;
  signal: () => number;
  knownMissing: () => ReadonlySet<string>;
  health: () => HubHealth;

  /** Diagnostic metadata for error differentiation and slot connectivity. */
  lastStepError?: (cid: string) => HubStepError | null;
  lastError?: () => string | null;
  lastErrorFatal?: () => boolean;

  discover: () => HubDaemon | null;
  client: () => HubClient | null;
}

export interface CreateHubContextOptions {
  discover?: () => HubDaemon | null;
  transport?: HubTransport | (() => HubTransport);
  now?: () => number;
  headsTtlMs?: number;
  stepsTtlMs?: number;
  maxCachedConversations?: number;
}

/** Discovery is a filesystem scan shared by every Hub caller; keep it off the tick path. */
const DISCOVER_THROTTLE_MS = 5_000;
const DEFAULT_HEADS_TTL_MS = 1_000;
const DEFAULT_STEPS_TTL_MS = 500;
const DEFAULT_MAX_CACHED_CONVERSATIONS = 8;
/** Steps update in place (`WAITING → DONE`), so every tail read overlaps the last 20. */
const TAIL_OVERLAP = 20;

const DAEMON_DIR = join(homedir(), '.gemini', 'antigravity', 'daemon');
const OFFLINE_ROOT = join(DAEMON_DIR, '__offline__');

const contexts = new Map<IdeKind, HubContext>();

/** One shared runtime per IDE kind: one discovery loop, one client, one step cache. */
export function getHubContext(kind: IdeKind): HubContext {
  let context = contexts.get(kind);
  if (context === undefined) {
    context = createHubContext();
    contexts.set(kind, context);
  }
  return context;
}

export function createHubContext(opts: CreateHubContextOptions = {}): HubContext {
  const discoverFn = opts.discover ?? discoverAntigravityHub;
  const nowFn = opts.now ?? Date.now;
  const headsTtlMs = opts.headsTtlMs ?? DEFAULT_HEADS_TTL_MS;
  const stepsTtlMs = opts.stepsTtlMs ?? DEFAULT_STEPS_TTL_MS;
  const maxCachedConversations = Math.max(1, opts.maxCachedConversations ?? DEFAULT_MAX_CACHED_CONVERSATIONS);
  const transportOption = opts.transport;
  // A factory, not a singleton: a new Hub process has a new self-signed
  // certificate, so every rebuilt client gets a transport that can re-learn the pin.
  const transportFactory: () => HubTransport = typeof transportOption === 'function'
    ? transportOption
    : () => transportOption ?? createHttpsTransport();

  /** Last daemon identity seen, kept while offline so a returning Hub does not wipe the cache. */
  let knownDaemon: HubDaemon | null = null;
  let liveDaemon: HubDaemon | null = null;
  let lastDiscoverAt: number | null = null;
  let hubClient: HubClient | null = null;
  /** Set when TLS cert pinning failed on this exact daemon identity (do not silently re-pin it). */
  let certRejectedDaemon: HubDaemon | null = null;

  let heads: HubHeads | null = null;
  let headsFingerprint = '';
  let headsFetchedAt: number | null = null;
  let headsInFlight: Promise<HubHeads | null> | null = null;
  let headsResetToken = 0;
  let headsRunSeq = 0;
  let headsMinAcceptedRun = 0;

  const steps = new Map<string, HubStep[]>();
  const stepFingerprints = new Map<string, Map<number, string>>();
  const stepsFetchedAt = new Map<string, number>();
  const stepsInFlight = new Map<string, Promise<HubStep[] | null>>();
  const stepGenerations = new Map<string, number>();
  const stepErrors = new Map<string, HubStepError>();
  const missing = new Set<string>();
  let stepsResetToken = 0;

  let signal = 0;
  let lastFailure: string | null = null;
  let lastFailureFatal = false;

  function discover(): HubDaemon | null {
    const at = nowFn();
    if (lastDiscoverAt !== null && at - lastDiscoverAt < DISCOVER_THROTTLE_MS)
      return liveDaemon;
    lastDiscoverAt = at;
    liveDaemon = scan();
    applyDaemon(liveDaemon);
    return liveDaemon;
  }

  /** Immediate discovery for `HubClient`'s 401/403 or ECONNREFUSED retry: a throttled daemon may be stale. */
  function refreshDiscovery(callerClient?: HubClient): HubDaemon | null {
    lastDiscoverAt = nowFn();
    liveDaemon = scan();
    applyDaemon(liveDaemon, callerClient);
    return liveDaemon;
  }

  function scan(): HubDaemon | null {
    try {
      return discoverFn();
    }
    catch (err) {
      recordFailure(err);
      return null;
    }
  }

  function dropClient(): void {
    if (hubClient !== null) {
      hubClient.close();
      hubClient = null;
    }
  }

  function applyDaemon(next: HubDaemon | null, callerClient?: HubClient): void {
    if (next === null) {
      // Offline is not an identity change: keep the snapshots so the source can
      // still report cached heads while the index reporter waits for the Hub.
      dropClient();
      return;
    }
    if (knownDaemon !== null && sameDaemon(knownDaemon, next))
      return;
    knownDaemon = next;
    certRejectedDaemon = null;
    lastFailure = null;
    lastFailureFatal = false;
    const fromActiveClient = callerClient !== undefined && callerClient === hubClient;
    if (!fromActiveClient)
      dropClient();
    resetSnapshots(fromActiveClient);
  }

  function resetSnapshots(preserveInFlightClient: boolean): void {
    const hadState = heads !== null || steps.size > 0 || missing.size > 0;

    heads = null;
    headsFingerprint = '';
    headsFetchedAt = null;
    if (!preserveInFlightClient) {
      headsInFlight = null;
      headsResetToken++;
    }

    steps.clear();
    stepFingerprints.clear();
    stepsFetchedAt.clear();
    stepErrors.clear();
    if (!preserveInFlightClient) {
      stepsInFlight.clear();
      stepGenerations.clear();
      stepsResetToken++;
    }

    missing.clear();

    // The first discovery of a daemon has nothing to clear and must not move the
    // signal: the poller's first snapshot is signal 1.
    if (hadState)
      signal++;
  }

  function client(): HubClient | null {
    const daemon = discover();
    if (daemon === null) {
      dropClient();
      return null;
    }
    if (certRejectedDaemon !== null && sameDaemon(certRejectedDaemon, daemon)) {
      dropClient();
      return null;
    }
    if (hubClient !== null)
      return hubClient;
    try {
      const created: HubClient = new HubClient({
        daemon,
        transport: transportFactory,
        onRediscover: () => refreshDiscovery(created),
      });
      hubClient = created;
    }
    catch (err) {
      recordFailure(err);
      hubClient = null;
    }
    return hubClient;
  }

  function handleCertFailure(daemonAtCall: HubDaemon): void {
    // Re-scan immediately: if the Hub restarted with a new pid/port/csrf,
    // `applyDaemon` will reset snapshots and drop the rejected client cleanly.
    // If the same daemon identity changed its cert unexpectedly, refuse it
    // until a genuinely new daemon appears.
    const rescanned = refreshDiscovery();
    if (rescanned !== null && sameDaemon(daemonAtCall, rescanned)) {
      certRejectedDaemon = daemonAtCall;
      dropClient();
    }
  }

  async function refreshHeads(refreshOpts?: { force?: boolean }): Promise<HubHeads | null> {
    const force = refreshOpts?.force === true;
    const at = nowFn();
    if (!force && heads !== null && headsFetchedAt !== null && at - headsFetchedAt < headsTtlMs)
      return heads;
    if (!force && headsInFlight !== null)
      return headsInFlight;

    const activeClient = client();
    if (activeClient === null)
      return null;

    const resetToken = headsResetToken;
    const runId = ++headsRunSeq;
    if (force)
      headsMinAcceptedRun = runId;
    const daemonBefore = activeClient.currentDaemon();

    const run = (async (): Promise<HubHeads | null> => {
      try {
        const page = await activeClient.listConversations();
        const daemonMid = activeClient.currentDaemon();
        const trajectories = await activeClient.getAllTrajectories();
        const daemonAfter = activeClient.currentDaemon();
        const finalPage = sameDaemon(daemonMid, daemonAfter)
          ? page
          : await activeClient.listConversations();

        if (
          activeClient !== hubClient
          || knownDaemon === null
          || !sameDaemon(activeClient.currentDaemon(), knownDaemon)
          || resetToken !== headsResetToken
          || runId < headsMinAcceptedRun
        ) {
          return null;
        }

        const next: HubHeads = {
          conversations: finalPage.conversations,
          summaries: trajectories.trajectorySummaries,
        };
        const fingerprint = fingerprintHeads(next);

        headsFetchedAt = nowFn();
        lastFailure = null;
        lastFailureFatal = false;

        // A head reappearing is a state change even when the rest of heads is
        // byte-identical: the runtime must re-read `hasSession`.
        let missingCleared = false;
        for (const conversation of next.conversations) {
          if (missing.delete(conversation.id))
            missingCleared = true;
        }
        for (const id of Object.keys(next.summaries)) {
          if (missing.delete(id))
            missingCleared = true;
        }

        const contentChanged = heads === null || fingerprint !== headsFingerprint;
        if (contentChanged) {
          heads = next;
          headsFingerprint = fingerprint;
        }
        if (contentChanged || missingCleared)
          signal++;

        return heads;
      }
      catch (err) {
        if (err instanceof HubCertError)
          handleCertFailure(daemonBefore);
        if (activeClient === hubClient || err instanceof HubCertError || err instanceof HubAuthError) {
          if (resetToken === headsResetToken || err instanceof HubCertError || err instanceof HubAuthError)
            recordFailure(err);
        }
        // A failed refresh must never blank a usable snapshot.
        return null;
      }
    })();

    headsInFlight = run;
    try {
      return await run;
    }
    finally {
      if (headsInFlight === run)
        headsInFlight = null;
    }
  }

  async function refreshSteps(cid: string, refreshOpts?: { tail?: boolean }): Promise<HubStep[] | null> {
    const at = nowFn();
    const cached = steps.get(cid);
    const fetchedAt = stepsFetchedAt.get(cid);
    if (cached !== undefined && fetchedAt !== undefined && at - fetchedAt < stepsTtlMs) {
      touchLru(cid, cached);
      return cached;
    }

    const inFlight = stepsInFlight.get(cid);
    if (inFlight !== undefined)
      return inFlight;

    const activeClient = client();
    if (activeClient === null)
      return null;

    const resetToken = stepsResetToken;
    const generation = stepGenerations.get(cid) ?? 0;
    const run = loadSteps(activeClient, cid, refreshOpts?.tail === true, resetToken, generation);
    stepsInFlight.set(cid, run);
    try {
      return await run;
    }
    finally {
      if (stepsInFlight.get(cid) === run)
        stepsInFlight.delete(cid);
    }
  }

  function isStepsCallStillCurrent(
    activeClient: HubClient,
    cid: string,
    resetToken: number,
    generation: number,
  ): boolean {
    return activeClient === hubClient
      && knownDaemon !== null
      && sameDaemon(activeClient.currentDaemon(), knownDaemon)
      && resetToken === stepsResetToken
      && (stepGenerations.get(cid) ?? 0) === generation;
  }

  async function loadSteps(
    activeClient: HubClient,
    cid: string,
    tail: boolean,
    resetToken: number,
    generation: number,
  ): Promise<HubStep[] | null> {
    const previous = steps.get(cid) ?? null;
    const previousCount = previous?.length ?? 0;
    const summaryCount = heads?.summaries[cid]?.stepCount;
    // The Hub prunes old steps; a smaller summary is the only cheap signal before the read.
    const shrankBySummary = typeof summaryCount === 'number' && summaryCount < previousCount;

    let offset = tail && previous !== null ? Math.max(0, previousCount - TAIL_OVERLAP) : 0;
    if (shrankBySummary)
      offset = 0;

    const daemonBefore = activeClient.currentDaemon();

    try {
      let fetched = await activeClient.getSteps(cid, offset);
      const daemonChanged = !sameDaemon(daemonBefore, activeClient.currentDaemon());
      // Re-read from 0 if the Hub switched daemons mid-call, or if the trajectory
      // shrank (either empty tail or fewer total steps than cached) so stale tail
      // indices cannot survive as ghosts.
      if (offset > 0 && (daemonChanged || (previousCount > 0 && offset + fetched.length < previousCount))) {
        offset = 0;
        fetched = await activeClient.getSteps(cid, 0);
      }
      if (!isStepsCallStillCurrent(activeClient, cid, resetToken, generation))
        return null;
      const effectivePrevious = sameDaemon(daemonBefore, activeClient.currentDaemon()) ? previous : null;
      stepErrors.delete(cid);
      lastFailure = null;
      lastFailureFatal = false;
      return applySteps(cid, fetched, offset, effectivePrevious);
    }
    catch (err) {
      if (err instanceof HubCertError)
        handleCertFailure(daemonBefore);
      // A response from a superseded epoch/generation (Hub restart, invalidate)
      // must not mark a conversation missing or evict the current cache.
      if (!isStepsCallStillCurrent(activeClient, cid, resetToken, generation)) {
        if (err instanceof HubCertError || err instanceof HubAuthError)
          recordFailure(err);
        return null;
      }
      if (err instanceof HubNotFoundError) {
        // A conversation listed in `heads.conversations` may legitimately have no
        // materialized trajectory yet (draft/unloaded). Confirm with GetConversation
        // before marking it missing so we do not oscillate between 404 and heads.
        if (isConversationListedInHeads(heads, cid)) {
          try {
            const existing = await activeClient.getConversation(cid);
            if (!isStepsCallStillCurrent(activeClient, cid, resetToken, generation))
              return null;
            if (existing !== null) {
              stepErrors.delete(cid);
              const effectivePrevious = sameDaemon(daemonBefore, activeClient.currentDaemon()) ? previous : null;
              return applySteps(cid, [], 0, effectivePrevious);
            }
          }
          catch (verifyErr) {
            if (!isStepsCallStillCurrent(activeClient, cid, resetToken, generation))
              return null;
            stepErrors.set(cid, { kind: 'transient', message: describeFailure(verifyErr) });
            recordFailure(verifyErr);
            return null;
          }
        }
        const added = !missing.has(cid);
        missing.add(cid);
        stepErrors.set(cid, { kind: 'not-found', message: describeFailure(err) });
        const evicted = steps.delete(cid);
        stepFingerprints.delete(cid);
        stepsFetchedAt.delete(cid);
        if (added || evicted)
          signal++;
        return null;
      }
      if (err instanceof HubTooLargeError) {
        stepErrors.set(cid, { kind: 'too-large', message: describeFailure(err) });
        recordFailure(err);
        return null;
      }
      stepErrors.set(cid, { kind: 'transient', message: describeFailure(err) });
      recordFailure(err);
      return null;
    }
  }

  function touchLru(cid: string, value: HubStep[]): void {
    steps.delete(cid);
    steps.set(cid, value);
    while (steps.size > maxCachedConversations) {
      const oldest = steps.keys().next().value;
      if (oldest === undefined || oldest === cid)
        break;
      steps.delete(oldest);
      stepFingerprints.delete(oldest);
      stepsFetchedAt.delete(oldest);
    }
  }

  function applySteps(cid: string, fetched: HubStep[], offset: number, previous: HubStep[] | null): HubStep[] {
    const prior = new Map<number, HubStep>();
    const priorFingerprints = stepFingerprints.get(cid) ?? new Map<number, string>();
    if (previous !== null) {
      for (const step of previous) {
        if (step.idx !== undefined)
          prior.set(step.idx, step);
      }
    }

    const byIndex = new Map<number, HubStep>(offset > 0 ? prior : undefined);
    const fingerprints = offset > 0 ? new Map(priorFingerprints) : new Map<number, string>();
    let changed = previous === null;

    for (const { step, idx } of assignIndices(fetched, offset, cid)) {
      const stamped: HubStep = { ...step, idx };
      const fingerprint = fingerprintStep(stamped);
      const existed = offset > 0 ? byIndex.has(idx) : prior.has(idx);
      const before = offset > 0 ? fingerprints.get(idx) : priorFingerprints.get(idx);
      if (!existed || before !== fingerprint)
        changed = true;
      byIndex.set(idx, stamped);
      fingerprints.set(idx, fingerprint);
    }

    if (offset === 0 && previous !== null && prior.size !== byIndex.size)
      changed = true;

    // Clearing `knownMissing` flips `hasSession`; that is observable state even
    // when the steps themselves did not change.
    const missingCleared = missing.delete(cid);
    stepsFetchedAt.set(cid, nowFn());

    if (!changed && previous !== null) {
      touchLru(cid, previous);
      if (missingCleared)
        signal++;
      return previous;
    }

    const nextSteps = [...byIndex.values()].sort((a, b) => (a.idx ?? 0) - (b.idx ?? 0));
    touchLru(cid, nextSteps);
    stepFingerprints.set(cid, fingerprints);
    signal++;
    return nextSteps;
  }

  function invalidate(cid?: string): void {
    // Expire heads TTL so the next refresh picks up post-command runState/title
    // without blanking the cached headsSnapshot or spuriously bumping signal.
    headsFetchedAt = null;
    let cleared: boolean;
    if (cid === undefined) {
      cleared = steps.size > 0
        || stepFingerprints.size > 0
        || stepsFetchedAt.size > 0
        || stepsInFlight.size > 0;
      steps.clear();
      stepFingerprints.clear();
      stepsFetchedAt.clear();
      stepsInFlight.clear();
      stepGenerations.clear();
      stepErrors.clear();
      stepsResetToken++;
    }
    else {
      const hadSteps = steps.delete(cid);
      const hadFingerprints = stepFingerprints.delete(cid);
      const hadFetchedAt = stepsFetchedAt.delete(cid);
      stepErrors.delete(cid);
      // Drop the in-flight read too: a caller that invalidates right after a
      // command must start a new request, not join the one being invalidated
      // (its generation check would resolve it to null).
      const hadInFlight = stepsInFlight.delete(cid);
      stepGenerations.set(cid, (stepGenerations.get(cid) ?? 0) + 1);
      cleared = hadSteps || hadFingerprints || hadFetchedAt || hadInFlight;
    }
    if (cleared)
      signal++;
  }

  /**
   * A GetConversation 404 is authoritative even before a steps read. Record it,
   * evict the cache, and invalidate an in-flight steps read so a late 200 cannot
   * resurrect a conversation the Hub just said does not exist.
   */
  function markMissing(cid: string): void {
    const added = !missing.has(cid);
    missing.add(cid);
    stepErrors.set(cid, { kind: 'not-found', message: 'conversation not found' });
    const evicted = steps.delete(cid);
    stepFingerprints.delete(cid);
    stepsFetchedAt.delete(cid);
    const hadInFlight = stepsInFlight.delete(cid);
    if (hadInFlight)
      stepGenerations.set(cid, (stepGenerations.get(cid) ?? 0) + 1);
    if (added || evicted || hadInFlight)
      signal++;
  }

  function health(): HubHealth {
    if (client() !== null && !lastFailureFatal)
      return { ok: true, rootPath: DAEMON_DIR };
    return {
      ok: false,
      rootPath: OFFLINE_ROOT,
      error: lastFailure === null
        ? 'Antigravity Hub is not running'
        : `Antigravity Hub is not running: ${lastFailure}`,
    };
  }

  function recordFailure(err: unknown): void {
    lastFailure = redact(describeFailure(err), knownDaemon?.csrfToken);
    if (err instanceof HubAuthError || err instanceof HubCertError)
      lastFailureFatal = true;
  }

  return {
    refreshHeads,
    refreshSteps,
    invalidate,
    markMissing,
    headsSnapshot: () => heads,
    stepsSnapshot: cid => steps.get(cid) ?? null,
    signal: () => signal,
    knownMissing: () => missing,
    health,
    lastStepError: cid => stepErrors.get(cid) ?? null,
    lastError: () => lastFailure,
    lastErrorFatal: () => lastFailureFatal,
    discover,
    client,
  };
}

function isConversationListedInHeads(heads: HubHeads | null, cid: string): boolean {
  if (heads === null)
    return false;
  return heads.conversations.some(conversation => conversation.id === cid);
}

function sameDaemon(a: HubDaemon, b: HubDaemon): boolean {
  return a.path === b.path
    && a.csrfToken === b.csrfToken
    && a.pid === b.pid
    && a.httpsPort === b.httpsPort;
}

/**
 * Give every cached step an absolute index. The Hub only puts `stepIndex` on
 * interaction steps, so the array position plus the requested offset is the
 * fallback. Explicit ids win only when they belong to this conversation and
 * fall at or after `offset + arrayIndex` (guarding against nested subagent
 * steps carrying small indices from a child trajectory); a duplicate explicit
 * id walks forward past ids reserved for other explicit steps, and fallbacks
 * skip every explicit id, so two steps can never collapse into one cache slot.
 */
function assignIndices(steps: HubStep[], offset: number, cid: string): Array<{ step: HubStep; idx: number }> {
  const reserved = new Set<number>();
  for (let arrayIndex = 0; arrayIndex < steps.length; arrayIndex++) {
    const explicit = explicitStepIndex(steps[arrayIndex], offset + arrayIndex, cid);
    if (explicit !== undefined)
      reserved.add(explicit);
  }

  const used = new Set<number>();
  const assigned: Array<{ step: HubStep; idx: number }> = [];
  for (let arrayIndex = 0; arrayIndex < steps.length; arrayIndex++) {
    const step = steps[arrayIndex];
    const explicit = explicitStepIndex(step, offset + arrayIndex, cid);
    let idx: number;
    if (explicit !== undefined) {
      idx = explicit;
      while (used.has(idx) || (idx !== explicit && reserved.has(idx)))
        idx++;
    }
    else {
      idx = offset + arrayIndex;
      while (used.has(idx) || reserved.has(idx))
        idx++;
    }
    used.add(idx);
    assigned.push({ step, idx });
  }
  return assigned;
}

function explicitStepIndex(step: HubStep, minIndex: number, cid: string): number | undefined {
  const info = step.metadata?.sourceTrajectoryStepInfo;
  if (typeof info !== 'object' || info === null || Array.isArray(info))
    return undefined;
  const record = info as Record<string, unknown>;
  const sourceCascadeId = record.cascadeId ?? record.cascade_id;
  if (typeof sourceCascadeId === 'string' && sourceCascadeId.length > 0 && sourceCascadeId !== cid)
    return undefined;
  const raw = record.stepIndex ?? record.step_index;
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0 || raw < minIndex)
    return undefined;
  return raw;
}

function describeFailure(err: unknown): string {
  return err instanceof Error ? err.message : 'unknown error';
}

/** Never surface the CSRF token, even if a transport failure echoes request headers. */
function redact(message: string, token: string | undefined): string {
  const out = token && token.length > 0 ? message.split(token).join('[redacted]') : message;
  return out.length > 300 ? `${out.slice(0, 300)}…` : out;
}

function fingerprintStep(step: HubStep): string {
  return createHash('sha1').update(JSON.stringify(step)).digest('hex');
}

function fingerprintHeads(heads: HubHeads): string {
  return createHash('sha1').update(canonicalJson(heads)).digest('hex');
}

/** Compare heads by content, not by JSON key order. */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object')
    return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value))
    return `[${value.map(canonicalJson).join(',')}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map(key => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
}
