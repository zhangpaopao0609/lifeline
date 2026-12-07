import type { SessionBodyPayload, SessionGetPayload } from '../packages/protocol/src/index.js';
import type { AgentSocket } from '../packages/server/src/agent-hub.js';
import type { ChatElement } from '../packages/server/src/types.js';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { AgentDirectory } from '../packages/server/src/agent-hub.js';
import { IdentityStore } from '../packages/server/src/identity-store.js';
import { SessionStore } from '../packages/server/src/session-store.js';

function fakeSocket(id: string): AgentSocket & { events: Array<[string, unknown[]]> } {
  const events: Array<[string, unknown[]]> = [];
  return {
    id,
    connected: true,
    events,
    emit(event: string, ...args: unknown[]) {
      events.push([event, args]);
    },
  };
}

function makeElements(startStep: number, count: number, flatStart = 0): ChatElement[] {
  return Array.from({ length: count }, (_, i) => ({
    type: 'assistant' as const,
    id: `step:${startStep + i}`,
    flatIndex: flatStart + i,
    text: `msg-${startStep + i}`,
  }));
}

describe('AgentDirectory tail-first backfill coordination', () => {
  let dir: string;
  let identity: IdentityStore;
  let sessionStore: SessionStore;
  let now: number;
  let d: AgentDirectory;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'backfill-'));
    identity = new IdentityStore(join(dir, 'identity.sqlite'));
    sessionStore = new SessionStore(join(dir, 'sessions.sqlite'));
    now = 1_000;
    d = new AgentDirectory(identity, { persistDebounceMs: 0, now: () => now, sessionStore });
  });

  afterEach(() => {
    sessionStore.close();
    try {
      identity.close();
    }
    catch {
      /* already closed */
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it('persists remote_earlier, forwards before at local top, excludes waiter from room broadcast, and unicasts anchored earlier page', () => {
    const agent = fakeSocket('agent-1');
    d.register(agent, { agentId: 'm1', hostname: 'h', slots: ['antigravity'] });

    const broadcasts: Array<{ agentId: string; payload: SessionBodyPayload; excludeSocketIds?: string[] }> = [];
    d.on('session:full', (agentId: string, payload: SessionBodyPayload, opts?: { excludeSocketIds?: string[] }) => {
      broadcasts.push({ agentId, payload, excludeSocketIds: opts?.excludeSocketIds });
    });

    // 1. Agent pushes initial 120-element partial tail (steps 230..349, flatIndex 0..119) with hasMore: true.
    d.applySessionFull(agent, {
      sessionId: 's1',
      ide: 'antigravity',
      seq: 0,
      hasMore: true,
      messages: makeElements(230, 120, 0),
    });

    assert.equal(broadcasts.length, 1);
    assert.equal(broadcasts[0].payload.isPage, true);
    assert.equal(broadcasts[0].payload.hasMore, true);
    assert.equal(broadcasts[0].payload.nextBefore, 0);
    assert.equal(sessionStore.readSessionHistoryState('m1', 's1', 'antigravity')?.remoteEarlier, true);

    // 2. Browser scrolls up and asks for before: 0 (local SQLite top). Must forward to agent even within 60s cooldown.
    const waiter = fakeSocket('web-waiter');
    d.handleSessionGet('m1', { sessionId: 's1', ide: 'antigravity', before: 0 }, waiter);

    assert.equal(waiter.events.length, 0, 'must wait for backfill instead of answering hasMore: false');
    const agentGets = agent.events
      .filter(([e]) => e === 'session:get')
      .map(([, args]) => args[0] as SessionGetPayload);
    assert.equal(agentGets.length, 1);
    assert.deepEqual(agentGets[0], { sessionId: 's1', ide: 'antigravity', before: 0 });

    // 3. Agent backfills full 350 elements (steps 0..349, flatIndex 0..349, hasMore: false).
    d.applySessionFull(agent, {
      sessionId: 's1',
      ide: 'antigravity',
      seq: 0,
      messages: makeElements(0, 350, 0),
    });

    // Room broadcast excludes the waiting socket so it does not scramble mergeEarlierPage!
    assert.equal(broadcasts.length, 2);
    assert.deepEqual(broadcasts[1].excludeSocketIds, ['web-waiter']);
    assert.equal(broadcasts[1].payload.messages[0].id, 'step:150');

    // Waiting socket receives ONLY the anchored earlier page ending at step:230 (flatIndex 230) with before: 0.
    const waiterFulls = waiter.events
      .filter(([e]) => e === 'session:full')
      .map(([, args]) => args[0] as SessionBodyPayload);
    assert.equal(waiterFulls.length, 1);
    assert.equal(waiterFulls[0].isPage, true);
    assert.equal(waiterFulls[0].before, 0);
    assert.equal(waiterFulls[0].hasMore, true);
    assert.equal(waiterFulls[0].messages.at(-1)?.id, 'step:230');
    assert.equal(waiterFulls[0].messages[0].id, 'step:31');
    assert.equal(waiterFulls[0].nextBefore, 31);
    assert.equal(sessionStore.readSessionHistoryState('m1', 's1', 'antigravity')?.remoteEarlier, false);
  });

  it('keeps hasMore=true on local before pages when a partial tail grew past 200 elements', () => {
    const agent = fakeSocket('agent-1');
    d.register(agent, { agentId: 'm1', hostname: 'h', slots: ['antigravity'] });

    // Partial tail starts with 180 items and grows to 230 items via appends.
    d.applySessionFull(agent, {
      sessionId: 's-grow',
      ide: 'antigravity',
      seq: 0,
      hasMore: true,
      messages: makeElements(200, 180, 0),
    });
    d.applySessionAppend(agent, {
      sessionId: 's-grow',
      ide: 'antigravity',
      seq: 1,
      messages: makeElements(380, 50, 180),
    });

    // First scroll-up (before: 30) serves [0..30] locally WITH hasMore: true, nextBefore: 0 (not false!).
    const web = fakeSocket('web-1');
    d.handleSessionGet('m1', { sessionId: 's-grow', ide: 'antigravity', before: 30 }, web);
    const localReply = web.events.find(([e]) => e === 'session:full')?.[1][0] as SessionBodyPayload | undefined;
    assert.ok(localReply);
    assert.equal(localReply.messages.length, 31);
    assert.equal(localReply.messages[0].id, 'step:200');
    assert.equal(localReply.hasMore, true);
    assert.equal(localReply.nextBefore, 0);

    // Second scroll-up (before: 0) hits local top and forwards backfill to agent.
    web.events.length = 0;
    d.handleSessionGet('m1', { sessionId: 's-grow', ide: 'antigravity', before: 0 }, web);
    assert.equal(web.events.length, 0);
    const agentGets = agent.events.filter(([e]) => e === 'session:get');
    assert.equal(agentGets.length, 1);
    assert.equal((agentGets[0][1][0] as SessionGetPayload).before, 0);
  });

  it('persists earlierUnavailable=too_large on capped backfill and surfaces it on reload/second device', () => {
    const agent = fakeSocket('agent-1');
    d.register(agent, { agentId: 'm1', hostname: 'h', slots: ['antigravity'] });

    const tail = makeElements(400, 50, 0);
    d.applySessionFull(agent, {
      sessionId: 's-cap',
      ide: 'antigravity',
      seq: 0,
      hasMore: true,
      messages: tail,
    });

    const waiter = fakeSocket('web-waiter');
    d.handleSessionGet('m1', { sessionId: 's-cap', ide: 'antigravity', before: 0 }, waiter);

    // Agent replies with cached tail + earlierUnavailable: 'too_large' (hasMore omitted/false).
    d.applySessionFull(agent, {
      sessionId: 's-cap',
      ide: 'antigravity',
      seq: 0,
      earlierUnavailable: 'too_large',
      messages: tail,
    });

    const waiterReply = waiter.events.find(([e]) => e === 'session:full')?.[1][0] as SessionBodyPayload | undefined;
    assert.ok(waiterReply);
    assert.equal(waiterReply.isPage, true);
    assert.equal(waiterReply.before, 0);
    assert.equal(waiterReply.hasMore, false);
    assert.equal(waiterReply.earlierUnavailable, 'too_large');
    assert.deepEqual(waiterReply.messages.map(m => m.id), ['step:400']);

    // Reload / second device reads from SQLite and immediately gets earlierUnavailable: 'too_large'.
    const secondDevice = fakeSocket('web-2');
    d.handleSessionGet('m1', { sessionId: 's-cap', ide: 'antigravity' }, secondDevice);
    const reloadReply = secondDevice.events.find(([e]) => e === 'session:full')?.[1][0] as SessionBodyPayload | undefined;
    assert.ok(reloadReply);
    assert.equal(reloadReply.earlierUnavailable, 'too_large');
    assert.equal(reloadReply.messages.length, 50);
  });

  it('releases pendingEarlier lock immediately on session:earlier-failed without hiding the session', () => {
    const agent = fakeSocket('agent-1');
    d.register(agent, { agentId: 'm1', hostname: 'h', slots: ['antigravity'] });
    const unavailableEvents: unknown[] = [];
    d.on('session:unavailable', (_agentId: string, p: unknown) => unavailableEvents.push(p));

    d.applySessionFull(agent, {
      sessionId: 's-tr',
      ide: 'antigravity',
      seq: 0,
      hasMore: true,
      messages: makeElements(200, 40, 0),
    });

    const web = fakeSocket('web-1');
    d.handleSessionGet('m1', { sessionId: 's-tr', ide: 'antigravity', before: 0 }, web);
    assert.equal(agent.events.filter(([e]) => e === 'session:get').length, 1);

    // Duplicate before while in-flight is deduped.
    d.handleSessionGet('m1', { sessionId: 's-tr', ide: 'antigravity', before: 0 }, web);
    assert.equal(agent.events.filter(([e]) => e === 'session:get').length, 1);

    // Agent reports transient backfill failure -> clears pending lock, does NOT emit session:unavailable.
    d.applySessionEarlierFailed(agent, { sessionId: 's-tr', ide: 'antigravity', before: 0, reason: 'transient' });
    assert.equal(unavailableEvents.length, 0);

    // Next retry (even immediately at 10s) forwards a fresh session:get { before: 0 } to agent.
    now += 10_000;
    d.handleSessionGet('m1', { sessionId: 's-tr', ide: 'antigravity', before: 0 }, web);
    assert.equal(agent.events.filter(([e]) => e === 'session:get').length, 2);
  });

  it('answers hasMore: false immediately when agent is offline during a before backfill request', () => {
    const agent = fakeSocket('agent-1');
    d.register(agent, { agentId: 'm1', hostname: 'h', slots: ['antigravity'] });

    d.applySessionFull(agent, {
      sessionId: 's-off',
      ide: 'antigravity',
      seq: 0,
      hasMore: true,
      messages: makeElements(200, 30, 0),
    });
    agent.connected = false;
    d.onSocketDisconnect(agent);

    const web = fakeSocket('web-1');
    d.handleSessionGet('m1', { sessionId: 's-off', ide: 'antigravity', before: 0 }, web);
    const reply = web.events.find(([e]) => e === 'session:full')?.[1][0] as SessionBodyPayload | undefined;
    assert.ok(reply);
    assert.equal(reply.isPage, true);
    assert.equal(reply.hasMore, false);
    assert.equal(reply.before, 0);
  });

  it('clears pendingEarlier lock on session:missing so retries are never wedged', () => {
    const agent = fakeSocket('agent-1');
    d.register(agent, { agentId: 'm1', hostname: 'h', slots: ['antigravity'] });

    d.applySessionFull(agent, {
      sessionId: 's-miss',
      ide: 'antigravity',
      seq: 0,
      hasMore: true,
      messages: makeElements(200, 30, 0),
    });

    const web = fakeSocket('web-1');
    d.handleSessionGet('m1', { sessionId: 's-miss', ide: 'antigravity', before: 0 }, web);
    assert.equal(agent.events.filter(([e]) => e === 'session:get').length, 1);

    d.applySessionMissing(agent, { sessionId: 's-miss', ide: 'antigravity', reason: 'unavailable' });

    // Lock must be cleared immediately so a subsequent backfill attempt re-emits session:get.
    d.handleSessionGet('m1', { sessionId: 's-miss', ide: 'antigravity', before: 0 }, web);
    assert.equal(agent.events.filter(([e]) => e === 'session:get').length, 2);
  });

  it('preserves persisted earlier_unavailable=too_large across subsequent partial-tail refreshes after restart/eviction', () => {
    const agent = fakeSocket('agent-1');
    d.register(agent, { agentId: 'm1', hostname: 'h', slots: ['antigravity'] });

    const broadcasts: SessionBodyPayload[] = [];
    d.on('session:full', (_agentId: string, payload: SessionBodyPayload) => broadcasts.push(payload));

    // Persist capped state.
    d.applySessionFull(agent, {
      sessionId: 's-sticky',
      ide: 'antigravity',
      seq: 0,
      earlierUnavailable: 'too_large',
      messages: makeElements(400, 50, 0),
    });
    assert.deepEqual(sessionStore.readSessionHistoryState('m1', 's-sticky', 'antigravity'), {
      seq: 0,
      remoteEarlier: false,
      earlierUnavailable: 'too_large',
    });

    // Restarted or LRU-evicted agent pushes a fresh partial tail with hasMore: true (no earlierUnavailable).
    d.applySessionFull(agent, {
      sessionId: 's-sticky',
      ide: 'antigravity',
      seq: 0,
      hasMore: true,
      messages: makeElements(400, 52, 0),
    });
    assert.deepEqual(sessionStore.readSessionHistoryState('m1', 's-sticky', 'antigravity'), {
      seq: 0,
      remoteEarlier: false,
      earlierUnavailable: 'too_large',
    });
    assert.equal(broadcasts.at(-1)?.earlierUnavailable, 'too_large');
    assert.equal(broadcasts.at(-1)?.hasMore, undefined);

    // Only a non-partial full [0..N] clears earlierUnavailable.
    d.applySessionFull(agent, {
      sessionId: 's-sticky',
      ide: 'antigravity',
      seq: 0,
      messages: makeElements(0, 52, 0),
    });
    assert.deepEqual(sessionStore.readSessionHistoryState('m1', 's-sticky', 'antigravity'), {
      seq: 0,
      remoteEarlier: false,
      earlierUnavailable: undefined,
    });
  });
});
