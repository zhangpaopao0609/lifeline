import type { IdeKind } from '@lifeline/protocol';
import type { HubConversation, HubStep, HubTrajectorySummary, HubTransport } from './client.js';
import type { HubDaemon } from './discovery.js';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  createHubTransport,
  HubAuthError,
  HubCertError,
  HubClient,
  HubNotFoundError,
  HubTooLargeError,
} from './client.js';
import { HubControls } from './controls.js';
import { discoverAntigravityHub } from './discovery.js';
import { isSubagentConversation } from './meta.js';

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
  refreshSteps: (cid: string, opts?: { tail?: boolean; full?: boolean; force?: boolean }) => Promise<HubStep[] | null>;
  invalidate: (cid?: string) => void;
  /** A GetConversation 404 is authoritative: record it and evict that conversation's steps. */
  markMissing: (cid: string) => void;

  // sync: only ContentSource reads
  headsSnapshot: () => HubHeads | null;
  stepsSnapshot: (cid: string) => HubStep[] | null;
  signal: () => number;
  knownMissing: () => ReadonlySet<string>;
  health: () => HubHealth;

  /** Tail-first pagination metadata for long Hub sessions. */
  hasEarlierSteps?: (cid: string) => boolean;
  stepsStartOffset?: (cid: string) => number;
  isBackfillTooLarge?: (cid: string) => boolean;

  /** Diagnostic metadata for error differentiation and slot connectivity. */
  lastStepError?: (cid: string) => HubStepError | null;
  lastError?: () => string | null;
  lastErrorFatal?: () => boolean;
  /** Report a HubCertError observed directly on a HubClient (e.g. from HubExecutor commands). */
  reportCertError?: (activeClient: HubClient, err: HubCertError) => void;

  /** Shared model catalog, per-conversation model selection, and global permission cache. */
  controls?: HubControls;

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
  /** Tail window size on initial load of long conversations whose summary reports stepCount. */
  initialTailSteps?: number;
  /** How often to refresh deep paginated root conversations beyond page 1. */
  deepListTtlMs?: number;
  /** Retry delay after a failed background deep pagination scan. */
  deepRetryMs?: number;
  /** Page size used when paginating past page 1 for older root conversations. */
  deepPageSize?: number;
  /** Maximum number of extra pages beyond page 1 to scan in one deep pass. */
  maxDeepPages?: number;
  /** Stop deep pagination once at least this many root conversations are collected. */
  targetRootConversations?: number;
}

