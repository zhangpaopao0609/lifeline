import type { AgentSocket } from '../packages/server/src/agent-hub.js';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { AgentDirectory, readInboundIde } from '../packages/server/src/agent-hub.js';
import { IdentityStore } from '../packages/server/src/identity-store.js';
import { emptyCursorState } from '../packages/server/src/pages/empty-state.js';
import { SessionStore } from '../packages/server/src/session-store.js';

/**
 * Inbound `ide` rules (agent → server).
 *
 * They must cover **every** unvalidated entry, not just the session body events:
 * `state:patch`, `sessions:index`, `connection:status`, `session:sync`,
 * `session:missing`, `session:get` all reach `parseIde`-style folding otherwise, and
 * folding writes another product's state/ledger into the cursor slot silently.
 */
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

function meta(sessionId: string, ide: unknown) {
  return {
    ref: { ide, workspaceId: 'w', sessionId },
    title: sessionId,
    createdAt: 1,
    lastUpdatedAt: 2,
    isArchived: false,
    isSubagent: false,
    status: 'idle',
    messageCount: 0,
  };
}

describe('readInboundIde', () => {
  it('accepts a known kind (including cursor) and drops an unknown or retired one', () => {
    assert.equal(readInboundIde(undefined, 'codebuddy', 't'), 'codebuddy');
    assert.equal(readInboundIde(undefined, 'vscode', 't'), 'vscode');
    assert.equal(readInboundIde(undefined, 'cursor', 'state:patch'), 'cursor');
    assert.equal(readInboundIde(undefined, 'retired-ide', 'state:patch'), null);
    assert.equal(readInboundIde(undefined, 'nope', 't'), null);
    assert.equal(readInboundIde(undefined, 42, 't'), null);
  });

  it('drops absent ide whether or not the connection declared slots', () => {
    assert.equal(readInboundIde(undefined, undefined, 'state:patch'), null);
    assert.equal(readInboundIde({}, null, 'state:patch'), null);
    assert.equal(readInboundIde({ slots: ['codebuddy'] }, '', 'state:patch'), null);
    assert.equal(readInboundIde({ slots: ['codebuddy'] }, undefined, 'state:patch'), null);
    assert.equal(readInboundIde({ slots: ['grok-build', 'codebuddy'] }, undefined, 'state:patch'), null);
    assert.equal(readInboundIde({ slots: ['grok-build', 'codebuddy', 'vscode'] }, undefined, 'state:patch'), null);
  });
});

