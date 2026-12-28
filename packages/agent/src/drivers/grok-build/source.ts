import type { ChatElement, IdeKind, MessageHeader, SessionMeta } from '@lifeline/protocol';
import type { ContentSource } from '../../sources/content-source.js';
import type { SourceProbe } from '../../sources/types.js';
import type { GrokBuildSessionSummary } from './client.js';
import type { GrokBuildContext, GrokBuildHealth, GrokBuildSessionSnapshot } from './context.js';
import type { MappedGrokSession } from './map.js';
import { join } from 'node:path';
import { buildSizes, stableHash } from '../local-api/hash.js';
import {
  grokSessionStatus,
  grokSessionTitle,
  isChildSession,
  parseSessionTimestampMs,
  runningSubagentRoots,
} from './context.js';
import { mapGrokTurns } from './map.js';

const NO_SNAPSHOT_DIR = '__no-snapshot__';

/** The streaming context has not loaded a conversation snapshot for this session yet. */
export class GrokBuildNotReadyError extends Error {
  constructor(sessionId: string) {
    super(`Grok Build has no session snapshot for ${sessionId}`);
    this.name = 'GrokBuildNotReadyError';
  }
}

export type GrokBuildSourceContext = Pick<
  GrokBuildContext,
  | 'health'
  | 'headsReady'
  | 'signal'
  | 'indexSignal'
  | 'sessionsSnapshot'
  | 'sessionSnapshot'
  | 'knownMissing'
  | 'hasEarlierTurns'
  | 'turnsStartOffset'
  | 'isBackfillTooLarge'
>;

export interface GrokBuildSourceOptions {
  ide: IdeKind;
  includeProcess?: boolean;
}

interface ProjectionCache {
  sessionId: string;
  snapshot: GrokBuildSessionSnapshot;
  version: number;
  mapped: MappedGrokSession;
  sizes?: Map<string, number>;
  bodySignal?: string;
}

/**
 * Synchronous `ContentSource` over `GrokBuildContext` snapshots.
 *
 * Every method performs a pure synchronous read of `GrokBuildContext` — no RPC
 * or stream work ever happens here. An unloaded session throws
 * `GrokBuildNotReadyError` (while an empty loaded draft with `turns: []`
 * returns `[]`), ensuring `ContentLiveRuntime` never overwrites persisted
 * server history with an empty snapshot.
 */
export class GrokBuildSource implements ContentSource {
  readonly ide: IdeKind;
  private readonly includeProcess: boolean;
  private cache: ProjectionCache | null = null;

  constructor(
    private readonly context: GrokBuildSourceContext,
    opts: GrokBuildSourceOptions,
  ) {
    this.ide = opts.ide;
    this.includeProcess = opts.includeProcess !== false;
  }

  probe(): SourceProbe {
    const health: GrokBuildHealth = this.context.health();
    if (!health.ok) {
      const probe: SourceProbe = { ok: false, rootPath: health.rootPath };
      if (health.error !== undefined)
        probe.error = health.error;
      return probe;
    }
    // Hold authoritative census until the initial ListSessions deep sweep merges
    // buffered WatchSessions deltas (anti-SQLite-wipe).
    if (!this.context.headsReady()) {
      return {
        ok: false,
        rootPath: join(health.rootPath, NO_SNAPSHOT_DIR),
        error: 'Grok Build session snapshot not ready',
      };
    }
    return { ok: true, rootPath: health.rootPath };
  }

  changeSignal(): number {
    return this.context.signal();
  }

  indexSignal(): number {
    return this.context.indexSignal();
  }

  listSessions(): SessionMeta[] {
    const sessions = this.context.sessionsSnapshot();
    if (sessions.length === 0)
      return [];
    return buildMetas(this.ide, sessions);
  }

  /** Summaries are already lightweight heads; no turn blobs are read here. */
  listSessionHeads(): SessionMeta[] {
    return this.listSessions();
  }

  /** Session summaries already carry all census fields. */
  enrichMeta(meta: SessionMeta): SessionMeta {
    return meta;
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
   * Optimistic: only an explicit `deleted` event or `GrokBuildNotFoundError`
   * marks a session absent. Unseen sessions stay `true` for cross-machine safety.
   */
  hasSession(sessionId: string): boolean {
    return !this.context.knownMissing().has(sessionId);
  }

  hasEarlierHistory(sessionId: string): boolean {
    return this.context.hasEarlierTurns(sessionId);
  }

  earlierUnavailableReason(sessionId: string): 'too_large' | undefined {
    return this.context.isBackfillTooLarge(sessionId) ? 'too_large' : undefined;
  }

  /**
   * Transitions between partial tail (`partial:<offset>`), capped tail
   * (`partial-cap:<offset>`), and full history (`full`) force an authoritative
   * `session:full` in `ContentLiveRuntime`.
   */
  sessionSourceKey(sessionId: string): string {
    const start = this.context.turnsStartOffset(sessionId);
    const base = start <= 0
      ? 'full'
      : this.context.isBackfillTooLarge(sessionId)
        ? `partial-cap:${start}`
        : `partial:${start}`;
    return this.includeProcess ? base : `${base}:no-process`;
  }

  bubbleSizes(sessionId: string): Map<string, number> {
    if (this.context.sessionSnapshot(sessionId) === null)
      return new Map();
    const cache = this.projection(sessionId);
    cache.sizes ??= buildSizes(cache.mapped.messages);
    return new Map(cache.sizes);
  }

  sessionBodySignal(sessionId: string): string {
    if (this.context.sessionSnapshot(sessionId) === null)
      return '';
    const cache = this.projection(sessionId);
    cache.bodySignal ??= String(stableHash(JSON.stringify(cache.mapped.headers)));
    return cache.bodySignal;
  }

  close(): void {
    this.cache = null;
  }

  private projection(sessionId: string): ProjectionCache {
    const snapshot = this.context.sessionSnapshot(sessionId);
    if (snapshot === null)
      throw new GrokBuildNotReadyError(sessionId);
    if (
      this.cache !== null
      && this.cache.sessionId === sessionId
      && this.cache.snapshot === snapshot
      && this.cache.version === snapshot.version
    ) {
      return this.cache;
    }
    this.cache = {
      sessionId,
      snapshot,
      version: snapshot.version,
      mapped: mapGrokTurns(snapshot.turns, snapshot.overlays, {
        includeProcess: this.includeProcess,
        startTurnOffset: snapshot.startTurnOffset,
      }),
    };
    return this.cache;
  }
}

function buildMetas(ide: IdeKind, sessions: readonly GrokBuildSessionSummary[]): SessionMeta[] {
  const runningRoots = runningSubagentRoots(sessions);
  const metas: SessionMeta[] = [];
  for (const s of sessions) {
    if (isChildSession(s))
      continue;
    metas.push({
      ref: { ide, workspaceId: '', sessionId: s.sessionId },
      title: grokSessionTitle(s),
      createdAt: parseSessionTimestampMs(s.createdAt),
      lastUpdatedAt: parseSessionTimestampMs(s.updatedAt),
      status: grokSessionStatus(s.status, runningRoots.has(s.sessionId)),
      messageCount: 0,
      isArchived: false,
      isSubagent: false,
    });
  }
  return metas;
}
