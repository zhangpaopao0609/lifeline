import type {
  GrokBuildAttachEvent,
  GrokBuildDaemonInfo,
  GrokBuildGetBlobsResponse,
  GrokBuildListModelsResponse,
  GrokBuildPendingInteraction,
  GrokBuildSessionSummary,
  GrokBuildWatchInteractionsEvent,
  GrokBuildWatchSessionsEvent,
  StreamHandle,
  StreamHandlers,
} from '../packages/agent/src/drivers/grok-build/client.js';
import type { GrokBuildClientLike, TimerHandle } from '../packages/agent/src/drivers/grok-build/context.js';
import type { GrokBuildDaemon } from '../packages/agent/src/drivers/grok-build/discovery.js';
import type { AssistantMessage, HumanMessage } from '../packages/protocol/src/index.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import Database from 'better-sqlite3';
import {
  GrokBuildAuthError,
  GrokBuildNotFoundError,
  GrokBuildTooLargeError,
  GrokBuildTransientError,
} from '../packages/agent/src/drivers/grok-build/client.js';
import {
  getGrokBuildContext,
  GROK_UNTITLED_SESSION_TITLE,
  GrokBuildContext,
  grokSessionTitle,
  readGrokBuildDesktopDefaultModel,
} from '../packages/agent/src/drivers/grok-build/context.js';
import {
  GrokBuildNotReadyError,
  GrokBuildSource,
} from '../packages/agent/src/drivers/grok-build/source.js';

// --- Minimal fake clock / timers for deterministic testing ---

interface ScheduledTimer {
  id: number;
  at: number;
  intervalMs: number | null;
  fn: () => void;
  cleared: boolean;
}

class FakeClock {
  nowMs = 1_700_000_000_000;
  private nextId = 1;
  private timers = new Map<number, ScheduledTimer>();

  readonly now = (): number => this.nowMs;

  readonly setTimeout = (fn: () => void, ms: number): TimerHandle => {
    const id = this.nextId++;
    this.timers.set(id, { id, at: this.nowMs + Math.max(0, ms), intervalMs: null, fn, cleared: false });
    return { id, unref() { return this; } } as unknown as TimerHandle;
  };

  readonly clearTimeout = (handle: TimerHandle): void => {
    const id = (handle as unknown as { id?: number })?.id;
    if (typeof id === 'number') {
      const entry = this.timers.get(id);
      if (entry) {
        entry.cleared = true;
        this.timers.delete(id);
      }
    }
  };

  readonly setInterval = (fn: () => void, ms: number): TimerHandle => {
    const id = this.nextId++;
    const period = Math.max(1, ms);
    this.timers.set(id, { id, at: this.nowMs + period, intervalMs: period, fn, cleared: false });
    return { id, unref() { return this; } } as unknown as TimerHandle;
  };

  readonly clearInterval = (handle: TimerHandle): void => {
    this.clearTimeout(handle);
  };

  activeCount(): number {
    return this.timers.size;
  }

  async advance(ms: number): Promise<void> {
    const target = this.nowMs + ms;
    while (true) {
      let next: ScheduledTimer | undefined;
      for (const t of this.timers.values()) {
        if (t.cleared || t.at > target)
          continue;
        if (!next || t.at < next.at || (t.at === next.at && t.id < next.id))
          next = t;
      }
      if (!next)
        break;
      this.nowMs = next.at;
      if (next.intervalMs !== null) {
        next.at = this.nowMs + next.intervalMs;
      }
      else {
        next.cleared = true;
        this.timers.delete(next.id);
      }
      next.fn();
      await flushMicrotasks();
    }
    this.nowMs = target;
    await flushMicrotasks();
  }
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++)
    await Promise.resolve();
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: Error) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// --- Minimal proto3 helpers to encode real turn blobs for GrokBuildBlobStore ---

function encodeVarint(input: bigint | number): Uint8Array {
  let v = typeof input === 'bigint' ? BigInt.asUintN(64, input) : BigInt.asUintN(64, BigInt(input));
  const out: number[] = [];
  do {
    let byte = Number(v & 0x7Fn);
    v >>= 7n;
    if (v !== 0n)
      byte |= 0x80;
    out.push(byte);
  } while (v !== 0n);
  return Uint8Array.from(out);
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts)
    total += part.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function encodeTag(field: number, wireType: 0 | 1 | 2 | 5): Uint8Array {
  return encodeVarint((BigInt(field) << 3n) | BigInt(wireType));
}

function fVarint(field: number, value: bigint | number): Uint8Array {
  return concatBytes([encodeTag(field, 0), encodeVarint(value)]);
}

function fBytes(field: number, bytes: Uint8Array): Uint8Array {
  return concatBytes([encodeTag(field, 2), encodeVarint(bytes.byteLength), bytes]);
}

function fString(field: number, str: string): Uint8Array {
  return fBytes(field, new TextEncoder().encode(str));
}

function makeTurnBlobs(
  blobMap: Map<string, string>,
  opts: { userText: string; assistantText: string; userMessageId?: string; routedModel?: string; ts?: number },
): string {
  const userMsg = concatBytes([
    fString(1, opts.userText),
    ...(opts.userMessageId ? [fString(2, opts.userMessageId)] : []),
    ...(opts.ts ? [fVarint(25, opts.ts)] : []),
  ]);
  const userHash = new Uint8Array(createHash('sha256').update(userMsg).digest());
  const userBlobId = Buffer.from(userHash).toString('base64');
  blobMap.set(userBlobId, Buffer.from(userMsg).toString('base64'));

  const assistantMsg = concatBytes([
    fString(1, opts.assistantText),
    ...(opts.ts ? [fVarint(12, opts.ts + 50)] : []),
  ]);
  const stepMsg = fBytes(1, assistantMsg);
  const stepHash = new Uint8Array(createHash('sha256').update(stepMsg).digest());
  const stepBlobId = Buffer.from(stepHash).toString('base64');
  blobMap.set(stepBlobId, Buffer.from(stepMsg).toString('base64'));

  const agentTurn = concatBytes([
    fBytes(1, userHash),
    fBytes(2, stepHash),
    ...(opts.routedModel ? [fString(7, opts.routedModel)] : []),
    ...(opts.userMessageId ? [fString(10, opts.userMessageId)] : []),
  ]);
  const turnStruct = fBytes(1, agentTurn);
  const turnHash = new Uint8Array(createHash('sha256').update(turnStruct).digest());
  const turnBlobId = Buffer.from(turnHash).toString('base64');
  blobMap.set(turnBlobId, Buffer.from(turnStruct).toString('base64'));

  return turnBlobId;
}

// --- Controllable mock GrokBuildClient ---

interface ControlledStream<T> {
  readonly method: string;
  readonly sessionId?: string;
  closed: boolean;
  emit: (event: T) => void;
  fail: (err: Error) => void;
  end: () => void;
}

class MockGrokBuildClient implements GrokBuildClientLike {
  readonly daemon: GrokBuildDaemon;
  closed = false;
  closeCount = 0;

  getDaemonInfoCalls = 0;
  listSessionsCalls: Array<{
    limit?: number;
    updatedBeforeMs?: string;
    updatedBeforeSessionId?: string;
    includeChildren?: boolean;
  }> = [];

  listModelsCalls = 0;
  getSessionBlobsCalls: Array<{ sessionId: string; blobIds: string[] }> = [];

  readonly watchStreams: Array<ControlledStream<GrokBuildWatchSessionsEvent>> = [];
  readonly attachStreams: Array<ControlledStream<GrokBuildAttachEvent>> = [];
  readonly interactionStreams: Array<ControlledStream<GrokBuildWatchInteractionsEvent>> = [];

  readonly blobs = new Map<string, string>();

  onGetDaemonInfo: () => Promise<GrokBuildDaemonInfo> = async () => ({
    daemonVersion: '3.35.11',
    processPid: this.daemon.pid,
  });

  onListSessions: (opts?: {
    limit?: number;
    updatedBeforeMs?: string;
    updatedBeforeSessionId?: string;
    includeChildren?: boolean;
    signal?: AbortSignal;
  }) => Promise<GrokBuildSessionSummary[]> = async () => [];

  onListModels: (opts?: { refresh?: boolean; signal?: AbortSignal }) => Promise<GrokBuildListModelsResponse> = async () => ({
    defaultModelId: 'grok-4.7',
    models: [{ modelId: 'grok-4.7', displayName: 'Grok 4.7' }],
  });

  onGetSessionBlobs?: (
    sessionId: string,
    blobIds: string[],
    opts?: { maxResponseBytes?: number; signal?: AbortSignal },
  ) => Promise<GrokBuildGetBlobsResponse>;

  constructor(daemon: GrokBuildDaemon) {
    this.daemon = daemon;
  }

  currentDaemon(): GrokBuildDaemon | undefined {
    return this.daemon;
  }

  async getDaemonInfo(): Promise<GrokBuildDaemonInfo> {
    this.getDaemonInfoCalls++;
    return await this.onGetDaemonInfo();
  }

  async listSessions(opts?: {
    limit?: number;
    updatedBeforeMs?: string;
    updatedBeforeSessionId?: string;
    includeChildren?: boolean;
    signal?: AbortSignal;
  }): Promise<GrokBuildSessionSummary[]> {
    this.listSessionsCalls.push({
      limit: opts?.limit,
      updatedBeforeMs: opts?.updatedBeforeMs,
      updatedBeforeSessionId: opts?.updatedBeforeSessionId,
      includeChildren: opts?.includeChildren,
    });
    return await this.onListSessions(opts);
  }

  async listModels(opts?: { refresh?: boolean; signal?: AbortSignal }): Promise<GrokBuildListModelsResponse> {
    this.listModelsCalls++;
    return await this.onListModels(opts);
  }

  async getSessionBlobs(
    sessionId: string,
    blobIds: string[],
    opts?: { maxResponseBytes?: number; signal?: AbortSignal },
  ): Promise<GrokBuildGetBlobsResponse> {
    this.getSessionBlobsCalls.push({ sessionId, blobIds: [...blobIds] });
    if (this.onGetSessionBlobs)
      return await this.onGetSessionBlobs(sessionId, blobIds, opts);
    const found: Array<{ blobId: string; data: string }> = [];
    const missingBlobIds: string[] = [];
    for (const id of blobIds) {
      const data = this.blobs.get(id);
      if (data !== undefined)
        found.push({ blobId: id, data });
      else
        missingBlobIds.push(id);
    }
    return { blobs: found, missingBlobIds };
  }

  async createSession(): Promise<void> {}

  async pushSessionPermissions(): Promise<{ accepted?: boolean }> {
    return { accepted: true };
  }

  async setSessionTitle(): Promise<void> {}
  async sendMessage(): Promise<{ turnId?: string; deliveredAs?: string }> {
    return {};
  }

  async sendAction(): Promise<{ turnId?: string; deliveredAs?: string }> {
    return {};
  }

  async interruptTurn(): Promise<{ interrupted?: boolean }> {
    return { interrupted: true };
  }

  async respondToInteraction(): Promise<{ status?: string; accepted?: boolean }> {
    return { accepted: true };
  }

  watchSessions(handlers: StreamHandlers<GrokBuildWatchSessionsEvent>): StreamHandle {
    return this.createStream('WatchSessions', undefined, handlers, this.watchStreams);
  }

  attachSession(
    sessionId: string,
    handlers: StreamHandlers<GrokBuildAttachEvent>,
    opts?: { includeSavedConversationState?: boolean; signal?: AbortSignal },
  ): StreamHandle {
    const handle = this.createStream('AttachSession', sessionId, handlers, this.attachStreams);
    if (opts?.signal) {
      if (opts.signal.aborted)
        handle.close();
      else
        opts.signal.addEventListener('abort', () => handle.close(), { once: true });
    }
    return handle;
  }

  watchSessionInteractions(
    sessionId: string,
    handlers: StreamHandlers<GrokBuildWatchInteractionsEvent>,
  ): StreamHandle {
    return this.createStream('WatchSessionInteractions', sessionId, handlers, this.interactionStreams);
  }

  close(): void {
    this.closed = true;
    this.closeCount++;
    for (const s of [...this.watchStreams, ...this.attachStreams, ...this.interactionStreams])
      s.closed = true;
  }

  private createStream<T>(
    method: string,
    sessionId: string | undefined,
    handlers: StreamHandlers<T>,
    bucket: Array<ControlledStream<T>>,
  ): StreamHandle {
    const ctrl: ControlledStream<T> = {
      method,
      sessionId,
      closed: false,
      emit(event) {
        if (ctrl.closed)
          return;
        handlers.onMessage(event);
      },
      fail(err) {
        if (ctrl.closed)
          return;
        ctrl.closed = true;
        handlers.onError?.(err);
        handlers.onClose?.();
      },
      end() {
        if (ctrl.closed)
          return;
        ctrl.closed = true;
        handlers.onClose?.();
      },
    };
    bucket.push(ctrl);
    return {
      close() {
        if (ctrl.closed)
          return;
        ctrl.closed = true;
        handlers.onClose?.();
      },
    };
  }
}

function makeDaemon(pid = 1001, startTime = 'Tue Dec 22 02:37:30 2026'): GrokBuildDaemon {
  return {
    pid,
    startTime,
    cursorVersion: '3.35.11',
    rootPath: '/mock/.grok/agent-host-daemon',
    endpoint: { kind: 'unix', path: '/mock/.grok/agent-host-daemon/daemon.sock' },
  };
}

function makeSessions(count: number, prefix = 's', startIdx = 1): GrokBuildSessionSummary[] {
  const base = 1_700_000_000_000;
  const list: GrokBuildSessionSummary[] = [];
  for (let i = 0; i < count; i++) {
    const n = startIdx + i;
    const ts = base - n * 1000;
    list.push({
      sessionId: `${prefix}-${n}`,
      title: `Session ${n}`,
      status: 'IDLE',
      createdAt: new Date(ts - 500).toISOString(),
      updatedAt: new Date(ts).toISOString(),
    });
  }
  return list;
}

