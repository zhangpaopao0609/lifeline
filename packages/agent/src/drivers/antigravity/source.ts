import type { ChatElement, MessageHeader, SessionMeta } from '@lifeline/protocol';
import type { ContentSource } from '../../sources/content-source.js';
import type { SourceProbe } from '../../sources/types.js';
import type { HubConversation, HubStep, HubTrajectorySummary } from './client.js';
import type { HubContext, HubHeads } from './context.js';
import type { MappedSteps } from './map.js';
import { join } from 'node:path';
import { mapSteps } from './map.js';
import {
  activeSubagentConversationIds,
  hubConversationTitle,
  isHubSubagent,
  runningSubagentsByRoot,
} from './meta.js';

const NO_SNAPSHOT_DIR = '__no-snapshot__';

/** The poller has not written a steps snapshot for this conversation yet. */
export class HubNotReadyError extends Error {
  constructor(sessionId: string) {
    super(`Antigravity Hub has no steps snapshot for ${sessionId}`);
    this.name = 'HubNotReadyError';
  }
}

/**
 * Sync `ContentSource` over the Hub snapshots.
 *
 * Every method is a plain read of `HubContext`: the poller/executor own all HTTP
 * and call `refresh*` / `invalidate`; this source never waits and never fetches.
 * A missing steps snapshot throws (or returns an empty map) instead of
 * pretending the session is an empty full, so `ContentLiveRuntime` keeps the
 * last body it delivered.
 */
export class AntigravitySource implements ContentSource {
  readonly ide = 'antigravity' as const;
  private readonly includeProcess: boolean;
  private cache: ProjectionCache | null = null;

  constructor(
    private readonly context: HubContext,
    opts?: { includeProcess?: boolean },
  ) {
    this.includeProcess = opts?.includeProcess !== false;
  }

  probe(): SourceProbe {
    const health = this.context.health();
    // An online Hub that has not answered its first heads request is not ready
    // either: empty heads + a reachable root would let the census prune the ledger.
    if (this.context.headsSnapshot() === null) {
      return {
        ok: false,
        rootPath: join(health.rootPath, NO_SNAPSHOT_DIR),
        error: 'Antigravity Hub snapshot not ready',
      };
    }
    const probe: SourceProbe = { ok: health.ok, rootPath: health.rootPath };
    if (health.error !== undefined)
      probe.error = health.error;
    return probe;
  }

  changeSignal(): number {
    return this.context.signal();
  }

  listSessions(): SessionMeta[] {
    const heads = this.context.headsSnapshot();
    if (heads === null)
      return [];
    return buildMetas(heads);
  }

  /** Heads are already the lightweight census; no message files exist to read. */
  listSessionHeads(): SessionMeta[] {
    return this.listSessions();
  }

  indexSignal(): number {
    if (this.context.headsSnapshot() === null)
      return 0;
    const rows = this.listSessions()
      .map(meta => [
        meta.ref.sessionId,
        meta.title,
        meta.status,
        String(meta.lastUpdatedAt),
        String(meta.messageCount),
      ].join('\u0000'))
      .sort();
    return stableHash(rows.join('\u0001'));
  }

  readIndex(sessionId: string): MessageHeader[] {
    return this.projection(sessionId).mapped.headers;
  }

  projectSession(sessionId: string, ids?: string[]): ChatElement[] {
    const messages = this.projection(sessionId).mapped.messages;
    if (ids === undefined)
      return messages;
    const wanted = new Set(ids);
    return messages.filter(message => wanted.has(message.id));
  }

  /**
   * Optimistic: only a 404 from the Hub is evidence a conversation is gone.
   * "No snapshot yet" must not hide a session from a remote content machine.
   */
  hasSession(sessionId: string): boolean {
    return !this.context.knownMissing().has(sessionId);
  }

  hasEarlierHistory(sessionId: string): boolean {
    return this.context.hasEarlierSteps?.(sessionId) === true;
  }

  earlierUnavailableReason(sessionId: string): 'too_large' | undefined {
    return this.context.isBackfillTooLarge?.(sessionId) === true ? 'too_large' : undefined;
  }

  /**
   * Switching between partial-tail, capped-tail, and full history must force an
   * authoritative `session:full` in ContentLiveRuntime rather than diffing
   * incompatible flatIndex ranges.
   */
  sessionSourceKey(sessionId: string): string {
    const start = this.context.stepsStartOffset?.(sessionId) ?? 0;
    const base = start <= 0
      ? 'full'
      : this.context.isBackfillTooLarge?.(sessionId) === true
        ? `partial-cap:${start}`
        : `partial:${start}`;
    return this.includeProcess ? base : `${base}:no-process`;
  }