describe('inbound strictness through AgentDirectory', () => {
  let dir: string;
  let store: IdentityStore;
  let sessionStore: SessionStore;
  let d: AgentDirectory;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'inbound-'));
    store = new IdentityStore(join(dir, 'identity.sqlite'));
    sessionStore = new SessionStore(join(dir, 'sessions.sqlite'));
    d = new AgentDirectory(store, { persistDebounceMs: 0, now: () => 50, sessionStore });
  });

  afterEach(() => {
    sessionStore.close();
    try {
      store.close();
    }
    catch {
      /* already closed */
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it('drops unknown and retired-ide rows from sessions:index while accepting cursor and codebuddy', () => {
    const agent = fakeSocket('agent');
    d.register(agent, { agentId: 'm1', hostname: 'h', slots: ['grok-build', 'cursor', 'codebuddy'] });

    d.applySessionsIndex(agent, {
      sessions: [meta('s-unknown', 'nope'), meta('s-retired', 'retired-ide'), meta('s-cursor', 'cursor'), meta('s-cb', 'codebuddy')] as never,
      reportedIdes: ['nope', 'retired-ide', 'cursor', 'codebuddy'] as never,
      mode: 'delta',
    });

    const ids = d.readSessionIndex('m1').map(row => `${row.ref.ide}:${row.ref.sessionId}`).sort();
    assert.deepEqual(ids, ['codebuddy:s-cb', 'cursor:s-cursor']);
    assert.equal(d.getCursorState('m1').chatTabs?.length ?? 0, 0);
  });

  it('drops an ide-less sessions:index for both modern and legacy agents', () => {
    const modern = fakeSocket('m2');
    d.register(modern, { agentId: 'm2', hostname: 'h', slots: ['grok-build', 'codebuddy'] });
    d.applySessionsIndex(modern, { sessions: [meta('s-none', undefined)] as never, mode: 'delta' });
    assert.equal(d.readSessionIndex('m2').length, 0);

    const legacy = fakeSocket('m3');
    d.register(legacy, { agentId: 'm3', hostname: 'h' });
    d.applySessionsIndex(legacy, { sessions: [meta('s-legacy', undefined)] as never, mode: 'delta' });
    assert.equal(d.readSessionIndex('m3').length, 0);
  });

  it('drops an unknown ide on connection:status and on state:patch', () => {
    const agent = fakeSocket('agent');
    d.register(agent, { agentId: 'm1', hostname: 'h', slots: ['grok-build', 'codebuddy'] });

    d.applyConnection(agent, { ide: 'nope' as never, connected: true });
    d.applyPatch(agent, { ide: 'nope', patch: { agentStatus: 'generating' } });

    const state = d.getCursorState('m1');
    assert.equal(state.connected, false);
    assert.notEqual(state.agentStatus, 'generating');
  });

  it('drops ide-less connection:status and state:patch even when no slots were declared', () => {
    const agent = fakeSocket('agent');
    d.register(agent, { agentId: 'm1', hostname: 'h' });

    d.applyConnection(agent, { connected: true });
    d.applyPatch(agent, { agentStatus: 'generating' });

    assert.deepEqual(d.getState('m1')?.ides, {});
    const state = d.getCursorState('m1');
    assert.equal(state.connected, false);
    assert.notEqual(state.agentStatus, 'generating');
  });

  it('filters unknown or retired IDEs out of liveIdes and slots on register', () => {
    const mixed = fakeSocket('s-mixed');
    const id = d.registerInbound(mixed, {
      agentId: 'm-mixed',
      hostname: 'h',
      liveIdes: ['retired-ide', 'codebuddy'],
      slots: ['retired-ide', 'codebuddy'],
    });
    assert.equal(id, 'm-mixed');
    const connMap = (d as unknown as {
      agents: Map<string, { liveIdes?: string[]; slots?: string[] }>;
    }).agents;
    assert.deepEqual(connMap.get('m-mixed')?.liveIdes, ['codebuddy']);
    assert.deepEqual(connMap.get('m-mixed')?.slots, ['codebuddy']);

    // Observable behavior via contentOnly: retired-only liveIdes reduces to [] (contentOnly = true),
    // while ['retired-ide', 'codebuddy'] keeps 'codebuddy' (contentOnly = false).
    const retiredOnly = fakeSocket('s-retired');
    d.register(retiredOnly, { agentId: 'm-retired', hostname: 'h2', liveIdes: ['retired-ide'] });
    d.applySessionsIndex(mixed, { sessions: [meta('s1', 'codebuddy')] as never });
    d.applySessionsIndex(retiredOnly, { sessions: [meta('s2', 'codebuddy')] as never });

    assert.equal(d.listMachines().find(m => m.agentId === 'm-mixed')?.contentOnly, false);
    assert.equal(d.listMachines().find(m => m.agentId === 'm-retired')?.contentOnly, true);
  });

  it('emits zero sessions:index events and writes nothing when all incoming entries are retired/unknown', () => {
    const agent = fakeSocket('agent');
    d.register(agent, { agentId: 'm1', hostname: 'h', slots: ['codebuddy'] });

    const emitted: unknown[] = [];
    d.on('sessions:index', (_agentId: string, payload: unknown) => emitted.push(payload));

    d.applySessionsIndex(agent, {
      sessions: [meta('s-retired', 'retired-ide')] as never,
      reportedIdes: ['retired-ide'] as never,
    });
    assert.equal(emitted.length, 0);
    assert.deepEqual(sessionStore.readIndex('m1'), []);
    assert.equal(d.listMachines().find(m => m.agentId === 'm1')?.contentIdes, undefined);

    // Seed a valid codebuddy session, then send retired-only payloads (empty authoritative, retired delta,
    // and mis-declared delta removal): none may write, delete, or emit.
    d.applySessionsIndex(agent, {
      sessions: [meta('s-keep', 'codebuddy')] as never,
      reportedIdes: ['codebuddy'],
    });
    emitted.length = 0;

    d.applySessionsIndex(agent, {
      sessions: [],
      reportedIdes: ['retired-ide'] as never,
    });
    d.applySessionsIndex(agent, {
      mode: 'delta',
      sessions: [],
      removed: [{ ide: 'retired-ide', sessionId: 's-retired' }] as never,
    });
    d.applySessionsIndex(agent, {
      mode: 'delta',
      sessions: [],
      reportedIdes: ['retired-ide'] as never,
      removed: [{ ide: 'codebuddy', sessionId: 's-keep' }],
    });

    assert.equal(emitted.length, 0);
    assert.deepEqual(sessionStore.readIndex('m1').map(r => r.ref.sessionId), ['s-keep']);
  });

  it('rejects sendCommand without ide or with unknown ide using ide-agent-incompatible', () => {
    const agent = fakeSocket('agent');
    const reply = fakeSocket('web');
    d.register(agent, { agentId: 'm1', hostname: 'h', slots: ['grok-build', 'codebuddy'] });

    d.sendCommand('m1', 'command:send_message', { commandId: 'c-missing', text: 'hi' }, reply);
    d.sendCommand('m1', 'command:send_message', { commandId: 'c-retired', ide: 'retired-ide' as never, text: 'hi' }, reply);

    const results = reply.events
      .filter(([ev]) => ev === 'command:result')
      .map(([, args]) => args[0] as { commandId: string; ok: boolean; errorCode?: string });
    assert.equal(results.length, 2);
    assert.equal(results[0]?.commandId, 'c-missing');
    assert.equal(results[0]?.ok, false);
    assert.equal(results[0]?.errorCode, 'ide-agent-incompatible');
    assert.equal(results[1]?.commandId, 'c-retired');
    assert.equal(results[1]?.ok, false);
    assert.equal(results[1]?.errorCode, 'ide-agent-incompatible');
    assert.equal(agent.events.filter(([ev]) => ev.startsWith('command:')).length, 0);
  });

  it('strips, drops, and rejects retired-ide traffic while accepting cursor and codebuddy', () => {
    const agent = fakeSocket('s-old');
    const reply = fakeSocket('web');
    const id = d.registerInbound(agent, {
      agentId: 'm-old',
      hostname: 'old-mac',
      liveIdes: ['retired-ide', 'cursor', 'codebuddy'],
      slots: ['retired-ide', 'cursor', 'codebuddy'],
    });
    assert.equal(id, 'm-old');

    const connMap = (d as unknown as {
      agents: Map<string, { liveIdes?: string[]; slots?: string[] }>;
    }).agents;
    assert.deepEqual(connMap.get('m-old')?.liveIdes, ['cursor', 'codebuddy']);
    assert.deepEqual(connMap.get('m-old')?.slots, ['cursor', 'codebuddy']);

    // state:full carrying retired-ide, cursor, and codebuddy strips retired-ide and keeps cursor + codebuddy
    d.applyFull(agent, {
      ides: {
        'retired-ide': { ...emptyCursorState(), connected: true, agentStatus: 'generating' },
        'cursor': { ...emptyCursorState(), connected: true, agentStatus: 'idle' },
        'codebuddy': { ...emptyCursorState(), connected: true, agentStatus: 'idle' },
      } as never,
    });
    assert.deepEqual(Object.keys(d.getState('m-old')?.ides ?? {}).sort(), ['codebuddy', 'cursor']);
    assert.equal(d.getState('m-old')?.ides.cursor?.connected, true);
    assert.equal(d.getState('m-old')?.ides.codebuddy?.connected, true);
    assert.equal(d.getState('m-old')?.ides.codebuddy?.agentStatus, 'idle');

    // state:patch and connection:status targeting retired-ide are dropped without mutating cursor or codebuddy
    d.applyPatch(agent, { ide: 'retired-ide', patch: { agentStatus: 'generating' } });
    d.applyConnection(agent, { ide: 'retired-ide' as never, connected: true });
    assert.deepEqual(Object.keys(d.getState('m-old')?.ides ?? {}).sort(), ['codebuddy', 'cursor']);
    assert.equal(d.getState('m-old')?.ides.cursor?.agentStatus, 'idle');
    assert.equal(d.getState('m-old')?.ides.codebuddy?.agentStatus, 'idle');

    // cursor and codebuddy patches continue to work
    d.applyPatch(agent, { ide: 'cursor', patch: { agentStatus: 'generating' } });
    d.applyPatch(agent, { ide: 'codebuddy', patch: { agentStatus: 'generating' } });
    assert.equal(d.getState('m-old')?.ides.cursor?.agentStatus, 'generating');
    assert.equal(d.getState('m-old')?.ides.codebuddy?.agentStatus, 'generating');

    // retired-ide-only sessions:index emits zero events and writes nothing
    const emitted: unknown[] = [];
    d.on('sessions:index', (_agentId: string, payload: unknown) => emitted.push(payload));

    d.applySessionsIndex(agent, {
      sessions: [meta('s-ret-1', 'retired-ide')] as never,
      reportedIdes: ['retired-ide'] as never,
    });
    assert.equal(emitted.length, 0);
    assert.deepEqual(sessionStore.readIndex('m-old'), []);
    assert.equal(d.listMachines().find(m => m.agentId === 'm-old')?.contentIdes, undefined);

    // Seed valid cursor + codebuddy sessions and verify a subsequent retired-ide-only tick still emits nothing
    d.applySessionsIndex(agent, {
      sessions: [meta('s-cur-1', 'cursor'), meta('s-cb-1', 'codebuddy')] as never,
      reportedIdes: ['cursor', 'codebuddy'],
    });
    assert.equal(emitted.length, 1);
    emitted.length = 0;

    d.applySessionsIndex(agent, {
      sessions: [meta('s-ret-2', 'retired-ide')] as never,
      reportedIdes: ['retired-ide'] as never,
    });
    assert.equal(emitted.length, 0);
    assert.deepEqual(
      sessionStore.readIndex('m-old').map(r => `${r.ref.ide}:${r.ref.sessionId}`).sort(),
      ['codebuddy:s-cb-1', 'cursor:s-cur-1'],
    );

    // sendCommand targeting retired-ide is rejected while cursor and codebuddy forward normally
    agent.events.length = 0;
    d.sendCommand('m-old', 'command:send_message', { commandId: 'c-retired', ide: 'retired-ide' as never, text: 'hi' }, reply);
    d.sendCommand('m-old', 'command:send_message', { commandId: 'c-cursor', ide: 'cursor', text: 'hi' }, reply);
    d.sendCommand('m-old', 'command:send_message', { commandId: 'c-cb', ide: 'codebuddy', text: 'hello' }, reply);

    const results = reply.events
      .filter(([ev]) => ev === 'command:result')
      .map(([, args]) => args[0] as { commandId: string; ok: boolean; errorCode?: string });
    assert.deepEqual(results, [{
      commandId: 'c-retired',
      ok: false,
      error: 'Missing or unsupported IDE slot',
      errorCode: 'ide-agent-incompatible',
    }]);
    const forwarded = agent.events.filter(([ev]) => ev === 'command:send_message');
    assert.equal(forwarded.length, 2);
    assert.equal((forwarded[0]?.[1][0] as { commandId: string; ide: string }).commandId, 'c-cursor');
    assert.equal((forwarded[0]?.[1][0] as { commandId: string; ide: string }).ide, 'cursor');
    assert.equal((forwarded[1]?.[1][0] as { commandId: string; ide: string }).commandId, 'c-cb');
    assert.equal((forwarded[1]?.[1][0] as { commandId: string; ide: string }).ide, 'codebuddy');
  });
});