function createHarness(opts?: {
  daemon?: GrokBuildDaemon | null;
  clientFactory?: (daemon: GrokBuildDaemon) => MockGrokBuildClient;
  watchKeepaliveTimeoutMs?: number;
  shortStreamTimeoutMs?: number;
  deltaThrottleMs?: number;
  settledOverlayFallbackMs?: number;
  maxCachedSessions?: number;
  initialTailTurns?: number;
  deepListCooldownMs?: number;
  deepListPageSize?: number;
  deepListMaxPages?: number;
  deepListMaxRoots?: number;
  includeProcess?: boolean;
}) {
  const clock = new FakeClock();
  let currentDaemon: GrokBuildDaemon | null = opts && 'daemon' in opts ? (opts.daemon ?? null) : makeDaemon();
  const createdClients: MockGrokBuildClient[] = [];

  const context = new GrokBuildContext({
    discover: () => currentDaemon,
    createClient: (daemon) => {
      const c = opts?.clientFactory ? opts.clientFactory(daemon) : new MockGrokBuildClient(daemon);
      createdClients.push(c);
      return c;
    },
    rootPath: '/mock/.grok/agent-host-daemon',
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    setInterval: clock.setInterval,
    clearInterval: clock.clearInterval,
    watchKeepaliveTimeoutMs: opts?.watchKeepaliveTimeoutMs,
    shortStreamTimeoutMs: opts?.shortStreamTimeoutMs,
    deltaThrottleMs: opts?.deltaThrottleMs,
    settledOverlayFallbackMs: opts?.settledOverlayFallbackMs,
    maxCachedSessions: opts?.maxCachedSessions,
    initialTailTurns: opts?.initialTailTurns,
    deepListCooldownMs: opts?.deepListCooldownMs,
    deepListPageSize: opts?.deepListPageSize,
    deepListMaxPages: opts?.deepListMaxPages,
    deepListMaxRoots: opts?.deepListMaxRoots,
  });

  // Pre-flight ruling: pass a valid IdeKind explicitly without `as IdeKind` cast.
  const source = new GrokBuildSource(context, {
    ide: 'antigravity',
    includeProcess: opts?.includeProcess,
  });

  return {
    clock,
    context,
    source,
    createdClients,
    setDaemon(next: GrokBuildDaemon | null) {
      currentDaemon = next;
    },
  };
}