  bubbleSizes(sessionId: string): Map<string, number> {
    if (this.context.stepsSnapshot(sessionId) === null)
      return new Map();
    const cache = this.projection(sessionId);
    cache.sizes ??= buildSizes(cache.mapped.messages);
    // Copy so a caller cannot mutate the cached fingerprint.
    return new Map(cache.sizes);
  }

  /**
   * `bubbleSizes` already covers message content, so only the headers are hashed
   * here; that catches header-only moves (`complete`, preview, role) cheaply.
   */
  sessionBodySignal(sessionId: string): string {
    if (this.context.stepsSnapshot(sessionId) === null)
      return '';
    const cache = this.projection(sessionId);
    cache.bodySignal ??= String(stableHash(JSON.stringify(cache.mapped.headers)));
    return cache.bodySignal;
  }

  /** The heads/summaries snapshot already carries everything the census reports. */
  enrichMeta(meta: SessionMeta): SessionMeta {
    return meta;
  }

  close(): void {
    this.cache = null;
  }

  private requireSteps(sessionId: string): HubStep[] {
    const steps = this.context.stepsSnapshot(sessionId);
    if (steps === null)
      throw new HubNotReadyError(sessionId);
    return steps;
  }

  /**
   * `stepsSnapshot` hands back the same array until the poller writes new steps,
   * so one array-identity cache removes repeated full projections in a tick.
   */
  private projection(sessionId: string): ProjectionCache {
    const steps = this.requireSteps(sessionId);
    const runningSubagentIds = activeSubagentConversationIds(this.context.headsSnapshot());
    const runningSubagentsKey = runningSubagentIds.size === 0 ? '' : [...runningSubagentIds].sort().join(',');
    if (
      this.cache !== null
      && this.cache.steps === steps
      && this.cache.sessionId === sessionId
      && this.cache.runningSubagentsKey === runningSubagentsKey
    ) {
      return this.cache;
    }
    this.cache = {
      steps,
      sessionId,
      runningSubagentsKey,
      mapped: mapSteps(steps, {
        conversationId: sessionId,
        includeProcess: this.includeProcess,
        runningSubagentIds,
      }),
    };
    return this.cache;
  }
}

interface ProjectionCache {
  steps: HubStep[];
  sessionId: string;
  runningSubagentsKey: string;
  mapped: MappedSteps;
  sizes?: Map<string, number>;
  bodySignal?: string;
}

interface HeadRow {
  conversation?: HubConversation;
  summary?: HubTrajectorySummary;
}

/** Top-level conversations plus loaded top-level trajectory summaries, keyed by conversation id. */
function buildMetas(heads: HubHeads): SessionMeta[] {
  const rows = new Map<string, HeadRow>();
  for (const conversation of heads.conversations)
    rows.set(conversation.id, { conversation });
  for (const [id, summary] of Object.entries(heads.summaries)) {
    const row = rows.get(id);
    if (row === undefined)
      rows.set(id, { summary });
    else
      row.summary = summary;
  }
  const subagentsByRoot = runningSubagentsByRoot(heads);
  const metas: SessionMeta[] = [];
  for (const [id, row] of rows) {
    if (isHubSubagent(id, row.conversation, row.summary))
      continue;
    metas.push(metaOf(id, row, subagentsByRoot.has(id)));
  }
  return metas;
}

function metaOf(id: string, row: HeadRow, hasRunningSubagents: boolean): SessionMeta {
  const { conversation, summary } = row;
  return {
    ref: { ide: 'antigravity', workspaceId: '', sessionId: id },
    title: hubConversationTitle(conversation, summary),
    createdAt: parseTime(conversation?.metadata?.createTime ?? summary?.createdTime),
    lastUpdatedAt: parseTime(conversation?.state?.updateTime ?? summary?.lastModifiedTime),
    status: hasRunningSubagents ? 'generating' : statusOf(conversation?.state?.runState ?? summary?.status),
    messageCount: summary?.stepCount ?? 0,
    isArchived: false,
    isSubagent: false,
  };
}

function statusOf(runState: string | undefined): SessionMeta['status'] {
  if (runState === 'RUN_STATE_RUNNING' || runState === 'CASCADE_RUN_STATUS_RUNNING')
    return 'generating';
  if (runState === 'RUN_STATE_IDLE' || runState === 'CASCADE_RUN_STATUS_IDLE')
    return 'idle';
  return 'completed';
}

function parseTime(value: string | undefined): number {
  if (typeof value !== 'string' || value.length === 0)
    return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function buildSizes(messages: ChatElement[]): Map<string, number> {
  const sizes = new Map<string, number>();
  for (const message of messages)
    sizes.set(message.id, stableHash(JSON.stringify(message)));
  return sizes;
}

/** 32-bit content hash: equal lengths with different statuses must still differ. */
function stableHash(value: string): number {
  let hash = 0;
  for (let i = 0; i < value.length; i++)
    hash = (Math.imul(hash, 31) + value.charCodeAt(i)) | 0;
  return hash;
}