/** Discovery is a filesystem scan shared by every Hub caller; keep it off the tick path. */
const DISCOVER_THROTTLE_MS = 5_000;
const DEFAULT_HEADS_TTL_MS = 1_000;
const DEFAULT_STEPS_TTL_MS = 500;
const DEFAULT_MAX_CACHED_CONVERSATIONS = 8;
/** Steps update in place (`WAITING → DONE`), so every tail read overlaps the last 20. */
const TAIL_OVERLAP = 20;
/** Default tail size for initial open of long trajectories when summary stepCount is known. */
const DEFAULT_INITIAL_TAIL_STEPS = 200;
const DEFAULT_DEEP_LIST_TTL_MS = 60_000;
const DEFAULT_DEEP_RETRY_MS = 10_000;
const DEFAULT_DEEP_PAGE_SIZE = 50;
const DEFAULT_MAX_DEEP_PAGES = 10;
const DEFAULT_TARGET_ROOT_CONVERSATIONS = 50;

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
  const initialTailSteps = Math.max(1, opts.initialTailSteps ?? DEFAULT_INITIAL_TAIL_STEPS);
  const deepListTtlMs = Math.max(0, opts.deepListTtlMs ?? DEFAULT_DEEP_LIST_TTL_MS);
  const deepRetryMs = Math.max(0, opts.deepRetryMs ?? DEFAULT_DEEP_RETRY_MS);
  const deepPageSize = Math.max(1, opts.deepPageSize ?? DEFAULT_DEEP_PAGE_SIZE);
  const maxDeepPages = Math.max(0, opts.maxDeepPages ?? DEFAULT_MAX_DEEP_PAGES);
  const targetRootConversations = Math.max(1, opts.targetRootConversations ?? DEFAULT_TARGET_ROOT_CONVERSATIONS);
  const transportOption = opts.transport;
  // A factory, not a singleton: a new Hub process has a new self-signed
  // certificate, so every rebuilt client gets a transport that can re-learn the pin.
  const transportFactory: () => HubTransport = typeof transportOption === 'function'
    ? transportOption
    : () => transportOption ?? createHubTransport();
  const controls = new HubControls({ now: nowFn });

  /** Last daemon identity seen, kept while offline so a returning Hub does not wipe the cache. */
  let knownDaemon: HubDaemon | null = null;
  let liveDaemon: HubDaemon | null = null;
  let lastDiscoverAt: number | null = null;
  let hubClient: HubClient | null = null;
  /** Set when TLS cert pinning failed on this exact daemon identity (do not silently re-pin it). */
  let certRejectedDaemon: HubDaemon | null = null;
  /** The same daemon is allowed to rotate its self-signed cert once (Hub update / server restart). */
  let certRelearnedDaemon: HubDaemon | null = null;

  let heads: HubHeads | null = null;
  let headsFingerprint = '';
  let headsFetchedAt: number | null = null;
  let headsInFlight: Promise<HubHeads | null> | null = null;
  let headsResetToken = 0;
  let headsRunSeq = 0;
  let headsMinAcceptedRun = 0;
  let latestPage1Roots: HubConversation[] = [];
  let deepRoots: HubConversation[] = [];
  let deepFetchedAt: number | null = null;
  let deepNextRetryAt: number | null = null;
  let deepScanInFlight: Promise<void> | null = null;

  const steps = new Map<string, HubStep[]>();
  const stepStartOffsets = new Map<string, number>();
  const stepBackfillTooLarge = new Set<string>();
  const stepFingerprints = new Map<string, Map<number, string>>();
  const stepsFetchedAt = new Map<string, number>();
  const stepsInFlight = new Map<string, { full: boolean; promise: Promise<HubStep[] | null> }>();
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
    certRelearnedDaemon = null;
    lastFailure = null;
    lastFailureFatal = false;
    const fromActiveClient = callerClient !== undefined && callerClient === hubClient;
    if (!fromActiveClient)
      dropClient();
    controls.resetCaches();
    resetSnapshots(fromActiveClient);
  }

  function resetSnapshots(preserveInFlightClient: boolean): void {
    const hadState = heads !== null || steps.size > 0 || missing.size > 0;

    heads = null;
    headsFingerprint = '';
    headsFetchedAt = null;
    latestPage1Roots = [];
    deepRoots = [];
    deepFetchedAt = null;
    deepNextRetryAt = null;
    if (!preserveInFlightClient) {
      headsInFlight = null;
      deepScanInFlight = null;
      headsResetToken++;
    }

    steps.clear();
    stepStartOffsets.clear();
    stepBackfillTooLarge.clear();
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
    // Hub updates may regenerate the self-signed certificate while the daemon
    // identity (pid/port/token) stays the same. Accept that rotation once, then
    // fail closed if the same daemon's certificate changes again.
    const rescanned = refreshDiscovery();
    if (rescanned !== null && sameDaemon(daemonAtCall, rescanned)) {
      const alreadyRelearned = certRelearnedDaemon !== null && sameDaemon(certRelearnedDaemon, daemonAtCall);
      dropClient();
      if (!alreadyRelearned) {
        certRelearnedDaemon = daemonAtCall;
        lastFailure = null;
        lastFailureFatal = false;
        return;
      }
      certRejectedDaemon = daemonAtCall;
    }
  }

  /**
   * Handle a `HubCertError` only if it came from the currently active `hubClient`.
   * Concurrent in-flight calls that shared a client already dropped by an earlier
   * `handleCertFailure` must NOT double-count the same rotation as a second mismatch.
   */
  function handleActiveCertFailure(activeClient: HubClient, err: HubCertError): void {
    if (activeClient !== hubClient)
      return;
    const daemonAtFailure = activeClient.currentDaemon();
    recordFailure(err);
    handleCertFailure(daemonAtFailure);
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

        const page1Roots = finalPage.conversations.filter(c => !isSubagentConversation(c));
        latestPage1Roots = page1Roots;

        // A head reappearing in a fresh Hub response is a state change even when
        // the rest of heads is byte-identical: the runtime must re-read `hasSession`.
        // Only clear `missing` for freshly fetched page-1 / summary entries, never
        // for cached `deepRoots`.
        let missingCleared = false;
        for (const conversation of page1Roots) {
          if (missing.delete(conversation.id))
            missingCleared = true;
        }
        for (const id of Object.keys(trajectories.trajectorySummaries)) {
          if (missing.delete(id))
            missingCleared = true;
        }

        const fetchedNow = nowFn();
        headsFetchedAt = fetchedNow;
        lastFailure = null;
        lastFailureFatal = false;

        let shouldStartDeepScan = false;
        if (finalPage.nextPageToken === undefined) {
          deepRoots = [];
          deepFetchedAt = fetchedNow;
          deepNextRetryAt = null;
        }
        else if (
          deepScanInFlight === null
          && maxDeepPages > 0
          && page1Roots.length < targetRootConversations
          && (deepNextRetryAt === null
            ? (deepFetchedAt === null || fetchedNow - deepFetchedAt >= deepListTtlMs)
            : fetchedNow >= deepNextRetryAt)
        ) {
          shouldStartDeepScan = true;
        }

        const merged = mergeConversations(page1Roots, deepRoots, missing);
        const committed = commitHeads(merged, trajectories.trajectorySummaries, missingCleared);
        if (shouldStartDeepScan && finalPage.nextPageToken !== undefined)
          startDeepScan(activeClient, finalPage.nextPageToken, page1Roots.length, resetToken);
        return committed;
      }
      catch (err) {
        if (err instanceof HubCertError) {
          handleActiveCertFailure(activeClient, err);
          return null;
        }
        if (activeClient === hubClient || err instanceof HubAuthError) {
          if (resetToken === headsResetToken || err instanceof HubAuthError)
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

  function commitHeads(
    conversations: HubConversation[],
    summaries: Record<string, HubTrajectorySummary>,
    missingCleared: boolean,
  ): HubHeads {
    const next: HubHeads = { conversations, summaries };
    const fingerprint = fingerprintHeads(next);
    const contentChanged = heads === null || fingerprint !== headsFingerprint;
    if (contentChanged) {
      heads = next;
      headsFingerprint = fingerprint;
    }
    if (contentChanged || missingCleared)
      signal++;
    return heads ?? next;
  }

  function isDeepScanStillCurrent(
    activeClient: HubClient,
    daemonStart: HubDaemon,
    resetToken: number,
  ): boolean {
    return activeClient === hubClient
      && knownDaemon !== null
      && sameDaemon(activeClient.currentDaemon(), knownDaemon)
      && sameDaemon(daemonStart, activeClient.currentDaemon())
      && resetToken === headsResetToken;
  }

  /**
   * Paginate past page 1 in the background so older top-level conversations
   * buried behind subagents stay visible without slowing down the 1s hot poll
   * or post-command forced refreshes.
   */
  function startDeepScan(
    activeClient: HubClient,
    startToken: string,
    initialRootCount: number,
    resetToken: number,
  ): void {
    const daemonStart = activeClient.currentDaemon();
    const run = (async (): Promise<void> => {
      const collected: HubConversation[] = [];
      const seen = new Set<string>(latestPage1Roots.map(c => c.id));
      let token: string | undefined = startToken;
      let pages = 0;
      try {
        while (
          token !== undefined
          && pages < maxDeepPages
          && initialRootCount + collected.length < targetRootConversations
        ) {
          pages++;
          const page = await activeClient.listConversations(token, { pageSize: deepPageSize });
          if (!isDeepScanStillCurrent(activeClient, daemonStart, resetToken))
            return;
          for (const conversation of page.conversations) {
            if (isSubagentConversation(conversation) || seen.has(conversation.id))
              continue;
            seen.add(conversation.id);
            collected.push(conversation);
            if (initialRootCount + collected.length >= targetRootConversations)
              break;
          }
          token = page.nextPageToken;
        }
        if (!isDeepScanStillCurrent(activeClient, daemonStart, resetToken))
          return;
        deepRoots = collected;
        deepFetchedAt = nowFn();
        deepNextRetryAt = null;
        if (heads !== null) {
          commitHeads(mergeConversations(latestPage1Roots, deepRoots, missing), heads.summaries, false);
        }
      }
      catch (err) {
        if (err instanceof HubCertError) {
          handleActiveCertFailure(activeClient, err);
          return;
        }
        if (err instanceof HubAuthError) {
          recordFailure(err);
          return;
        }
        if (!isDeepScanStillCurrent(activeClient, daemonStart, resetToken))
          return;
        // On a cold scan partial failure, keep any deep roots already fetched
        // while scheduling a sooner retry; on warm refresh, keep the prior list.
        if (deepRoots.length === 0 && collected.length > 0) {
          deepRoots = collected;
          if (heads !== null)
            commitHeads(mergeConversations(latestPage1Roots, deepRoots, missing), heads.summaries, false);
        }
        deepNextRetryAt = nowFn() + deepRetryMs;
      }
    })();

    deepScanInFlight = run;
    void run.finally(() => {
      if (deepScanInFlight === run)
        deepScanInFlight = null;
    });
  }

  async function refreshSteps(
    cid: string,
    refreshOpts?: { tail?: boolean; full?: boolean; force?: boolean },
  ): Promise<HubStep[] | null> {
    const full = refreshOpts?.full === true;
    const force = refreshOpts?.force === true;
    const mode: 'full' | 'tail' | 'default' = full ? 'full' : refreshOpts?.tail === true ? 'tail' : 'default';

    if (force) {
      // Non-evicting forced refresh: expire heads TTL and supersede any pre-command
      // in-flight read while preserving cached steps, startOffset, and cap markers.
      headsFetchedAt = null;
      stepsInFlight.delete(cid);
      stepGenerations.set(cid, (stepGenerations.get(cid) ?? 0) + 1);
    }

    const at = nowFn();
    const cached = steps.get(cid);
    const fetchedAt = stepsFetchedAt.get(cid);
    const currentStart = stepStartOffsets.get(cid) ?? 0;
    const needsUpgradeToFull = (full || mode === 'default') && currentStart > 0;
    if (!force && !needsUpgradeToFull && cached !== undefined && fetchedAt !== undefined && at - fetchedAt < stepsTtlMs) {
      touchLru(cid, cached);
      return cached;
    }

    const inFlight = stepsInFlight.get(cid);
    if (inFlight !== undefined) {
      if (!full || inFlight.full)
        return inFlight.promise;
      // A full backfill must not wait on and inherit a partial tail read.
      stepsInFlight.delete(cid);
      stepGenerations.set(cid, (stepGenerations.get(cid) ?? 0) + 1);
    }

    const activeClient = client();
    if (activeClient === null)
      return null;

    const resetToken = stepsResetToken;
    const generation = stepGenerations.get(cid) ?? 0;
    const run = loadSteps(activeClient, cid, mode, resetToken, generation);
    const entry = { full: full || mode === 'default', promise: run };
    stepsInFlight.set(cid, entry);
    try {
      return await run;
    }
    finally {
      if (stepsInFlight.get(cid) === entry)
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
    mode: 'full' | 'tail' | 'default',
    resetToken: number,
    generation: number,
  ): Promise<HubStep[] | null> {
    const previous = steps.get(cid) ?? null;
    const startOffset = stepStartOffsets.get(cid) ?? 0;
    const nextExpected = previous !== null && previous.length > 0 ? maxStepIdx(previous) + 1 : 0;
    const summaryCount = heads?.summaries[cid]?.stepCount;
    // The Hub prunes old steps; a smaller summary is the only cheap signal before the read.
    const shrankBySummary = previous !== null && typeof summaryCount === 'number' && summaryCount < nextExpected;

    let offset = 0;
    let replaceWindow = true;
    if (mode === 'tail') {
      if (previous === null) {
        offset = typeof summaryCount === 'number' && summaryCount > initialTailSteps
          ? summaryCount - initialTailSteps
          : 0;
        replaceWindow = true;
      }
      else if (shrankBySummary) {
        offset = startOffset > 0 && typeof summaryCount === 'number' && summaryCount > initialTailSteps
          ? summaryCount - initialTailSteps
          : 0;
        replaceWindow = true;
      }
      else {
        offset = Math.max(startOffset, nextExpected - TAIL_OVERLAP);
        replaceWindow = offset === 0;
      }
    }

    const daemonBefore = activeClient.currentDaemon();

    try {
      let fetched = await activeClient.getSteps(cid, offset);
      const daemonChanged = !sameDaemon(daemonBefore, activeClient.currentDaemon());
      // Stale summary on initial tail load: offset landed past the real end -> fall back to 0.
      if (previous === null && offset > 0 && fetched.length === 0) {
        offset = 0;
        replaceWindow = true;
        fetched = await activeClient.getSteps(cid, 0);
      }
      // Re-read if the Hub switched daemons mid-call, or if the trajectory shrank
      // so stale tail indices cannot survive as ghosts.
      else if (offset > 0 && (daemonChanged || (previous !== null && offset + fetched.length < nextExpected))) {
        if (!daemonChanged && startOffset > 0 && typeof summaryCount === 'number' && summaryCount > initialTailSteps && summaryCount < nextExpected) {
          offset = summaryCount - initialTailSteps;
          replaceWindow = true;
          fetched = await activeClient.getSteps(cid, offset);
          if (fetched.length === 0) {
            offset = 0;
            fetched = await activeClient.getSteps(cid, 0);
          }
        }
        else {
          offset = 0;
          replaceWindow = true;
          fetched = await activeClient.getSteps(cid, 0);
        }
      }
      if (!isStepsCallStillCurrent(activeClient, cid, resetToken, generation))
        return null;
      const effectivePrevious = sameDaemon(daemonBefore, activeClient.currentDaemon()) ? previous : null;
      stepErrors.delete(cid);
      lastFailure = null;
      lastFailureFatal = false;
      return applySteps(cid, fetched, offset, effectivePrevious, replaceWindow || effectivePrevious === null);
    }
    catch (err) {
      if (err instanceof HubCertError) {
        const stillCurrent = isStepsCallStillCurrent(activeClient, cid, resetToken, generation);
        handleActiveCertFailure(activeClient, err);
        if (stillCurrent)
          stepErrors.set(cid, { kind: 'transient', message: describeFailure(err) });
        return null;
      }
      // A response from a superseded epoch/generation (Hub restart, invalidate)
      // must not mark a conversation missing or evict the current cache.
      if (!isStepsCallStillCurrent(activeClient, cid, resetToken, generation)) {
        if (err instanceof HubAuthError)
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
              return applySteps(cid, [], 0, effectivePrevious, true);
            }
          }
          catch (verifyErr) {
            if (verifyErr instanceof HubCertError) {
              const stillCurrent = isStepsCallStillCurrent(activeClient, cid, resetToken, generation);
              handleActiveCertFailure(activeClient, verifyErr);
              if (stillCurrent)
                stepErrors.set(cid, { kind: 'transient', message: describeFailure(verifyErr) });
              return null;
            }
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
        stepStartOffsets.delete(cid);
        stepBackfillTooLarge.delete(cid);
        stepFingerprints.delete(cid);
        stepsFetchedAt.delete(cid);
        if (added || evicted)
          signal++;
        return null;
      }
      if (err instanceof HubTooLargeError) {
        stepErrors.set(cid, { kind: 'too-large', message: describeFailure(err) });
        recordFailure(err);
        // Remember that full [0..N] history exceeded 64 MiB even if the step window was evicted
        // from the in-memory LRU or has not been loaded yet, while keeping any cached tail intact.
        if (mode === 'full' && !stepBackfillTooLarge.has(cid)) {
          stepBackfillTooLarge.add(cid);
          signal++;
        }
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
      stepStartOffsets.delete(oldest);
      stepFingerprints.delete(oldest);
      stepsFetchedAt.delete(oldest);
    }
  }

  function applySteps(
    cid: string,
    fetched: HubStep[],
    offset: number,
    previous: HubStep[] | null,
    replaceWindow: boolean,
  ): HubStep[] {
    const prior = new Map<number, HubStep>();
    const priorFingerprints = stepFingerprints.get(cid) ?? new Map<number, string>();
    if (previous !== null) {
      for (const step of previous) {
        if (step.idx !== undefined)
          prior.set(step.idx, step);
      }
    }

    const preservePrior = !replaceWindow && offset > 0;
    const byIndex = new Map<number, HubStep>(preservePrior ? prior : undefined);
    const fingerprints = preservePrior ? new Map(priorFingerprints) : new Map<number, string>();
    let changed = previous === null;

    for (const { step, idx } of assignIndices(fetched, offset, cid)) {
      const stamped: HubStep = { ...step, idx };
      const fingerprint = fingerprintStep(stamped);
      const existed = preservePrior ? byIndex.has(idx) : prior.has(idx);
      const before = preservePrior ? fingerprints.get(idx) : priorFingerprints.get(idx);
      if (!existed || before !== fingerprint)
        changed = true;
      byIndex.set(idx, stamped);
      fingerprints.set(idx, fingerprint);
    }

    if (replaceWindow && previous !== null && prior.size !== byIndex.size)
      changed = true;

    const prevStart = stepStartOffsets.get(cid);
    const nextStart = replaceWindow ? offset : (prevStart ?? offset);
    if (prevStart !== nextStart)
      changed = true;
    stepStartOffsets.set(cid, nextStart);
    if (nextStart === 0 && stepBackfillTooLarge.delete(cid))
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
        || stepStartOffsets.size > 0
        || stepBackfillTooLarge.size > 0
        || stepFingerprints.size > 0
        || stepsFetchedAt.size > 0
        || stepsInFlight.size > 0;
      steps.clear();
      stepStartOffsets.clear();
      stepBackfillTooLarge.clear();
      stepFingerprints.clear();
      stepsFetchedAt.clear();
      stepsInFlight.clear();
      stepGenerations.clear();
      stepErrors.clear();
      stepsResetToken++;
    }
    else {
      const hadSteps = steps.delete(cid);
      const hadStart = stepStartOffsets.delete(cid);
      const hadCap = stepBackfillTooLarge.delete(cid);
      const hadFingerprints = stepFingerprints.delete(cid);
      const hadFetchedAt = stepsFetchedAt.delete(cid);
      stepErrors.delete(cid);
      // Drop the in-flight read too: a caller that invalidates right after a
      // command must start a new request, not join the one being invalidated
      // (its generation check would resolve it to null).
      const hadInFlight = stepsInFlight.delete(cid);
      stepGenerations.set(cid, (stepGenerations.get(cid) ?? 0) + 1);
      cleared = hadSteps || hadStart || hadCap || hadFingerprints || hadFetchedAt || hadInFlight;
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
    if (deepRoots.some(c => c.id === cid))
      deepRoots = deepRoots.filter(c => c.id !== cid);
    stepErrors.set(cid, { kind: 'not-found', message: 'conversation not found' });
    const evicted = steps.delete(cid);
    stepStartOffsets.delete(cid);
    stepBackfillTooLarge.delete(cid);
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
    hasEarlierSteps: cid => (stepStartOffsets.get(cid) ?? 0) > 0 && !stepBackfillTooLarge.has(cid),
    stepsStartOffset: cid => stepStartOffsets.get(cid) ?? 0,
    isBackfillTooLarge: cid => stepBackfillTooLarge.has(cid),
    lastStepError: cid => stepErrors.get(cid) ?? null,
    lastError: () => lastFailure,
    lastErrorFatal: () => lastFailureFatal,
    reportCertError: (activeClient, err) => handleActiveCertFailure(activeClient, err),
    controls,
    discover,
    client,
  };
}

function maxStepIdx(list: HubStep[]): number {
  let max = -1;
  for (let i = 0; i < list.length; i++) {
    const idx = list[i].idx ?? i;
    if (idx > max)
      max = idx;
  }
  return max;
}

function isConversationListedInHeads(heads: HubHeads | null, cid: string): boolean {
  if (heads === null)
    return false;
  return heads.conversations.some(conversation => conversation.id === cid);
}

function mergeConversations(
  page1Roots: HubConversation[],
  deepRoots: HubConversation[],
  missing: ReadonlySet<string>,
): HubConversation[] {
  if (deepRoots.length === 0)
    return page1Roots;
  const seen = new Set<string>(page1Roots.map(c => c.id));
  const merged = page1Roots.slice();
  for (const conversation of deepRoots) {
    if (seen.has(conversation.id) || missing.has(conversation.id))
      continue;
    seen.add(conversation.id);
    merged.push(conversation);
  }
  return merged;
}

function sameDaemon(a: HubDaemon, b: HubDaemon): boolean {
  return a.path === b.path
    && a.csrfToken === b.csrfToken
    && a.pid === b.pid
    && a.httpsPort === b.httpsPort
    && a.httpPort === b.httpPort;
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