describe('GrokBuildContext & GrokBuildSource', () => {
  it('1. startup ordering (anti-SQLite-wipe): probe stays __no-snapshot__ until initial multi-page ListSessions completes and merges buffered WatchSessions deltas', async () => {
    const page1 = makeSessions(200, 's', 1);
    const page2 = makeSessions(50, 's', 201);
    const page1Def = deferred<GrokBuildSessionSummary[]>();
    const page2Def = deferred<GrokBuildSessionSummary[]>();

    const h = createHarness({
      clientFactory: (d) => {
        const c = new MockGrokBuildClient(d);
        c.onListSessions = async (opts) => {
          if (opts?.updatedBeforeSessionId === undefined)
            return await page1Def.promise;
          return await page2Def.promise;
        };
        return c;
      },
    });

    try {
      h.context.start();
      await flushMicrotasks();

      const client = h.createdClients[0];
      assert.ok(client, 'client should be created on start');
      assert.equal(client.getDaemonInfoCalls, 1);
      assert.equal(client.watchStreams.length, 1, 'WatchSessions must open during bootstrap');
      assert.equal(client.listSessionsCalls.length, 1, 'initial ListSessions page 1 should be in flight');

      // WatchSessions emits 50-item snapshot + live deltas WHILE deep sweep is still pending
      client.watchStreams[0].emit({ snapshot: { sessions: page1.slice(0, 50) } });
      client.watchStreams[0].emit({
        updated: {
          sessionId: 's-5',
          title: 'Live Renamed',
          status: 'RUNNING',
          updatedAt: new Date(1_700_000_500_000).toISOString(),
        },
      });
      client.watchStreams[0].emit({
        added: {
          sessionId: 's-brand-new',
          title: 'Created Mid-Sweep',
          status: 'IDLE',
          updatedAt: new Date(1_700_000_600_000).toISOString(),
        },
      });
      client.watchStreams[0].emit({ deleted: { sessionId: 's-150' } });

      // Invariant: probe MUST remain ok:false (__no-snapshot__) before deep sweep finishes
      assert.equal(h.context.headsReady(), false);
      const probeBefore = h.source.probe();
      assert.equal(probeBefore.ok, false);
      assert.equal(probeBefore.rootPath, join('/mock/.grok/agent-host-daemon', '__no-snapshot__'));
      assert.equal(h.source.listSessions().length, 0);
      assert.equal(h.source.indexSignal(), 0);

      // Resolve page 1 (200 sessions); page 2 is now in flight -> still not ready!
      page1Def.resolve(page1);
      await flushMicrotasks();
      assert.equal(client.listSessionsCalls.length, 2);
      assert.equal(client.listSessionsCalls[1].updatedBeforeSessionId, 's-200');
      assert.ok(client.listSessionsCalls[1].updatedBeforeMs);
      assert.equal(h.context.headsReady(), false);
      assert.equal(h.source.probe().ok, false);
      assert.equal(h.source.probe().rootPath, join('/mock/.grok/agent-host-daemon', '__no-snapshot__'));

      // Resolve page 2 (50 sessions < 200 -> sweep completes!)
      page2Def.resolve(page2);
      await flushMicrotasks();

      assert.equal(h.context.headsReady(), true);
      assert.deepEqual(h.source.probe(), { ok: true, rootPath: '/mock/.grok/agent-host-daemon' });
      assert.notEqual(h.source.indexSignal(), 0);

      const metas = h.source.listSessions();
      // 250 swept - 1 deleted (s-150) + 1 added (s-brand-new) = 250
      assert.equal(metas.length, 250);
      const byId = new Map(metas.map(m => [m.ref.sessionId, m]));
      assert.equal(byId.get('s-5')?.title, 'Live Renamed');
      assert.equal(byId.get('s-5')?.status, 'generating');
      assert.equal(byId.has('s-brand-new'), true);
      assert.equal(byId.has('s-250'), true);
      assert.equal(byId.has('s-150'), false);
      assert.equal(h.source.hasSession('s-150'), false);
      assert.equal(h.context.knownMissing().has('s-150'), true);
    }
    finally {
      h.context.stop();
    }
  });

  it('1b. deep ListSessions sweep enforces 5-page / 500-root cap and filters child sessions from listSessions while marking running subagents on root', async () => {
    const pages: GrokBuildSessionSummary[][] = [];
    for (let p = 0; p < 7; p++) {
      pages.push(makeSessions(200, 'r', p * 200 + 1));
    }
    // Inject a running child session under r-1 on page 0
    pages[0].push({
      sessionId: 'child-1',
      title: 'Subagent task',
      status: 'RUNNING',
      parent: { parentSessionId: 'r-1' },
      updatedAt: new Date(1_700_000_000_000).toISOString(),
    });

    let pageCall = 0;
    const h = createHarness({
      clientFactory: (d) => {
        const c = new MockGrokBuildClient(d);
        c.onListSessions = async () => pages[pageCall++] ?? [];
        return c;
      },
    });

    try {
      h.context.start();
      await flushMicrotasks();

      const client = h.createdClients[0];
      // Stops at 500 roots (3 pages of 200 = 600 >= 500, capped at 500 roots, never exceeds 5 pages)
      assert.ok(client.listSessionsCalls.length <= 5);
      const listed = h.source.listSessions();
      assert.equal(listed.length, 500, 'root sessions capped at 500');
      assert.equal(listed.some(m => m.ref.sessionId === 'child-1'), false, 'child sessions excluded from listSessions');
      const root1 = listed.find(m => m.ref.sessionId === 'r-1');
      assert.equal(root1?.status, 'generating', 'running child marks root as generating');
      assert.deepEqual(h.source.listSessionHeads().map(m => m.ref.sessionId), listed.map(m => m.ref.sessionId));
    }
    finally {
      h.context.stop();
    }
  });

  it('2. merge-only reconnect: WatchSessions reconnect 50-item snapshot preserves #51-#250; explicit deleted removes session and marks knownMissing', async () => {
    const all250 = makeSessions(250, 's', 1);
    const h = createHarness({
      clientFactory: (d) => {
        const c = new MockGrokBuildClient(d);
        c.onListSessions = async (opts) => {
          if (opts?.updatedBeforeSessionId === undefined)
            return all250.slice(0, 200);
          return all250.slice(200, 250);
        };
        return c;
      },
    });

    try {
      h.context.start();
      await flushMicrotasks();

      const client = h.createdClients[0];
      assert.equal(h.source.listSessions().length, 250);
      assert.equal(client.watchStreams.length, 1);

      // Simulate WatchSessions drop -> reconnects after 1000ms backoff[0]
      client.watchStreams[0].fail(new GrokBuildTransientError('stream reset'));
      await h.clock.advance(999);
      assert.equal(client.watchStreams.length, 1, 'should wait for backoff[0] = 1000ms');
      await h.clock.advance(1);
      assert.equal(client.watchStreams.length, 2, 'WatchSessions should reconnect at 1000ms');

      // Reconnect emits ONLY top 50 snapshot with an updated title on s-1
      const top50 = all250.slice(0, 50).map(s =>
        s.sessionId === 's-1' ? { ...s, title: 'Updated After Reconnect' } : s,
      );
      client.watchStreams[1].emit({ snapshot: { sessions: top50 } });

      // Sessions #51-#250 MUST remain intact!
      const afterReconnect = h.source.listSessions();
      assert.equal(afterReconnect.length, 250);
      assert.equal(afterReconnect.find(m => m.ref.sessionId === 's-1')?.title, 'Updated After Reconnect');
      assert.ok(afterReconnect.find(m => m.ref.sessionId === 's-51'));
      assert.ok(afterReconnect.find(m => m.ref.sessionId === 's-250'));

      // Explicit deleted event removes s-200 and records it in knownMissing
      const idxBefore = h.source.indexSignal();
      client.watchStreams[1].emit({ deleted: 's-200' });
      assert.equal(h.source.listSessions().length, 249);
      assert.equal(h.source.hasSession('s-200'), false);
      assert.equal(h.context.knownMissing().has('s-200'), true);
      assert.notEqual(h.source.indexSignal(), idxBefore);
      // Other sessions stay optimistic true
      assert.equal(h.source.hasSession('unseen-remote-session'), true);
    }
    finally {
      h.context.stop();
    }
  });

  it('3. offline sentinel & daemon PID change (Review Focus #3): __offline__ when absent; PID change closes old client, resets model catalog while preserving modelSelections and #51-#250 mid-bootstrap, and rebuilds streams', async () => {
    const all250 = makeSessions(250, 's', 1);
    const page1Hold = deferred<GrokBuildSessionSummary[]>();

    const h = createHarness({
      daemon: makeDaemon(1001, 'start-1'),
      clientFactory: (d) => {
        const c = new MockGrokBuildClient(d);
        c.onListSessions = async (opts) => {
          if (opts?.updatedBeforeSessionId === undefined) {
            if (d.pid === 2002)
              return await page1Hold.promise;
            return all250.slice(0, 200);
          }
          return all250.slice(200, 250);
        };
        c.onListModels = async () => ({
          defaultModelId: d.pid === 1001 ? 'model-old' : 'model-new',
          models: [{ modelId: d.pid === 1001 ? 'model-old' : 'model-new', displayName: `Model ${d.pid}` }],
        });
        return c;
      },
    });

    try {
      h.context.setActiveSession('s-1');
      h.context.start();
      await flushMicrotasks();

      const client1 = h.createdClients[0];
      assert.equal(h.context.connected(), true);
      assert.equal(h.source.probe().ok, true);
      assert.equal(client1.watchStreams.length, 1);
      assert.equal(client1.attachStreams.length, 1);
      assert.equal(client1.interactionStreams.length, 1);

      // Populate model catalog cache + sticky per-session model selection
      const cat1 = await h.context.refreshModelCatalog();
      assert.equal(cat1?.defaultOptionId, 'model-old');
      assert.equal(h.context.catalogSnapshot()?.defaultOptionId, 'model-old');
      h.context.modelSelections.setSelection('s-1', { id: 'custom-model', label: 'Custom Model' });

      // Phase A: daemon disappears -> offline sentinel & connected = false
      h.setDaemon(null);
      h.context.checkDaemon();
      assert.equal(h.context.connected(), false);
      assert.equal(client1.closed, true, 'old client must be closed when daemon disappears');
      const offlineProbe = h.source.probe();
      assert.equal(offlineProbe.ok, false);
      assert.ok(offlineProbe.rootPath.endsWith('__offline__'), `expected __offline__ sentinel, got ${offlineProbe.rootPath}`);

      // Phase B: daemon restarts with new PID -> gate page 1 and verify mid-bootstrap invariants!
      h.setDaemon(makeDaemon(2002, 'start-2'));
      h.context.checkDaemon();
      await flushMicrotasks();

      const client2 = h.createdClients[1];
      assert.ok(client2, 'new client should be created for new PID');
      assert.equal(client2.daemon.pid, 2002);
      assert.equal(h.context.connected(), true);
      assert.equal(h.context.catalogSnapshot(), null, 'model catalog cache must reset on PID change');
      assert.deepEqual(
        h.context.modelSelections.selectionFor('s-1'),
        { id: 'custom-model', label: 'Custom Model' },
        'modelSelections must persist across PID change',
      );
      assert.equal(client2.watchStreams.length, 1);
      assert.equal(client2.attachStreams.length, 1, 'active session AttachSession rebuilt on new daemon');
      assert.equal(client2.interactionStreams.length, 1, 'active session WatchSessionInteractions rebuilt');

      // Emit a 50-item WatchSessions snapshot on client2 WHILE client2's deep sweep is still pending
      client2.watchStreams[0].emit({ snapshot: { sessions: all250.slice(0, 50) } });
      assert.equal(h.context.headsReady(), false, 'headsReady stays false until new daemon deep sweep finishes');
      assert.equal(h.source.probe().ok, false);
      assert.ok(
        h.source.probe().rootPath.endsWith('__no-snapshot__'),
        `probe must stay __no-snapshot__ mid-PID-bootstrap, got ${h.source.probe().rootPath}`,
      );
      assert.equal(
        h.source.listSessions().length,
        250,
        'sessions #51-#250 must survive client2 50-item WatchSessions snapshot while deep sweep is pending',
      );

      // Now resolve client2's deep sweep -> probe flips ok:true with all 250 sessions intact
      page1Hold.resolve(all250.slice(0, 200));
      await flushMicrotasks();
      assert.equal(h.context.headsReady(), true);
      assert.equal(h.source.probe().ok, true);
      assert.equal(h.source.listSessions().length, 250);

      // Direct PID jump without going through null first also closes old client & resets catalog
      const cat2 = await h.context.refreshModelCatalog();
      assert.equal(cat2?.defaultOptionId, 'model-new');
      h.setDaemon(makeDaemon(3003, 'start-3'));
      h.context.checkDaemon();
      await flushMicrotasks();

      assert.equal(client2.closed, true, 'direct PID jump must close previous client');
      assert.equal(h.createdClients.length, 3);
      assert.equal(h.context.catalogSnapshot(), null);
      assert.deepEqual(h.context.modelSelections.selectionFor('s-1'), { id: 'custom-model', label: 'Custom Model' });
    }
    finally {
      h.context.stop();
    }
  });

  it('3b. marks connected=false and __offline__ after 3 consecutive failures with backoff [1s, 2s, 5s, 10s]', async () => {
    let infoAttempts = 0;
    const h = createHarness({
      clientFactory: (d) => {
        const c = new MockGrokBuildClient(d);
        c.onGetDaemonInfo = async () => {
          infoAttempts++;
          throw new GrokBuildTransientError(`fail #${infoAttempts}`);
        };
        return c;
      },
    });

    try {
      h.context.start();
      await flushMicrotasks();
      assert.equal(infoAttempts, 1);
      assert.equal(h.context.connected(), false);

      // Backoff[0] = 1000ms -> attempt 2
      await h.clock.advance(1_000);
      assert.equal(infoAttempts, 2);

      // Backoff[1] = 2000ms -> attempt 3 -> consecutiveFailures = 3 -> offline sentinel
      await h.clock.advance(2_000);
      assert.equal(infoAttempts, 3);
      assert.equal(h.context.connected(), false);
      assert.ok(h.source.probe().rootPath.endsWith('__offline__'));
      assert.match(h.context.lastError() ?? '', /fail #3/);

      // Backoff[2] = 5000ms -> attempt 4
      await h.clock.advance(4_999);
      assert.equal(infoAttempts, 3);
      await h.clock.advance(1);
      assert.equal(infoAttempts, 4);

      // Backoff[3] = 10000ms -> attempt 5
      await h.clock.advance(9_999);
      assert.equal(infoAttempts, 4);
      await h.clock.advance(1);
      assert.equal(infoAttempts, 5);
    }
    finally {
      h.context.stop();
    }
  });

  it('4a. default WatchSessions stays open indefinitely with zero keepalive frames (matching real local daemon behavior)', async () => {
    const h = createHarness({
      clientFactory: (d) => {
        const c = new MockGrokBuildClient(d);
        c.onListSessions = async () => makeSessions(2);
        return c;
      },
    });

    try {
      h.context.setActiveSession('s-1');
      h.context.start();
      await flushMicrotasks();

      const client = h.createdClients[0];
      assert.equal(client.watchStreams.length, 1);
      assert.equal(h.context.connected(), true);

      // Advance 10 minutes with ZERO keepalive frames on WatchSessions -> must NOT spuriously reconnect or go offline.
      for (let i = 0; i < 20; i++)
        await h.clock.advance(30_000);

      assert.equal(client.watchStreams.length, 1, 'default WatchSessions must not reconnect on idle silence');
      assert.equal(client.watchStreams[0].closed, false);
      assert.equal(h.context.connected(), true);
    }
    finally {
      h.context.stop();
    }
  });

  it('4. keepalive watchdog scoping: opt-in watchKeepaliveTimeoutMs reconnects WatchSessions on silence, while WatchSessionInteractions stays open indefinitely with zero events and is the sole source of pendingInteractions', async () => {
    const h = createHarness({
      watchKeepaliveTimeoutMs: 45_000,
      clientFactory: (d) => {
        const c = new MockGrokBuildClient(d);
        c.onListSessions = async () => makeSessions(2);
        return c;
      },
    });

    try {
      h.context.setActiveSession('s-1');
      h.context.start();
      await flushMicrotasks();

      const client = h.createdClients[0];
      assert.equal(client.watchStreams.length, 1);
      assert.equal(client.interactionStreams.length, 1);
      assert.equal(client.attachStreams.length, 1);

      // Keepalive on WatchSessions resets its watchdog
      await h.clock.advance(30_000);
      client.watchStreams[0].emit({ keepalive: {} });
      await h.clock.advance(30_000);
      assert.equal(client.watchStreams.length, 1, 'keepalive must reset WatchSessions watchdog');
      assert.equal(client.interactionStreams.length, 1);

      // Silence for 45s on WatchSessions -> triggers reconnect
      await h.clock.advance(15_000);
      assert.equal(client.watchStreams[0].closed, true, 'stalled WatchSessions must be closed by watchdog');
      assert.equal(client.watchStreams.length, 2, 'WatchSessions must reconnect on keepalive timeout');

      // Advance 10 minutes with ZERO events on WatchSessionInteractions -> NEVER times out or reconnects!
      for (let i = 0; i < 20; i++) {
        await h.clock.advance(30_000);
        client.watchStreams[client.watchStreams.length - 1].emit({ keepalive: {} });
      }
      assert.equal(client.interactionStreams.length, 1, 'WatchSessionInteractions must NEVER have a keepalive watchdog');
      assert.equal(client.interactionStreams[0].closed, false);

      // Stream 2 turnAwaitingInput must NOT populate pendingInteractions
      client.attachStreams[0].emit({
        turnAwaitingInput: {
          interactionId: 'fake-from-attach',
          execApproval: { operation: { type: 'SHELL', command: 'ls' } },
        },
      });
      assert.deepEqual(h.context.pendingInteractions('s-1'), []);

      // Stream 3 snapshot & state are the sole source of truth for pendingInteractions
      const pending1: GrokBuildPendingInteraction = {
        interactionId: 'int-1',
        sessionId: 's-1',
        execApproval: { operation: { type: 'SHELL', command: 'pnpm test' } },
      };
      let changes = 0;
      const off = h.context.onChange(() => { changes++; });
      client.interactionStreams[0].emit({ snapshot: { interactions: [pending1] } });
      assert.equal(h.context.pendingInteractions('s-1').length, 1);
      assert.equal(h.context.getPendingInteraction('s-1', 'int-1')?.interactionId, 'int-1');
      assert.ok(changes >= 1);

      // Stream 3 state replaces the table completely
      client.interactionStreams[0].emit({ state: { interactions: [] } });
      assert.deepEqual(h.context.pendingInteractions('s-1'), []);
      assert.equal(h.context.getPendingInteraction('s-1', 'int-1'), undefined);
      off();
    }
    finally {
      h.context.stop();
    }
  });

  it('5. atomic LiveTurnOverlay handoff & 150ms delta throttle: reply never vanishes on turnSettled before GetSessionBlobs resolves, clears atomically once decoded, and obeys 15s fallback', async () => {
    let clientRef!: MockGrokBuildClient;
    let blobGate: Deferred<void> | null = null;

    const h = createHarness({
      deltaThrottleMs: 150,
      settledOverlayFallbackMs: 15_000,
      clientFactory: (d) => {
        const c = new MockGrokBuildClient(d);
        clientRef = c;
        c.onListSessions = async () => makeSessions(1);
        c.onGetSessionBlobs = async (_sid, blobIds) => {
          if (blobGate)
            await blobGate.promise;
          const found: Array<{ blobId: string; data: string }> = [];
          for (const id of blobIds) {
            const data = c.blobs.get(id);
            if (data)
              found.push({ blobId: id, data });
          }
          return { blobs: found };
        };
        return c;
      },
    });

    try {
      h.context.setActiveSession('s-1');
      h.context.start();
      await flushMicrotasks();

      const turn0Blob = makeTurnBlobs(clientRef.blobs, {
        userText: 'First prompt',
        assistantText: 'First reply',
        userMessageId: 'u-0',
        ts: 1_700_000_001_000,
      });
      const turn1Blob = makeTurnBlobs(clientRef.blobs, {
        userText: 'Second prompt',
        assistantText: 'Hello world!',
        userMessageId: 'u-1',
        routedModel: 'Grok 4.7 High',
        ts: 1_700_000_002_000,
      });

      const attach = clientRef.attachStreams[0];
      attach.emit({ conversationState: { turns: [turn0Blob], mode: 'AGENT_MODE_AGENT' } });
      await flushMicrotasks();

      assert.equal(h.source.projectSession('s-1').length, 2);
      assert.equal(h.source.readIndex('s-1').length, 2);

      // Start turn 1 and stream rapid textDelta chunks within 150ms window
      const indexSigBeforeTurn = h.source.indexSignal();
      attach.emit({ turnStarted: { turnId: 'turn-1', userMessageId: 'u-1' } });
      attach.emit({ interactionUpdate: { userMessageAppended: { text: 'Second prompt', messageId: 'u-1' } } });
      attach.emit({ interactionUpdate: { routedModel: { displayName: 'Grok 4.7 High' } } });

      let deltaNotifies = 0;
      const off = h.context.onChange(() => { deltaNotifies++; });
      const sigBeforeDeltas = h.source.changeSignal();

      // Advance past throttle window so first delta is leading-edge
      await h.clock.advance(200);
      attach.emit({ interactionUpdate: { textDelta: { text: 'Hello' } } });
      const sigAfterFirst = h.source.changeSignal();
      assert.equal(sigAfterFirst, sigBeforeDeltas + 1, 'leading delta bumps signal once');

      // 3 rapid deltas within 50ms -> throttled (no signal bump until 150ms)
      await h.clock.advance(10);
      attach.emit({ interactionUpdate: { textDelta: { text: ' ' } } });
      await h.clock.advance(10);
      attach.emit({ interactionUpdate: { textDelta: { text: 'world' } } });
      await h.clock.advance(10);
      attach.emit({ interactionUpdate: { textDelta: { text: '!' } } });
      assert.equal(h.source.changeSignal(), sigAfterFirst, 'rapid deltas inside 150ms window must be throttled');
      assert.equal(deltaNotifies, 1);

      // Advance remaining 120ms -> coalesced trailing flush fires ONCE
      await h.clock.advance(120);
      assert.equal(h.source.changeSignal(), sigAfterFirst + 1);
      assert.equal(deltaNotifies, 2);
      // Body deltas must NEVER churn indexSignal
      assert.equal(h.source.indexSignal(), indexSigBeforeTurn);

      const duringTurn = h.source.projectSession('s-1');
      assert.equal(duringTurn.length, 4);
      assert.equal((duringTurn[3] as AssistantMessage).text, 'Hello world!');
      assert.equal(h.source.readIndex('s-1').length, 4);

      // Gate GetSessionBlobs so turnSettled + conversationState arrive BEFORE blobs finish decoding
      blobGate = deferred<void>();
      attach.emit({ turnSettled: { turnId: 'turn-1', outcome: 'AGENT_HOST_TURN_OUTCOME_COMPLETED' } });

      // Reply MUST still be visible after turnSettled (never vanishes or shrinks readIndex!)
      const afterSettled = h.source.projectSession('s-1');
      assert.equal(afterSettled.length, 4);
      assert.equal((afterSettled[3] as AssistantMessage).text, 'Hello world!');
      assert.equal(h.source.readIndex('s-1').length, 4);
      assert.equal(h.context.sessionSnapshot('s-1')?.overlays.length, 1);
      assert.equal(h.context.sessionSnapshot('s-1')?.overlays[0].settled, true);

      // conversationState arrives with turn1Blob, but GetSessionBlobs is still pending -> overlay stays!
      attach.emit({ conversationState: { turns: [turn0Blob, turn1Blob], mode: 'AGENT_MODE_AGENT' } });
      await flushMicrotasks();
      assert.equal(h.source.projectSession('s-1').length, 4);
      assert.equal(h.context.sessionSnapshot('s-1')?.overlays.length, 1);

      // Resolve GetSessionBlobs -> atomic swap: persisted turn1 appears AND overlay clears in the SAME update!
      const prevGate = blobGate;
      blobGate = null;
      prevGate.resolve();
      await flushMicrotasks();

      const snapAfterSwap = h.context.sessionSnapshot('s-1');
      assert.equal(snapAfterSwap?.turns.length, 2);
      assert.equal(snapAfterSwap?.overlays.length, 0, 'settled overlay must clear atomically on decode completion');
      assert.equal(snapAfterSwap?.routedModelDisplayName, 'Grok 4.7 High');
      const afterSwap = h.source.projectSession('s-1');
      assert.equal(afterSwap.length, 4);
      assert.equal((afterSwap[2] as HumanMessage).text, 'Second prompt');
      assert.equal((afterSwap[3] as AssistantMessage).text, 'Hello world!');

      // Orphaned settled overlay fallback cleanup after 15s
      attach.emit({ turnStarted: { turnId: 'turn-orphan' } });
      attach.emit({ interactionUpdate: { textDelta: { text: 'Interrupted partial' } } });
      attach.emit({ turnSettled: { turnId: 'turn-orphan', outcome: 'AGENT_HOST_TURN_OUTCOME_INTERRUPTED' } });
      assert.equal(h.context.sessionSnapshot('s-1')?.overlays.length, 1);
      await h.clock.advance(14_999);
      assert.equal(h.context.sessionSnapshot('s-1')?.overlays.length, 1);
      await h.clock.advance(1);
      assert.equal(h.context.sessionSnapshot('s-1')?.overlays.length, 0, '15s fallback must clean up orphaned settled overlay');
      off();
    }
    finally {
      h.context.stop();
    }
  });

  it('6. pinned startTurnOffset, active full backfill without redundant AttachSession, inactive short-stream ensureSessionSteps, too-large cap, and empty draft vs unloaded', async () => {
    let clientRef!: MockGrokBuildClient;
    let forceBlobsTooLarge = false;

    const h = createHarness({
      initialTailTurns: 20,
      maxCachedSessions: 8,
      shortStreamTimeoutMs: 10_000,
      clientFactory: (d) => {
        const c = new MockGrokBuildClient(d);
        clientRef = c;
        c.onListSessions = async () => makeSessions(12);
        c.onGetSessionBlobs = async (_sid, blobIds) => {
          if (forceBlobsTooLarge)
            throw new GrokBuildTooLargeError('/agent.v1.AgentHostService/GetSessionBlobs', 64 * 1024 * 1024);
          const found: Array<{ blobId: string; data: string }> = [];
          for (const id of blobIds) {
            const data = c.blobs.get(id);
            if (data)
              found.push({ blobId: id, data });
          }
          return { blobs: found };
        };
        return c;
      },
    });

    try {
      h.context.setActiveSession('s-1');
      h.context.start();
      await flushMicrotasks();

      // Unloaded session throws GrokBuildNotReadyError (and bubbleSizes/sessionBodySignal return empty safely)
      assert.throws(() => h.source.projectSession('s-1'), GrokBuildNotReadyError);
      assert.throws(() => h.source.readIndex('s-1'), GrokBuildNotReadyError);
      assert.equal(h.source.bubbleSizes('s-1').size, 0);
      assert.equal(h.source.sessionBodySignal('s-1'), '');

      // Build 31 turns for s-1
      const turnBlobs: string[] = [];
      for (let i = 0; i < 31; i++) {
        turnBlobs.push(makeTurnBlobs(clientRef.blobs, {
          userText: `Prompt ${i}`,
          assistantText: `Reply ${i}`,
          userMessageId: `u-${i}`,
          ts: 1_700_000_000_000 + i * 1000,
        }));
      }

      // First load of 30-turn session -> pins startTurnOffset = 10
      const attach = clientRef.attachStreams[0];
      attach.emit({ conversationState: { turns: turnBlobs.slice(0, 30) } });
      await flushMicrotasks();

      assert.equal(h.context.turnsStartOffset('s-1'), 10);
      assert.equal(h.source.hasEarlierHistory('s-1'), true);
      assert.equal(h.source.earlierUnavailableReason('s-1'), undefined);
      assert.equal(h.source.sessionSourceKey('s-1'), 'partial:10');
      assert.equal(h.source.projectSession('s-1').length, 40, '20 tail turns * 2 messages = 40');
      assert.equal(h.source.bubbleSizes('s-1').size, 40);
      assert.notEqual(h.source.sessionBodySignal('s-1'), '');

      // Adding turn 31 MUST keep startTurnOffset pinned at 10 (never slides to 11!)
      attach.emit({ conversationState: { turns: turnBlobs.slice(0, 31) } });
      await flushMicrotasks();

      assert.equal(h.context.turnsStartOffset('s-1'), 10);
      assert.equal(h.source.sessionSourceKey('s-1'), 'partial:10');
      assert.equal(h.source.projectSession('s-1').length, 42, '21 turns [10..31) * 2 = 42');

      // Active-session full:true backfill MUST reuse Stream 2 cached turns[] (ZERO extra AttachSession calls!)
      const attachCountBeforeFull = clientRef.attachStreams.length;
      const fullStatus = await h.context.ensureSessionSteps('s-1', { full: true });
      assert.equal(fullStatus, 'ok');
      assert.equal(clientRef.attachStreams.length, attachCountBeforeFull, 'must NOT open redundant AttachSession for active session');
      assert.equal(h.context.turnsStartOffset('s-1'), 0);
      assert.equal(h.source.hasEarlierHistory('s-1'), false);
      assert.equal(h.source.sessionSourceKey('s-1'), 'full');
      assert.equal(h.source.projectSession('s-1').length, 62, 'all 31 turns * 2 = 62');

      // Inactive session ensureSessionSteps: opens bounded short-stream, closes on first frame, NEVER changes activeSessionId
      const p1 = h.context.ensureSessionSteps('s-2');
      const p2 = h.context.ensureSessionSteps('s-2'); // single-flight dedup!
      await flushMicrotasks();

      const s2Streams = clientRef.attachStreams.filter(s => s.sessionId === 's-2');
      assert.equal(s2Streams.length, 1, 'concurrent ensureSessionSteps must single-flight deduplicate');
      assert.equal(h.context.activeSessionId(), 's-1', 'inactive ensureSessionSteps must NEVER alter activeSessionId');

      // Emit empty draft conversationState (turns: [])
      s2Streams[0].emit({ conversationState: { turns: [] } });
      const [r1, r2] = await Promise.all([p1, p2]);
      assert.equal(r1, 'ok');
      assert.equal(r2, 'ok');
      assert.equal(s2Streams[0].closed, true, 'short-stream must close immediately on first conversationState frame');
      assert.equal(h.context.activeSessionId(), 's-1');

      // Empty loaded draft (turns: []) returns [] WITHOUT throwing GrokBuildNotReadyError!
      assert.deepEqual(h.source.projectSession('s-2'), []);
      assert.deepEqual(h.source.readIndex('s-2'), []);
      assert.equal(h.source.sessionSourceKey('s-2'), 'full');

      // Inactive session with 30 distinct turns hitting GrokBuildTooLargeError on full:true keeps readable tail + partial-cap:10
      const s3TurnBlobs: string[] = [];
      for (let i = 0; i < 30; i++) {
        s3TurnBlobs.push(makeTurnBlobs(clientRef.blobs, {
          userText: `S3 Prompt ${i}`,
          assistantText: `S3 Reply ${i}`,
          userMessageId: `s3-u-${i}`,
          ts: 1_700_100_000_000 + i * 1000,
        }));
      }
      const p3 = h.context.ensureSessionSteps('s-3');
      await flushMicrotasks();
      const s3Stream = clientRef.attachStreams.find(s => s.sessionId === 's-3')!;
      s3Stream.emit({ conversationState: { turns: s3TurnBlobs } });
      assert.equal(await p3, 'ok');
      assert.equal(h.source.sessionSourceKey('s-3'), 'partial:10');

      forceBlobsTooLarge = true;
      const p3Full = h.context.ensureSessionSteps('s-3', { full: true });
      await flushMicrotasks();
      const s3FullStream = clientRef.attachStreams.filter(s => s.sessionId === 's-3').at(-1);
      if (s3FullStream && !s3FullStream.closed)
        s3FullStream.emit({ conversationState: { turns: s3TurnBlobs } });
      assert.equal(await p3Full, 'too-large');
      forceBlobsTooLarge = false;

      assert.equal(h.source.hasEarlierHistory('s-3'), false);
      assert.equal(h.source.earlierUnavailableReason('s-3'), 'too_large');
      assert.equal(h.source.sessionSourceKey('s-3'), 'partial-cap:10');
      assert.equal(h.source.projectSession('s-3').length, 40, 'readable tail stays intact after too-large backfill');

      // Short-stream 10s timeout -> returns 'transient' and closes stream
      const pTimeout = h.context.ensureSessionSteps('s-4');
      await flushMicrotasks();
      const s4Stream = clientRef.attachStreams.find(s => s.sessionId === 's-4')!;
      assert.equal(s4Stream.closed, false);
      await h.clock.advance(10_000);
      assert.equal(await pTimeout, 'transient');
      assert.equal(s4Stream.closed, true, 'timed-out short-stream must be closed');

      // Short-stream NotFound -> returns 'not-found' and marks knownMissing
      const pMissing = h.context.ensureSessionSteps('s-missing');
      await flushMicrotasks();
      const sMissingStream = clientRef.attachStreams.find(s => s.sessionId === 's-missing')!;
      sMissingStream.fail(new GrokBuildNotFoundError('session not found'));
      assert.equal(await pMissing, 'not-found');
      assert.equal(h.context.knownMissing().has('s-missing'), true);
      assert.equal(h.source.hasSession('s-missing'), false);

      // LRU eviction at maxCachedSessions = 8 never evicts activeSessionId ('s-1')
      for (let i = 5; i <= 12; i++) {
        const sid = `s-${i}`;
        const p = h.context.ensureSessionSteps(sid);
        await flushMicrotasks();
        const st = clientRef.attachStreams.filter(s => s.sessionId === sid).at(-1)!;
        st.emit({ conversationState: { turns: [] } });
        assert.equal(await p, 'ok');
      }
      assert.notEqual(h.context.sessionSnapshot('s-1'), null, 'active session must never be evicted by LRU');
      assert.equal(h.context.sessionSnapshot('s-2'), null, 'oldest inactive session must be evicted when > maxCachedSessions');
    }
    finally {
      h.context.stop();
    }
  });

  it('7. helpers: optimistic sessions, queuedTurns reconciliation, mode overrides, includeProcess:false sourceKey, auth error offline, and getGrokBuildContext keying', async () => {
    const h = createHarness({
      includeProcess: false,
      clientFactory: (d) => {
        const c = new MockGrokBuildClient(d);
        c.onListSessions = async () => makeSessions(1);
        return c;
      },
    });

    try {
      h.context.start();
      await flushMicrotasks();

      const client = h.createdClients[0];

      // Optimistic session appears immediately before WatchSessions emits added
      h.context.addOptimisticSession({
        sessionId: 's-opt',
        title: 'New Chat',
        status: 'IDLE',
        workspace: { workspacePaths: ['/repo/app'] },
        updatedAt: new Date(1_700_000_999_000).toISOString(),
      });
      assert.ok(h.source.listSessions().some(m => m.ref.sessionId === 's-opt'));

      // Queued turn tracking and reconciliation when turn starts
      h.context.noteQueuedTurn('s-1', 'q-turn-1', 'Follow up message');
      assert.deepEqual(
        h.context.queuedTurns('s-1').map(q => ({ turnId: q.turnId, text: q.text })),
        [{ turnId: 'q-turn-1', text: 'Follow up message' }],
      );
      client.watchStreams[0].emit({
        updated: { sessionId: 's-1', status: 'RUNNING', runningTurnId: 'q-turn-1', queuedTurnIds: [] },
      });
      assert.deepEqual(h.context.queuedTurns('s-1'), []);

      // Mode override
      assert.equal(h.context.modeOverride('s-1'), undefined);
      h.context.setModeOverride('s-1', 'plan');
      assert.equal(h.context.modeOverride('s-1'), 'plan');

      // includeProcess: false appends :no-process suffix
      assert.equal(h.source.sessionSourceKey('s-1'), 'full:no-process');

      // Auth error immediately transitions offline
      client.watchStreams[0].fail(new GrokBuildAuthError('signed out'));
      assert.equal(h.context.connected(), false);
      assert.ok(h.source.probe().rootPath.endsWith('__offline__'));

      // getGrokBuildContext keys by IdeKind without hardcoding or casting
      const ctxA1 = getGrokBuildContext('antigravity');
      const ctxA2 = getGrokBuildContext('antigravity');
      const ctxB = getGrokBuildContext('grok-build');
      assert.equal(ctxA1, ctxA2);
      assert.notEqual(ctxA1, ctxB);
    }
    finally {
      h.context.stop();
      // Every timer must be cleaned up on stop()
      assert.equal(h.clock.activeCount(), 0, 'stop() must clear all timers');
    }
  });

  it('8. queued second LiveTurnOverlay survives first turn persistence; thinkingDelta & live tool calls project cleanly; keyed projectSession & bubbleSizes copy safety', async () => {
    let clientRef!: MockGrokBuildClient;
    let blobGate: Deferred<void> | null = null;

    const h = createHarness({
      deltaThrottleMs: 150,
      clientFactory: (d) => {
        const c = new MockGrokBuildClient(d);
        clientRef = c;
        c.onListSessions = async () => makeSessions(1);
        c.onGetSessionBlobs = async (_sid, blobIds) => {
          if (blobGate)
            await blobGate.promise;
          const found: Array<{ blobId: string; data: string }> = [];
          for (const id of blobIds) {
            const data = c.blobs.get(id);
            if (data)
              found.push({ blobId: id, data });
          }
          return { blobs: found };
        };
        return c;
      },
    });

    try {
      h.context.setActiveSession('s-1');
      h.context.start();
      await flushMicrotasks();

      const t0 = makeTurnBlobs(clientRef.blobs, { userText: 'Q0', assistantText: 'A0', userMessageId: 'm0' });
      const t1 = makeTurnBlobs(clientRef.blobs, { userText: 'Q1', assistantText: 'A1', userMessageId: 'm1' });

      const attach = clientRef.attachStreams[0];
      attach.emit({ conversationState: { turns: [t0] } });
      await flushMicrotasks();

      // Turn 1 streams thinking, tool, and text, then settles while blobs are gated
      attach.emit({ turnStarted: { turnId: 'turn-1', userMessageId: 'm1' } });
      attach.emit({ interactionUpdate: { userMessageAppended: { text: 'Q1', messageId: 'm1' } } });
      attach.emit({ interactionUpdate: { thinkingDelta: { text: 'Checking files...' } } });
      attach.emit({ interactionUpdate: { thinkingCompleted: { durationMs: 320 } } });
      attach.emit({ interactionUpdate: { toolCallStarted: { toolCallId: 'tc-1', toolName: 'read', path: 'src/a.ts' } } });
      attach.emit({ interactionUpdate: { toolCallCompleted: { toolCallId: 'tc-1', toolName: 'read', path: 'src/a.ts', status: 'completed' } } });
      attach.emit({ interactionUpdate: { textDelta: { text: 'A1' } } });
      attach.emit({ turnSettled: { turnId: 'turn-1' } });

      // Turn 2 starts BEFORE Turn 1's conversationState finishes decoding
      blobGate = deferred<void>();
      attach.emit({ turnStarted: { turnId: 'turn-2', userMessageId: 'm2' } });
      attach.emit({ interactionUpdate: { userMessageAppended: { text: 'Q2', messageId: 'm2' } } });
      attach.emit({ interactionUpdate: { textDelta: { text: 'Streaming A2' } } });

      // Emit conversationState containing [t0, t1]
      attach.emit({ conversationState: { turns: [t0, t1] } });
      await flushMicrotasks();
      assert.equal(h.context.sessionSnapshot('s-1')?.overlays.length, 2);

      // Resolve blobs: Turn 1 clears atomically, Turn 2 overlay MUST survive intact!
      const gate = blobGate;
      blobGate = null;
      gate.resolve();
      await flushMicrotasks();

      const snap = h.context.sessionSnapshot('s-1')!;
      assert.equal(snap.turns.length, 2);
      assert.equal(snap.overlays.length, 1);
      assert.equal(snap.overlays[0].turnId, 'turn-2');
      assert.equal(snap.overlays[0].assistantText, 'Streaming A2');

      // Keyed projectSession(sid, ids) and mutation-safe bubbleSizes
      const allMsgs = h.source.projectSession('s-1');
      const subset = h.source.projectSession('s-1', [allMsgs[0].id]);
      assert.equal(subset.length, 1);
      assert.equal(subset[0].id, allMsgs[0].id);

      const sizes1 = h.source.bubbleSizes('s-1');
      const origSize = sizes1.get(allMsgs[0].id);
      sizes1.set(allMsgs[0].id, 0);
      assert.equal(h.source.bubbleSizes('s-1').get(allMsgs[0].id), origSize, 'mutating returned Map must not corrupt cache');
      assert.deepEqual(h.source.enrichMeta(h.source.listSessions()[0]), h.source.listSessions()[0]);
    }
    finally {
      h.context.stop();
    }
  });

  it('9. sessionGen guard prevents superseded partial ensureSessionSteps from clobbering newer full backfill; 60s background deep sweep prunes removed sessions', async () => {
    let clientRef!: MockGrokBuildClient;
    let currentServerSessions = makeSessions(3);
    const partialGate = deferred<void>();
    let blobCallNum = 0;

    const h = createHarness({
      initialTailTurns: 2,
      clientFactory: (d) => {
        const c = new MockGrokBuildClient(d);
        clientRef = c;
        c.onListSessions = async () => currentServerSessions;
        c.onGetSessionBlobs = async (_sid, blobIds) => {
          blobCallNum++;
          // Delay ONLY the first (partial) load so full load overtakes it
          if (blobCallNum === 1)
            await partialGate.promise;
          const found: Array<{ blobId: string; data: string }> = [];
          for (const id of blobIds) {
            const data = c.blobs.get(id);
            if (data)
              found.push({ blobId: id, data });
          }
          return { blobs: found };
        };
        return c;
      },
    });

    try {
      h.context.start();
      await flushMicrotasks();
      assert.equal(h.source.listSessions().length, 3);

      const blobs: string[] = [];
      for (let i = 0; i < 4; i++) {
        blobs.push(makeTurnBlobs(clientRef.blobs, {
          userText: `Gen Q${i}`,
          assistantText: `Gen A${i}`,
          userMessageId: `gen-u-${i}`,
        }));
      }

      // Start partial ensureSessionSteps('s-2') (will block at blobCallNum === 1)
      const partialP = h.context.ensureSessionSteps('s-2');
      await flushMicrotasks();
      clientRef.attachStreams[0].emit({ conversationState: { turns: blobs } });
      await flushMicrotasks();

      // Upgrade to full:true -> supersedes partial via sessionGen
      const fullP = h.context.ensureSessionSteps('s-2', { full: true });
      await flushMicrotasks();
      clientRef.attachStreams[1].emit({ conversationState: { turns: blobs } });
      assert.equal(await fullP, 'ok');
      assert.equal(h.context.turnsStartOffset('s-2'), 0);
      assert.equal(h.source.projectSession('s-2').length, 8);

      // Now unblock old superseded partial call -> must NOT clobber full cache!
      partialGate.resolve();
      const partialRes = await partialP;
      assert.equal(partialRes, 'transient');
      assert.equal(h.context.turnsStartOffset('s-2'), 0);
      assert.equal(h.source.projectSession('s-2').length, 8);

      // Background 60s deep sweep prunes sessions removed on daemon while preserving optimistic sessions
      h.context.addOptimisticSession({
        sessionId: 's-opt-keep',
        title: 'Fresh Draft',
        status: 'IDLE',
        updatedAt: new Date(1_700_000_999_000).toISOString(),
      });
      currentServerSessions = currentServerSessions.filter(s => s.sessionId !== 's-3');
      await h.clock.advance(60_000);
      const ids = h.source.listSessions().map(m => m.ref.sessionId);
      assert.equal(ids.includes('s-3'), false, 'full background sweep prunes removed session');
      assert.equal(ids.includes('s-opt-keep'), true, 'background sweep must not prune optimistic session');
    }
    finally {
      h.context.stop();
    }
  });

  it('10. regression #1: live overlay arriving while initial conversationState blobs are still decoding (or before conversationState) is never prematurely dropped', async () => {
    let clientRef!: MockGrokBuildClient;
    let blobGate: Deferred<void> | null = deferred<void>();

    const h = createHarness({
      clientFactory: (d) => {
        const c = new MockGrokBuildClient(d);
        clientRef = c;
        c.onListSessions = async () => makeSessions(2);
        c.onGetSessionBlobs = async (_sid, blobIds) => {
          if (blobGate)
            await blobGate.promise;
          const found: Array<{ blobId: string; data: string }> = [];
          for (const id of blobIds) {
            const data = c.blobs.get(id);
            if (data)
              found.push({ blobId: id, data });
          }
          return { blobs: found };
        };
        return c;
      },
    });

    try {
      h.context.setActiveSession('s-1');
      h.context.start();
      await flushMicrotasks();

      const oldTurns = [0, 1, 2].map(i => makeTurnBlobs(clientRef.blobs, {
        userText: `Old Q${i}`,
        assistantText: `Old A${i}`,
        userMessageId: `old-${i}`,
      }));
      const newTurn = makeTurnBlobs(clientRef.blobs, {
        userText: 'Live Q3',
        assistantText: 'Live A3',
        userMessageId: 'live-3',
      });

      const attach1 = clientRef.attachStreams[0];
      // Case A: initial conversationState (3 old turns) arrives, blobs still decoding; Turn 4 streams & settles mid-decode!
      attach1.emit({ conversationState: { turns: oldTurns } });
      attach1.emit({ turnStarted: { turnId: 'turn-live-3', userMessageId: 'live-3' } });
      attach1.emit({ interactionUpdate: { userMessageAppended: { text: 'Live Q3', messageId: 'live-3' } } });
      attach1.emit({ interactionUpdate: { textDelta: { text: 'Live A3' } } });
      attach1.emit({ turnSettled: { turnId: 'turn-live-3' } });

      // Resolve initial 3 old turns -> Turn 4 overlay MUST survive (baseTurnCount = 3, NOT 0!)
      const gate1 = blobGate!;
      blobGate = null;
      gate1.resolve();
      await flushMicrotasks();

      const snapMid = h.context.sessionSnapshot('s-1')!;
      assert.equal(snapMid.turns.length, 3);
      assert.equal(snapMid.overlays.length, 1, 'settled overlay for Turn 4 must survive initial 3-turn decode');
      assert.equal(snapMid.overlays[0].baseTurnCount, 3);
      const msgsMid = h.source.projectSession('s-1');
      assert.equal((msgsMid.at(-1) as AssistantMessage).text, 'Live A3');

      // Once conversationState with all 4 turns decodes, Turn 4 overlay clears atomically
      attach1.emit({ conversationState: { turns: [...oldTurns, newTurn] } });
      await flushMicrotasks();
      assert.equal(h.context.sessionSnapshot('s-1')?.turns.length, 4);
      assert.equal(h.context.sessionSnapshot('s-1')?.overlays.length, 0);

      // Case B: turnStarted arrives BEFORE ANY conversationState arrives on s-2
      blobGate = deferred<void>();
      h.context.setActiveSession('s-2');
      await flushMicrotasks();
      const attach2 = clientRef.attachStreams.filter(s => s.sessionId === 's-2')[0];
      attach2.emit({ turnStarted: { turnId: 'pre-cs-turn' } });
      attach2.emit({ interactionUpdate: { textDelta: { text: 'Pre-CS reply' } } });
      attach2.emit({ turnSettled: { turnId: 'pre-cs-turn' } });

      // Initial conversationState (2 old turns) arrives and decodes -> overlay MUST survive and anchor at baseTurnCount = 2
      attach2.emit({ conversationState: { turns: oldTurns.slice(0, 2) } });
      const gate2 = blobGate;
      blobGate = null;
      gate2.resolve();
      await flushMicrotasks();

      const snapS2 = h.context.sessionSnapshot('s-2')!;
      assert.equal(snapS2.turns.length, 2);
      assert.equal(snapS2.overlays.length, 1, 'pre-conversationState overlay must not be dropped by initial old turns');
      assert.equal(snapS2.overlays[0].baseTurnCount, 2);

      // Next conversationState with 3rd turn clears it cleanly even without userMessageId
      attach2.emit({ conversationState: { turns: oldTurns.slice(0, 3) } });
      await flushMicrotasks();
      assert.equal(h.context.sessionSnapshot('s-2')?.overlays.length, 0);
    }
    finally {
      h.context.stop();
    }
  });

  it('11. regression #2: superseding Stream 2 decode via ensureSessionSteps does not leak decodeInFlightGen', async () => {
    let clientRef!: MockGrokBuildClient;
    const firstDecodeGate = deferred<void>();
    let firstGateHit = false;
    let t0BlobId = '';

    const h = createHarness({
      clientFactory: (d) => {
        const c = new MockGrokBuildClient(d);
        clientRef = c;
        c.onListSessions = async () => makeSessions(1);
        c.onGetSessionBlobs = async (_sid, blobIds) => {
          if (!firstGateHit && t0BlobId.length > 0 && blobIds.includes(t0BlobId)) {
            firstGateHit = true;
            await firstDecodeGate.promise;
          }
          const found: Array<{ blobId: string; data: string }> = [];
          for (const id of blobIds) {
            const data = c.blobs.get(id);
            if (data)
              found.push({ blobId: id, data });
          }
          return { blobs: found };
        };
        return c;
      },
    });

    try {
      h.context.setActiveSession('s-1');
      h.context.start();
      await flushMicrotasks();

      const t0 = makeTurnBlobs(clientRef.blobs, { userText: 'Q0', assistantText: 'A0', userMessageId: 'u0' });
      const t1 = makeTurnBlobs(clientRef.blobs, { userText: 'Q1', assistantText: 'A1', userMessageId: 'u1' });
      t0BlobId = t0;

      const attach = clientRef.attachStreams[0];
      // Stream 2 starts decoding [t0] (paused on firstDecodeGate -> decodeInFlightGen set for Stream 2's gen)
      attach.emit({ conversationState: { turns: [t0] } });
      await flushMicrotasks();
      assert.equal(firstGateHit, true, 'Stream 2 initial decode must be paused on firstDecodeGate');

      // Live Turn 1 streams while Stream 2's decode is still in flight
      attach.emit({ turnStarted: { turnId: 'turn-1', userMessageId: 'u1' } });
      attach.emit({ interactionUpdate: { textDelta: { text: 'A1' } } });

      // Supersede Stream 2's decode via ensureSessionSteps('s-1'), which commits [t0, t1] directly
      // (NO intervening Stream 2 conversationState decode afterwards!).
      const ensP = h.context.ensureSessionSteps('s-1');
      await flushMicrotasks();
      const shortStream = clientRef.attachStreams[1];
      shortStream.emit({ conversationState: { turns: [t0, t1] } });
      assert.equal(await ensP, 'ok');

      // Let old superseded Stream 2 decode resolve late and take its early-return path
      firstDecodeGate.resolve();
      await flushMicrotasks();

      // Now turnSettled arrives with NO subsequent Stream 2 decode: if decodeInFlight had leaked on
      // supersede, handleTurnSettled would see decode-in-flight and keep the duplicate overlay for 15s!
      attach.emit({ turnSettled: { turnId: 'turn-1' } });

      assert.equal(
        h.context.sessionSnapshot('s-1')?.overlays.length,
        0,
        'turnSettled must immediately clear the overlay committed by superseding ensureSessionSteps',
      );
      assert.equal(h.context.sessionSnapshot('s-1')?.turns.length, 2);
    }
    finally {
      h.context.stop();
    }
  });

  it('12. regression #3: setActiveSession clears detached overlays & pendingInteractions; Stream 2 drop settles unsettled overlays for reconciliation/expiry', async () => {
    let clientRef!: MockGrokBuildClient;

    const h = createHarness({
      settledOverlayFallbackMs: 15_000,
      clientFactory: (d) => {
        const c = new MockGrokBuildClient(d);
        clientRef = c;
        c.onListSessions = async () => makeSessions(2);
        return c;
      },
    });

    try {
      h.context.setActiveSession('s-1');
      h.context.start();
      await flushMicrotasks();

      const t0 = makeTurnBlobs(clientRef.blobs, { userText: 'Q0', assistantText: 'A0', userMessageId: 'm0' });
      const attach1 = clientRef.attachStreams[0];
      attach1.emit({ conversationState: { turns: [t0] } });
      await flushMicrotasks();

      // Populate an unsettled overlay + a pending interaction on s-1
      attach1.emit({ turnStarted: { turnId: 'mid-turn-1' } });
      attach1.emit({ interactionUpdate: { textDelta: { text: 'Half streamed' } } });
      clientRef.interactionStreams[0].emit({
        snapshot: {
          interactions: [{ interactionId: 'old-int', execApproval: { operation: { type: 'SHELL', command: 'echo 1' } } }],
        },
      });
      assert.equal(h.context.sessionSnapshot('s-1')?.overlays.length, 1);
      assert.equal(h.context.pendingInteractions('s-1').length, 1);

      // Part A: switch away from s-1 -> overlays & pendingInteractions cleared immediately!
      h.context.setActiveSession('s-2');
      await flushMicrotasks();
      assert.equal(h.context.sessionSnapshot('s-1')?.overlays.length, 0, 'detaching clears stale unsettled overlay');
      assert.deepEqual(h.context.pendingInteractions('s-1'), [], 'detaching clears stale pendingInteractions');

      // Part B: Stream 2 drops mid-turn on s-2 -> unsettled overlay marked settled + fallback timer armed
      const attach2 = clientRef.attachStreams.filter(s => s.sessionId === 's-2')[0];
      attach2.emit({ conversationState: { turns: [t0] } });
      await flushMicrotasks();
      attach2.emit({ turnStarted: { turnId: 'mid-turn-2' } });
      attach2.emit({ interactionUpdate: { textDelta: { text: 'Dropped mid-stream' } } });
      assert.equal(h.context.sessionSnapshot('s-2')?.overlays[0].settled, false);

      // Simulate unintentional Stream 2 drop
      attach2.fail(new GrokBuildTransientError('connection reset'));
      assert.equal(h.context.sessionSnapshot('s-2')?.overlays[0].settled, true, 'Stream 2 drop settles unsettled overlay');

      // Reconnect happens at backoff[0] = 1000ms; if turn never persisted, 15s fallback cleans it up
      await h.clock.advance(1_000);
      const attach2Reconnected = clientRef.attachStreams.filter(s => s.sessionId === 's-2').at(-1)!;
      assert.notEqual(attach2Reconnected, attach2);
      attach2Reconnected.emit({ conversationState: { turns: [t0] } });
      await flushMicrotasks();
      // Still visible briefly until 15s expiry
      assert.equal(h.context.sessionSnapshot('s-2')?.overlays.length, 1);
      await h.clock.advance(14_000);
      assert.equal(h.context.sessionSnapshot('s-2')?.overlays.length, 0, 'settled disconnect overlay expires cleanly');
    }
    finally {
      h.context.stop();
    }
  });

  it('13. regression #4: backfillActiveSessionPrefix else-branch preserves newer turns and never resurrects deleted sessions', async () => {
    let clientRef!: MockGrokBuildClient;

    const h = createHarness({
      initialTailTurns: 2,
      clientFactory: (d) => {
        const c = new MockGrokBuildClient(d);
        clientRef = c;
        c.onListSessions = async () => makeSessions(2);
        return c;
      },
    });

    const serveBlobs = (ids: string[]): GrokBuildGetBlobsResponse => {
      const found: Array<{ blobId: string; data: string }> = [];
      for (const id of ids) {
        const data = clientRef.blobs.get(id);
        if (data)
          found.push({ blobId: id, data });
      }
      return { blobs: found };
    };

    try {
      h.context.setActiveSession('s-1');
      h.context.start();
      await flushMicrotasks();

      const makeSeq = (prefix: string, count: number) =>
        Array.from({ length: count }, (_, i) => makeTurnBlobs(clientRef.blobs, {
          userText: `${prefix} Q${i}`,
          assistantText: `${prefix} A${i}`,
          userMessageId: `${prefix}-u-${i}`,
        }));

      // Part A: newer turn committed during else-branch's SECOND await (fetching seqB[0..3]) must NOT be clobbered
      const seqA = makeSeq('a', 4);
      const seqB = makeSeq('b', 4); // completely different prefix -> forces else-branch!
      const extraTurn = makeTurnBlobs(clientRef.blobs, {
        userText: 'Extra Q',
        assistantText: 'Extra A',
        userMessageId: 'extra-u',
      });

      const attach1 = clientRef.attachStreams[0];
      // Initial load of 4 turns -> pins startTurnOffset = 2 (loads only tail seqA[2..3])
      attach1.emit({ conversationState: { turns: seqA } });
      await flushMicrotasks();
      assert.equal(h.context.turnsStartOffset('s-1'), 2);

      const firstGate = deferred<void>();
      const elseGate = deferred<void>();
      let firstGateHit = false;
      let elseGateHit = false;

      // Gate specifically by turn blob ID so Hop 2 user/step fetches never trigger the wrong gate:
      // - seqA[0] is fetched ONLY by first await (prefixTurns)
      // - seqB[0] is fetched ONLY by else-branch second await (Stream 2 only decodes tail seqB[2..3])
      clientRef.onGetSessionBlobs = async (_sid, ids) => {
        if (!firstGateHit && ids.includes(seqA[0])) {
          firstGateHit = true;
          await firstGate.promise;
        }
        else if (!elseGateHit && ids.includes(seqB[0])) {
          elseGateHit = true;
          await elseGate.promise;
        }
        return serveBlobs(ids);
      };

      const bfP = h.context.ensureSessionSteps('s-1', { full: true });
      await flushMicrotasks();
      assert.equal(firstGateHit, true, 'first await must be paused on seqA[0]');

      // While first await is paused, Stream 2 replaces turns with seqB (decodes only tail seqB[2..3])
      attach1.emit({ conversationState: { turns: seqB } });
      await flushMicrotasks();
      assert.equal(elseGateHit, false, 'Stream 2 tail decode must not request seqB[0]');

      // Release first await -> Hop 2 finishes -> backfill enters else-branch and pauses on seqB[0]
      firstGate.resolve();
      await flushMicrotasks();
      assert.equal(elseGateHit, true, 'else-branch second await must be paused on seqB[0]');

      // While else-branch second await is genuinely paused, Stream 2 appends `extraTurn`!
      attach1.emit({ conversationState: { turns: [...seqB, extraTurn] } });
      await flushMicrotasks();
      assert.equal(h.context.sessionSnapshot('s-1')?.totalTurnCount, 5);

      // Release else-branch second await -> must merge extraTurn instead of clobbering `latest`
      elseGate.resolve();
      assert.equal(await bfP, 'ok');
      const snapAfter = h.context.sessionSnapshot('s-1')!;
      assert.equal(snapAfter.startTurnOffset, 0);
      assert.equal(snapAfter.turns.length, 5, 'newer turn appended during else-branch second await must not be clobbered');
      assert.equal((h.source.projectSession('s-1').at(-1) as AssistantMessage).text, 'Extra A');

      // Part B: WatchSessions deleted event during else-branch's SECOND await must NOT resurrect session
      clientRef.onGetSessionBlobs = undefined;
      h.context.setActiveSession('s-2');
      await flushMicrotasks();
      const attach2 = clientRef.attachStreams.filter(s => s.sessionId === 's-2')[0];
      const seqC = makeSeq('c', 4);
      const seqD = makeSeq('d', 4);
      attach2.emit({ conversationState: { turns: seqC } });
      await flushMicrotasks();
      assert.equal(h.context.turnsStartOffset('s-2'), 2);

      const delFirstGate = deferred<void>();
      const delSecondGate = deferred<void>();
      let delFirstHit = false;
      let delSecondHit = false;

      clientRef.onGetSessionBlobs = async (_sid, ids) => {
        if (!delFirstHit && ids.includes(seqC[0])) {
          delFirstHit = true;
          await delFirstGate.promise;
        }
        else if (!delSecondHit && ids.includes(seqD[0])) {
          delSecondHit = true;
          await delSecondGate.promise;
        }
        return serveBlobs(ids);
      };

      const bfDelP = h.context.ensureSessionSteps('s-2', { full: true });
      await flushMicrotasks();
      assert.equal(delFirstHit, true, 'first await must be paused on seqC[0]');

      attach2.emit({ conversationState: { turns: seqD } });
      await flushMicrotasks();
      assert.equal(delSecondHit, false, 'Stream 2 tail decode must not request seqD[0]');

      delFirstGate.resolve();
      await flushMicrotasks();
      assert.equal(delSecondHit, true, 'else-branch second await must be paused on seqD[0]');

      // Delete s-2 via WatchSessions while else-branch second await is genuinely paused!
      clientRef.watchStreams[0].emit({ deleted: 's-2' });
      assert.equal(h.context.sessionSnapshot('s-2'), null);

      delSecondGate.resolve();
      assert.equal(await bfDelP, 'not-found');
      assert.equal(h.context.sessionSnapshot('s-2'), null, 'deleted session must never be resurrected in cache');
    }
    finally {
      h.context.stop();
    }
  });

  it('14. regression #5: GrokBuildAuthError recovers automatically after cooldown when user signs back in on the same daemon PID', async () => {
    let signedIn = true;
    const h = createHarness({
      clientFactory: (d) => {
        const c = new MockGrokBuildClient(d);
        c.onGetDaemonInfo = async () => {
          if (!signedIn)
            throw new GrokBuildAuthError('still signed out');
          return { daemonVersion: '3.35.11', processPid: d.pid };
        };
        c.onListSessions = async () => makeSessions(2);
        return c;
      },
    });

    try {
      h.context.setActiveSession('s-1');
      h.context.start();
      await flushMicrotasks();

      const client = h.createdClients[0];
      assert.equal(h.context.connected(), true);
      assert.equal(client.getDaemonInfoCalls, 1);

      // User signs out -> WatchSessions fails with GrokBuildAuthError
      signedIn = false;
      client.watchStreams[0].fail(new GrokBuildAuthError('signed out'));
      assert.equal(h.context.connected(), false);
      assert.ok(h.source.probe().rootPath.endsWith('__offline__'));

      // Advancing 25s (5x 5s checkDaemon polls) must NOT tight-loop getDaemonInfo
      await h.clock.advance(25_000);
      assert.equal(client.getDaemonInfoCalls, 1, 'must respect 30s auth recovery cooldown');
      assert.equal(h.context.connected(), false);

      // At 30s, recovery probe fires; still signed out -> stays offline and waits another 30s
      await h.clock.advance(5_000);
      assert.equal(client.getDaemonInfoCalls, 2);
      assert.equal(h.context.connected(), false);

      // User signs back into Grok Build Desktop on the SAME PID -> recovers at next 30s cooldown!
      signedIn = true;
      await h.clock.advance(25_000);
      assert.equal(client.getDaemonInfoCalls, 2, 'cooldown still active before 30s');
      await h.clock.advance(5_000);
      assert.equal(client.getDaemonInfoCalls, 3);
      assert.equal(h.context.connected(), true, 'slot must auto-recover on same PID after signing back in');
      assert.equal(h.source.probe().ok, true);
      assert.equal(h.createdClients.length, 1, 'same client/PID reused without requiring daemon restart');
      assert.equal(client.watchStreams.length, 2, 'WatchSessions rebuilt on auth recovery');
      assert.equal(client.attachStreams.length, 2, 'AttachSession rebuilt on auth recovery');
      assert.equal(client.interactionStreams.length, 2, 'WatchSessionInteractions rebuilt on auth recovery');
    }
    finally {
      h.context.stop();
    }
  });

  it('15. regression (Finding 2): reconnected turnStarted clears disconnect-settled flag and cancels 15s fallback expiry timer', async () => {
    let clientRef!: MockGrokBuildClient;
    const h = createHarness({
      settledOverlayFallbackMs: 15_000,
      clientFactory: (d) => {
        const c = new MockGrokBuildClient(d);
        clientRef = c;
        c.onListSessions = async () => makeSessions(1);
        return c;
      },
    });

    try {
      h.context.setActiveSession('s-1');
      h.context.start();
      await flushMicrotasks();

      const t0 = makeTurnBlobs(clientRef.blobs, { userText: 'Q0', assistantText: 'A0', userMessageId: 'm0' });
      const t1 = makeTurnBlobs(clientRef.blobs, { userText: 'Q1', assistantText: 'Final A1', userMessageId: 'm1' });

      const attach1 = clientRef.attachStreams[0];
      attach1.emit({ conversationState: { turns: [t0] } });
      await flushMicrotasks();

      attach1.emit({ turnStarted: { turnId: 'turn-live-1', userMessageId: 'm1' } });
      attach1.emit({ interactionUpdate: { textDelta: { text: 'Part 1' } } });
      assert.equal(h.context.sessionSnapshot('s-1')?.overlays[0].settled, false);

      // Stream 2 drops mid-turn -> marks overlay settled and arms 15s fallback expiry timer.
      attach1.fail(new GrokBuildTransientError('stream reset'));
      const afterDrop = h.context.sessionSnapshot('s-1')?.overlays[0];
      assert.equal(afterDrop?.settled, true);
      assert.notEqual(afterDrop?.settledAtMs, undefined);

      // Reconnect after 1000ms backoff and receive turnStarted for the same in-progress turnId.
      await h.clock.advance(1_000);
      const attach2 = clientRef.attachStreams[1];
      assert.ok(attach2);
      attach2.emit({ turnStarted: { turnId: 'turn-live-1', userMessageId: 'm1' } });

      const afterResume = h.context.sessionSnapshot('s-1')?.overlays[0];
      assert.equal(afterResume?.turnId, 'turn-live-1');
      assert.equal(afterResume?.settled, false, 'reconnected turnStarted must clear settled flag');
      assert.equal(afterResume?.settledAtMs, undefined, 'reconnected turnStarted must clear settledAtMs');

      attach2.emit({ interactionUpdate: { textDelta: { text: ' + Part 2' } } });

      // Advance well past 15s fallback timer -> live overlay MUST NOT be deleted mid-generation.
      await h.clock.advance(20_000);
      const stillLive = h.context.sessionSnapshot('s-1')?.overlays;
      assert.equal(stillLive?.length, 1, '15s disconnect expiry timer must be canceled on reconnected turnStarted');
      assert.equal(stillLive?.[0].settled, false);
      assert.equal(stillLive?.[0].assistantText, 'Part 1 + Part 2');

      // Normal completion still clears atomically once persisted.
      attach2.emit({ turnSettled: { turnId: 'turn-live-1' } });
      attach2.emit({ conversationState: { turns: [t0, t1] } });
      await flushMicrotasks();
      assert.equal(h.context.sessionSnapshot('s-1')?.overlays.length, 0);
      assert.equal(h.context.sessionSnapshot('s-1')?.turns.length, 2);
    }
    finally {
      h.context.stop();
    }
  });

  it('16. regression (Finding 3): reconcileQueuedTurnsFromSummary prunes unseen local queued turns when session ends as COMPLETED, ABORTED, or INTERRUPTED', async () => {
    const h = createHarness({
      clientFactory: (d) => {
        const c = new MockGrokBuildClient(d);
        c.onListSessions = async () => [{ sessionId: 's-1', title: 'Chat', status: 'RUNNING', runningTurnId: 't-active' }];
        return c;
      },
    });

    try {
      h.context.start();
      await flushMicrotasks();
      const watch = h.createdClients[0].watchStreams[0];

      // While still generating (RUNNING / AWAITING_INPUT), unseen local queued turn stays pending.
      h.context.noteQueuedTurn('s-1', 'q-running', 'Wait for me');
      watch.emit({ updated: { sessionId: 's-1', status: 'RUNNING', runningTurnId: 't-active', queuedTurnIds: [] } });
      assert.equal(h.context.queuedTurns('s-1').length, 1);
      watch.emit({ updated: { sessionId: 's-1', status: 'AGENT_HOST_SESSION_STATUS_AWAITING_INPUT', runningTurnId: 't-active', queuedTurnIds: [] } });
      assert.equal(h.context.queuedTurns('s-1').length, 1);

      // Every non-generating terminal status must prune unseen local queued turns.
      const terminalStatuses = [
        'COMPLETED',
        'AGENT_HOST_SESSION_STATUS_COMPLETED',
        'DONE',
        'ABORTED',
        'AGENT_HOST_SESSION_STATUS_ABORTED',
        'INTERRUPTED',
        'AGENT_HOST_SESSION_STATUS_INTERRUPTED',
      ];
      for (const [idx, status] of terminalStatuses.entries()) {
        if (idx > 0)
          h.context.noteQueuedTurn('s-1', `q-term-${idx}`, `Ghost ${status}`);
        assert.equal(h.context.queuedTurns('s-1').length, 1);
        watch.emit({ updated: { sessionId: 's-1', status, queuedTurnIds: [] } });
        assert.deepEqual(
          h.context.queuedTurns('s-1'),
          [],
          `unseen queued turn must be pruned on status=${status}`,
        );
      }
    }
    finally {
      h.context.stop();
    }
  });

  it('17. regression (Finding 4a): auth recovery never launches overlapping runBootstrap loops when getDaemonInfo fails transiently', async () => {
    let transientFailuresLeft = 0;
    let inFlight = 0;
    let maxConcurrent = 0;
    let gateNext: Deferred<void> | null = null;

    const h = createHarness({
      clientFactory: (d) => {
        const c = new MockGrokBuildClient(d);
        c.onGetDaemonInfo = async () => {
          inFlight++;
          maxConcurrent = Math.max(maxConcurrent, inFlight);
          try {
            if (gateNext) {
              const g = gateNext;
              gateNext = null;
              await g.promise;
            }
            if (transientFailuresLeft > 0) {
              transientFailuresLeft--;
              throw new GrokBuildTransientError('temporary daemon hiccup');
            }
            return { daemonVersion: '3.35.11', processPid: d.pid };
          }
          finally {
            inFlight--;
          }
        };
        c.onListSessions = async () => makeSessions(2);
        return c;
      },
    });

    try {
      h.context.setActiveSession('s-1');
      h.context.start();
      await flushMicrotasks();

      const client = h.createdClients[0];
      assert.equal(h.context.connected(), true);
      assert.equal(client.getDaemonInfoCalls, 1);

      // Drop into authFailed state.
      client.watchStreams[0].fail(new GrokBuildAuthError('signed out'));
      assert.equal(h.context.connected(), false);

      // Configure 6 transient failures so backoff retries span > 35s (beyond another 30s authRecoveryCooldownMs).
      transientFailuresLeft = 6;
      // At t=30s, auth recovery triggers runBootstrap -> fails transiently -> arms bootstrapRetryTimer (1s, 2s, 5s, 10s, 10s, 10s).
      await h.clock.advance(30_000);
      assert.equal(client.getDaemonInfoCalls, 2);

      // Advance 37s: retries fire at +1s (3), +3s (4), +8s (5), +18s (6), +28s (7).
      // At +30s (t=60s), checkDaemon sees authFailed && now - authFailedAt >= 30s,
      // but MUST NOT launch a second overlapping runBootstrap while bootstrapRetryTimer is armed.
      await h.clock.advance(37_000);
      assert.equal(client.getDaemonInfoCalls, 7, 'only the single backoff loop should call getDaemonInfo');

      // Gate the next retry (+38s -> t=68s) and tick checkDaemon past cooldown while getDaemonInfo is in flight.
      const heldGate = deferred<void>();
      gateNext = heldGate;
      await h.clock.advance(1_000);
      assert.equal(client.getDaemonInfoCalls, 8);
      assert.equal(inFlight, 1);

      // Even while getDaemonInfo is in flight across multiple 5s checkDaemon ticks, no concurrent bootstrap starts.
      await h.clock.advance(15_000);
      assert.equal(client.getDaemonInfoCalls, 8, 'must not overlap runBootstrap while bootstrapInFlight is true');
      assert.equal(maxConcurrent, 1, 'getDaemonInfo calls must never overlap');
      assert.equal(client.watchStreams.length, 1);

      // Release gated recovery -> recovers cleanly with exactly 1 new stream of each kind.
      heldGate.resolve();
      await flushMicrotasks();
      assert.equal(h.context.connected(), true);
      assert.equal(client.watchStreams.length, 2, 'must open exactly one recovered WatchSessions stream');
      assert.equal(client.attachStreams.length, 2, 'must open exactly one recovered AttachSession stream');
      assert.equal(client.interactionStreams.length, 2, 'must open exactly one recovered WatchSessionInteractions stream');
    }
    finally {
      h.context.stop();
    }
  });

  it('18. regression (Finding 4b): runInitialDeepSweep keeps buffering WatchSessions during transient retry backoff, preserves #501+ sessions when capped, and reconciles queued turns', async () => {
    const baseRoots = makeSessions(3, 'r', 1);
    let failSweepOnce = false;
    let sweepReturnsCompletedR1 = false;

    const h = createHarness({
      deepListMaxRoots: 3,
      deepListPageSize: 3,
      clientFactory: (d) => {
        const c = new MockGrokBuildClient(d);
        c.onListSessions = async () => {
          if (failSweepOnce) {
            failSweepOnce = false;
            throw new GrokBuildTransientError('listSessions transient error');
          }
          return baseRoots.map(s => (
            sweepReturnsCompletedR1 && s.sessionId === 'r-1'
              ? { ...s, status: 'COMPLETED', queuedTurnIds: [] }
              : { ...s, status: s.sessionId === 'r-1' ? 'RUNNING' : 'IDLE', runningTurnId: s.sessionId === 'r-1' ? 't-1' : undefined }
          ));
        };
        return c;
      },
    });

    try {
      h.context.start();
      await flushMicrotasks();

      const client = h.createdClients[0];
      assert.equal(h.context.headsReady(), true);
      assert.equal(h.source.listSessions().length, 3);

      // Add a 4th known session beyond the 3-root cap (analogous to #501+) and a stale local queued turn on r-1.
      client.watchStreams[0].emit({
        added: {
          sessionId: 'r-overflow-501',
          title: 'Older Session Beyond Cap',
          status: 'IDLE',
          updatedAt: new Date(1_699_999_000_000).toISOString(),
        },
      });
      h.context.noteQueuedTurn('r-1', 'q-stale', 'Should be reconciled on initial sweep');
      assert.equal(h.source.listSessions().length, 4);
      assert.equal(h.context.queuedTurns('r-1').length, 1);

      // Trigger same-daemon auth failure (`isHeadsReady` remains true) and recover after 30s cooldown.
      client.watchStreams[0].fail(new GrokBuildAuthError('signed out'));
      failSweepOnce = true;
      sweepReturnsCompletedR1 = true;

      await h.clock.advance(30_000);
      // getDaemonInfo succeeded -> WatchSessions[1] opened, initial deep sweep failed transiently -> in 1000ms backoff.
      assert.equal(client.watchStreams.length, 2);

      // Emit WatchSessions deltas DURING the initial deep sweep retry backoff window!
      client.watchStreams[1].emit({
        added: {
          sessionId: 'r-during-backoff',
          title: 'Added During Backoff',
          status: 'IDLE',
          updatedAt: new Date(1_700_000_800_000).toISOString(),
        },
      });
      client.watchStreams[1].emit({
        updated: {
          sessionId: 'r-2',
          title: 'Updated During Backoff',
          status: 'IDLE',
          updatedAt: new Date(1_700_000_900_000).toISOString(),
        },
      });

      // Advance 1000ms so the initial deep sweep retry runs and succeeds (with result.capped === true).
      await h.clock.advance(1_000);

      const sessions = h.source.listSessions();
      const byId = new Map(sessions.map(m => [m.ref.sessionId, m]));
      assert.equal(byId.has('r-during-backoff'), true, 'WatchSessions added event during backoff must be buffered and replayed');
      assert.equal(byId.get('r-2')?.title, 'Updated During Backoff', 'WatchSessions updated event during backoff must not be lost');
      assert.equal(byId.has('r-overflow-501'), true, 'capped initial sweep must not discard previously known #501+ sessions');
      assert.deepEqual(h.context.queuedTurns('r-1'), [], 'runInitialDeepSweep must reconcile queued turns on swept entries');
    }
    finally {
      h.context.stop();
    }
  });

  it('19. regression (Finding 5): modeOverride survives initial/unchanged state, clears when persisted mode matches override, and clears when Desktop switches mode', async () => {
    let clientRef!: MockGrokBuildClient;
    const h = createHarness({
      clientFactory: (d) => {
        const c = new MockGrokBuildClient(d);
        clientRef = c;
        c.onListSessions = async () => [
          { sessionId: 's-1', title: 'Attach Mode Sync', status: 'IDLE' },
          { sessionId: 's-2', title: 'Watch Mode Sync', status: 'IDLE', mode: 'AGENT_MODE_PLAN' },
        ];
        return c;
      },
    });

    try {
      h.context.setActiveSession('s-1');
      h.context.start();
      await flushMicrotasks();

      const attach = clientRef.attachStreams[0];
      const watch = clientRef.watchStreams[0];
      const t0 = makeTurnBlobs(clientRef.blobs, { userText: 'Q0', assistantText: 'A0', userMessageId: 'u0' });

      // Part A: AttachSession conversationState reconciliation
      // 1. User selects Plan before initial conversationState arrives -> must survive initial attach carrying AGENT_MODE_AGENT.
      h.context.setModeOverride('s-1', 'plan');
      attach.emit({ conversationState: { turns: [], mode: 'AGENT_MODE_AGENT' } });
      await flushMicrotasks();
      assert.equal(h.context.modeOverride('s-1'), 'plan', 'override must survive initial attach with non-matching mode');

      // 2. Unchanged conversationState (still AGENT_MODE_AGENT) -> override must survive before SendAction lands.
      attach.emit({ conversationState: { turns: [t0], mode: 'AGENT_MODE_AGENT' } });
      await flushMicrotasks();
      assert.equal(h.context.modeOverride('s-1'), 'plan', 'override must survive unchanged persisted mode');

      // 3. SendAction lands -> persisted mode matches override ('AGENT_MODE_PLAN') -> override clears cleanly.
      attach.emit({ conversationState: { turns: [t0], mode: 'AGENT_MODE_PLAN' } });
      await flushMicrotasks();
      assert.equal(h.context.modeOverride('s-1'), undefined, 'override must clear once persisted mode matches override');
      assert.equal(h.context.sessionSnapshot('s-1')?.mode, 'AGENT_MODE_PLAN');

      // 4. User sets a pending override ('debug') on a PLAN session, then Desktop switches mode to Agent -> Desktop wins.
      h.context.setModeOverride('s-1', 'debug');
      attach.emit({ conversationState: { turns: [t0], mode: 'AGENT_MODE_AGENT' } });
      await flushMicrotasks();
      assert.equal(h.context.modeOverride('s-1'), undefined, 'override must clear when Desktop switches persisted mode');
      assert.equal(h.context.sessionSnapshot('s-1')?.mode, 'AGENT_MODE_AGENT');

      // Part B: WatchSessions summary mode reconciliation
      h.context.setModeOverride('s-2', 'debug');
      // Unchanged summary mode keeps override.
      watch.emit({ updated: { sessionId: 's-2', title: 'Renamed', status: 'IDLE', mode: 'AGENT_MODE_PLAN' } });
      assert.equal(h.context.modeOverride('s-2'), 'debug', 'override must survive unchanged WatchSessions summary mode');

      // Desktop switches mode on s-2 (PLAN -> ASK) -> override clears.
      watch.emit({ updated: { sessionId: 's-2', title: 'Renamed', status: 'IDLE', mode: 'AGENT_MODE_ASK' } });
      assert.equal(h.context.modeOverride('s-2'), undefined, 'override must clear when WatchSessions summary mode changes');

      // Override matching incoming summary mode also clears cleanly.
      h.context.setModeOverride('s-2', 'agent');
      watch.emit({ updated: { sessionId: 's-2', title: 'Renamed', status: 'IDLE', mode: 'AGENT_MODE_AGENT' } });
      assert.equal(h.context.modeOverride('s-2'), undefined, 'override must clear when WatchSessions summary matches override');
    }
    finally {
      h.context.stop();
    }
  });

  it('20. regression (Finding 6): applyOverlayToolEvent preserves started tool action when toolCallCompleted omits action/title/toolName', async () => {
    let clientRef!: MockGrokBuildClient;
    const h = createHarness({
      clientFactory: (d) => {
        const c = new MockGrokBuildClient(d);
        clientRef = c;
        c.onListSessions = async () => makeSessions(1);
        return c;
      },
    });

    try {
      h.context.setActiveSession('s-1');
      h.context.start();
      await flushMicrotasks();

      const attach = clientRef.attachStreams[0];
      attach.emit({ conversationState: { turns: [] } });
      await flushMicrotasks();

      attach.emit({ turnStarted: { turnId: 'turn-tools' } });
      attach.emit({
        interactionUpdate: {
          toolCallStarted: { toolCallId: 'tc-shell', toolName: 'shell', command: 'pnpm test' },
        },
      });
      attach.emit({
        interactionUpdate: {
          toolCallStarted: { toolCallId: 'tc-custom', action: 'Edit file', path: 'src/index.ts' },
        },
      });

      // Complete both tools WITHOUT repeating action/title/toolName.
      attach.emit({
        interactionUpdate: {
          toolCallCompleted: { toolCallId: 'tc-shell', status: 'completed', output: 'ok' },
        },
      });
      attach.emit({
        interactionUpdate: {
          toolCallCompleted: { toolCallId: 'tc-custom', status: 'completed' },
        },
      });
      // A brand-new tool with no action/title/toolName still defaults to 'Tool call'.
      attach.emit({
        interactionUpdate: {
          toolCallCompleted: { toolCallId: 'tc-anon', status: 'completed' },
        },
      });

      const tools = h.context.sessionSnapshot('s-1')?.overlays[0]?.tools ?? [];
      assert.equal(tools.length, 3);
      assert.equal(tools[0].toolCallId, 'tc-shell');
      assert.equal(tools[0].status, 'completed');
      assert.equal(tools[0].action, 'Run shell', 'completed event without action/toolName must preserve Run shell');
      assert.equal(tools[1].toolCallId, 'tc-custom');
      assert.equal(tools[1].status, 'completed');
      assert.equal(tools[1].action, 'Edit file', 'completed event without action/toolName must preserve explicit action');
      assert.equal(tools[2].toolCallId, 'tc-anon');
      assert.equal(tools[2].action, 'Tool call', 'new tool without action/title/toolName defaults to Tool call');
    }
    finally {
      h.context.stop();
    }
  });

  it('21. readGrokBuildDesktopDefaultModel prefers live molten/prefs.json over state.vscdb and honors explicit default', () => {
    const dir = mkdtempSync(join(tmpdir(), 'grok-build-prefs-'));
    const prefsPath = join(dir, 'prefs.json');
    const dbPath = join(dir, 'state.vscdb');
    try {
      // Seed legacy state.vscdb with stale model 'claude-4.6'.
      const db = new Database(dbPath);
      db.exec('CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT)');
      db.prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)').run(
        'src.vs.platform.reactivestorage.browser.reactiveStorageServiceImpl.persistentStorage.applicationUser',
        JSON.stringify({
          aiSettings: {
            modelConfig: {
              composer: {
                modelName: 'claude-4.6',
                maxMode: false,
                selectedModels: [{ modelId: 'claude-4.6', parameters: [{ id: 'effort', value: 'medium' }] }],
              },
            },
          },
        }),
      );
      db.close();

      // 1. When molten/prefs.json is missing, falls back to state.vscdb.
      assert.deepEqual(readGrokBuildDesktopDefaultModel({ moltenPrefsPath: prefsPath, dbPath }), {
        modelId: 'claude-4.6',
        maxMode: false,
        parameters: [{ id: 'effort', value: 'medium' }],
      });

      // 2. When molten/prefs.json exists with lastUsedModels.local, it takes priority over stale state.vscdb.
      writeFileSync(prefsPath, JSON.stringify({
        defaultModel: 'last-model-used',
        lastUsedModels: {
          local: {
            id: 'grok-4.7',
            params: { context: '500k', reasoning_effort: 'xhigh', fast: 'false' },
            maxMode: true,
          },
        },
      }));
      assert.deepEqual(readGrokBuildDesktopDefaultModel({ moltenPrefsPath: prefsPath, dbPath }), {
        modelId: 'grok-4.7',
        maxMode: true,
        parameters: [
          { id: 'context', value: '500k' },
          { id: 'reasoning_effort', value: 'xhigh' },
          { id: 'fast', value: 'false' },
        ],
      });

      // 3. When molten/prefs.json explicitly selects id='default', returns null (does NOT revert to stale state.vscdb).
      writeFileSync(prefsPath, JSON.stringify({
        defaultModel: 'last-model-used',
        lastUsedModels: { local: { id: 'default', params: {} } },
      }));
      assert.equal(readGrokBuildDesktopDefaultModel({ moltenPrefsPath: prefsPath, dbPath }), null);

      // 4. When molten/prefs.json is unconfigured (local: null), still falls back to state.vscdb.
      writeFileSync(prefsPath, JSON.stringify({
        defaultModel: 'last-model-used',
        lastUsedModels: { local: null },
      }));
      assert.deepEqual(readGrokBuildDesktopDefaultModel({ moltenPrefsPath: prefsPath, dbPath }), {
        modelId: 'claude-4.6',
        maxMode: false,
        parameters: [{ id: 'effort', value: 'medium' }],
      });
    }
    finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('22. reconcileModelSelection preserves unsent selections, clears on matching echo or Desktop switch, clears on delete, and notifies on background sweep model change', async () => {
    let clientRef!: MockGrokBuildClient;
    let deepSweepSessions: GrokBuildSessionSummary[] = [
      {
        sessionId: 's-1',
        title: 'Model Sync',
        status: 'IDLE',
        updatedAt: '2026-12-22T12:00:00.000Z',
        requestedModel: {
          modelId: 'grok-4.7',
          maxMode: false,
          parameters: [
            { id: 'context', value: '256k' },
            { id: 'reasoning_effort', value: 'high' },
          ],
        },
      },
      {
        sessionId: 's-draft',
        title: 'Fresh Draft',
        status: 'IDLE',
        updatedAt: '2026-12-22T12:01:00.000Z',
      },
    ];
    const h = createHarness({
      deepListCooldownMs: 1_000,
      clientFactory: (d) => {
        const c = new MockGrokBuildClient(d);
        clientRef = c;
        c.onListSessions = async () => deepSweepSessions.map(s => ({ ...s }));
        c.onListModels = async () => ({
          defaultModelId: 'auto-smart',
          models: [
            {
              modelId: 'grok-4.7',
              displayName: 'Grok 4.7',
              parameters: [
                {
                  id: 'reasoning_effort',
                  options: [
                    { value: 'low', displayName: 'Low' },
                    { value: 'high', displayName: 'High' },
                    { value: 'xhigh', displayName: 'Extra High' },
                  ],
                },
              ],
              variants: [
                { parameters: [{ id: 'reasoning_effort', value: 'low' }] },
                { parameters: [{ id: 'reasoning_effort', value: 'high' }], isDefaultNonMax: true },
                { parameters: [{ id: 'reasoning_effort', value: 'xhigh' }], isMaxMode: true },
              ],
            },
          ],
        });
        return c;
      },
    });

    try {
      // Pre-set an unsent selection before initial sweep hydrates s-1 -> must survive initial hydration (prev === undefined).
      h.context.modelSelections.setSelection('s-1', { id: 'grok-4.7::reasoning_effort=low', label: 'Grok 4.7 Low' });
      h.context.start();
      await flushMicrotasks();
      await h.context.refreshModelCatalog();

      assert.equal(
        h.context.modelSelections.selectionFor('s-1')?.id,
        'grok-4.7::reasoning_effort=low',
        'unsent selection must survive initial hydration when session was not previously known',
      );

      const watch = clientRef.watchStreams[0];

      // 1. Unchanged summary (even with reordered parameters and omitted maxMode=false) keeps unsent selection.
      watch.emit({
        updated: {
          sessionId: 's-1',
          title: 'Renamed',
          status: 'IDLE',
          updatedAt: '2026-12-22T12:00:00.000Z',
          requestedModel: {
            modelId: 'grok-4.7',
            parameters: [
              { id: 'reasoning_effort', value: 'high' },
              { id: 'context', value: '256k' },
            ],
          },
        },
      });
      assert.equal(
        h.context.modelSelections.selectionFor('s-1')?.id,
        'grok-4.7::reasoning_effort=low',
        'unsent selection must survive unchanged persisted model',
      );

      // 2. Send lands: WatchSessions echoes our chosen Low model -> sticky selection clears cleanly.
      watch.emit({
        updated: {
          sessionId: 's-1',
          title: 'Renamed',
          status: 'RUNNING',
          updatedAt: '2026-12-22T12:02:00.000Z',
          requestedModel: {
            modelId: 'grok-4.7',
            parameters: [
              { id: 'context', value: '256k' },
              { id: 'reasoning_effort', value: 'low' },
            ],
          },
        },
      });
      assert.equal(
        h.context.modelSelections.selectionFor('s-1'),
        undefined,
        'selection must clear once daemon summary matches it',
      );

      // 3. User sets a pending override (high), then Desktop sends a turn with xhigh -> Desktop wins and clears override.
      h.context.modelSelections.setSelection('s-1', { id: 'grok-4.7::reasoning_effort=high', label: 'Grok 4.7 High' });
      watch.emit({
        updated: {
          sessionId: 's-1',
          title: 'Renamed',
          status: 'IDLE',
          updatedAt: '2026-12-22T12:03:00.000Z',
          requestedModel: {
            modelId: 'grok-4.7',
            maxMode: true,
            parameters: [
              { id: 'context', value: '500k' },
              { id: 'reasoning_effort', value: 'xhigh' },
            ],
          },
        },
      });
      assert.equal(
        h.context.modelSelections.selectionFor('s-1'),
        undefined,
        'selection must clear when Desktop switches session model',
      );

      // 4. Known unset draft transitions unset -> set (Desktop ran first turn) -> clears unsent Web selection.
      h.context.modelSelections.setSelection('s-draft', { id: 'grok-4.7::reasoning_effort=low', label: 'Grok 4.7 Low' });
      watch.emit({
        updated: {
          sessionId: 's-draft',
          title: 'Fresh Draft',
          status: 'IDLE',
          updatedAt: '2026-12-22T12:04:00.000Z',
          requestedModel: {
            modelId: 'grok-4.7',
            maxMode: true,
            parameters: [{ id: 'reasoning_effort', value: 'xhigh' }],
          },
        },
      });
      assert.equal(
        h.context.modelSelections.selectionFor('s-draft'),
        undefined,
        'selection on known draft must clear when Desktop runs first turn with a model',
      );

      // 5. Background deep sweep updates session model even with identical updatedAt/title/status -> clears selection & notifies!
      h.context.modelSelections.setSelection('s-1', { id: 'grok-4.7::reasoning_effort=low', label: 'Grok 4.7 Low' });
      let changeCount = 0;
      const unsub = h.context.onChange(() => {
        changeCount++;
      });
      deepSweepSessions = [
        {
          sessionId: 's-1',
          title: 'Renamed',
          status: 'IDLE',
          updatedAt: '2026-12-22T12:03:00.000Z',
          requestedModel: {
            modelId: 'grok-4.7',
            parameters: [{ id: 'reasoning_effort', value: 'high' }],
          },
        },
        {
          sessionId: 's-draft',
          title: 'Fresh Draft',
          status: 'IDLE',
          updatedAt: '2026-12-22T12:04:00.000Z',
        },
      ];
      h.clock.advance(1_000);
      await flushMicrotasks();
      unsub();
      assert.equal(h.context.modelSelections.selectionFor('s-1'), undefined);
      assert.ok(changeCount > 0, 'background deep sweep must notify listeners when model/selection changes');

      // 6. Session deletion clears any remaining model selection.
      h.context.modelSelections.setSelection('s-draft', { id: 'grok-4.7::reasoning_effort=low', label: 'Grok 4.7 Low' });
      watch.emit({ deleted: { sessionId: 's-draft' } });
      assert.equal(h.context.modelSelections.selectionFor('s-draft'), undefined);
    }
    finally {
      h.context.stop();
    }
  });

  it('23. grokSessionTitle aligns empty/blank titles with Grok Build desktop placeholder 新建智能体', () => {
    assert.equal(GROK_UNTITLED_SESSION_TITLE, '新建智能体');
    assert.equal(grokSessionTitle({ sessionId: 's-1' }), '新建智能体');
    assert.equal(grokSessionTitle({ sessionId: 's-2', title: '   ' }), '新建智能体');
    assert.equal(grokSessionTitle({ sessionId: 's-3', title: '  跑跑测试2  ' }), '跑跑测试2');
  });
});
