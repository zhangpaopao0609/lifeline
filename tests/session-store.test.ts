import type { SessionMeta } from '../packages/agent/src/sources/types.js';
import type { ChatElement } from '../packages/server/src/types.js';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { AgentDirectory } from '../packages/server/src/agent-hub.js';
import { IdentityStore } from '../packages/server/src/identity-store.js';
import { SessionStore } from '../packages/server/src/session-store.js';

function meta(agentExtra: Partial<SessionMeta> = {}): SessionMeta {
  return {
    ref: { ide: 'grok-build', workspaceId: 'ws', sessionId: 's1' },
    title: 'T',
    createdAt: 1,
    lastUpdatedAt: 2,
    isArchived: false,
    isSubagent: false,
    status: 'idle',
    messageCount: 1,
    ...agentExtra,
  };
}

describe('SessionStore', () => {
  let dir: string;
  let store: SessionStore;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sess-'));
    store = new SessionStore(join(dir, 'sessions.sqlite'));
  });
  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('accepts composers with null lastUpdatedAt instead of crashing', () => {
    store.writeIndex('agent-a', [
      meta({ lastUpdatedAt: undefined as unknown as number, createdAt: 9 }),
      meta({
        ref: { ide: 'grok-build', workspaceId: 'ws', sessionId: 's2' },
        lastUpdatedAt: null as unknown as number,
        createdAt: null as unknown as number,
      }),
    ]);
    const rows = store.readIndex('agent-a');
    assert.equal(rows.length, 2);
    assert.equal(rows.some(r => r.ref.sessionId === 's1'), true);
    assert.equal(rows.some(r => r.ref.sessionId === 's2'), true);
  });

  it('round-trips index and session body', () => {
    store.writeIndex('agent-a', [meta()]);
    assert.equal(store.readIndex('agent-a')[0].title, 'T');
    const messages: ChatElement[] = [
      { type: 'human', id: 'h1', flatIndex: 0, text: 'hi', mentions: [] },
    ];
    store.writeSession('agent-a', 's1', messages, 'grok-build');
    assert.equal(store.readSession('agent-a', 's1', 'grok-build')?.[0].id, 'h1');
  });

  it('keeps two machines with the same session_id apart', () => {
    store.writeIndex('agent-a', [meta()]);
    store.writeIndex('agent-b', [meta({ title: 'Other' })]);
    store.writeSession('agent-a', 's1', [
      { type: 'human', id: 'h1', flatIndex: 0, text: 'a', mentions: [] },
    ], 'grok-build');
    store.writeSession('agent-b', 's1', [
      { type: 'human', id: 'h1', flatIndex: 0, text: 'b', mentions: [] },
    ], 'grok-build');
    assert.equal((store.readSession('agent-a', 's1', 'grok-build')?.[0] as { text: string }).text, 'a');
    assert.equal((store.readSession('agent-b', 's1', 'grok-build')?.[0] as { text: string }).text, 'b');
    assert.equal(store.readIndex('agent-a')[0].title, 'T');
    assert.equal(store.readIndex('agent-b')[0].title, 'Other');
  });

  it('append overlays by id and strips actions', () => {
    store.writeSession('agent-a', 's1', [
      { type: 'tool', id: 't1', flatIndex: 0, toolCallId: 'c1', status: 'loading', action: 'Read', details: '' },
    ], 'grok-build');
    const merged = store.appendSession('agent-a', 's1', [
      {
        type: 'tool',
        id: 't1',
        flatIndex: 0,
        toolCallId: 'c1',
        status: 'completed',
        action: 'Read',
        details: '',
        actions: [{ label: 'Run', type: 'run', selectorPath: 'secret' }],
      } as ChatElement,
    ], 'grok-build');
    const tool = merged[0] as { status: string; actions?: unknown };
    assert.equal(tool.status, 'completed');
    assert.equal(tool.actions, undefined);
  });

  describe('flatIndex collisions from the wire', () => {
    const human = (id: string, flatIndex: number, text = id): ChatElement =>
      ({ type: 'human', id, flatIndex, text, mentions: [] });
    const seed = (n: number): void => {
      store.writeSession('agent-a', 's1', Array.from({ length: n }, (_, i) => human(`old${i}`, i)), 'grok-build', 0);
    };
    const order = (): string[] => (store.readSession('agent-a', 's1', 'grok-build') ?? []).map(m => m.id);

    it('an agent numbering from 0 again lands after the held rows, not in the middle (2026-09-30)', () => {
      seed(5);
      const stored = store.appendMessages('agent-a', 's1', [human('new0', 0), human('new1', 1)], 'grok-build', 1);
      assert.deepEqual(stored.map(m => m.flatIndex), [5, 6]);
      assert.deepEqual(order(), ['old0', 'old1', 'old2', 'old3', 'old4', 'new0', 'new1']);
      // The payload carries the corrected number too — that is what watchers and the page reader see.
      assert.equal((store.readSession('agent-a', 's1', 'grok-build')?.[5] as ChatElement).flatIndex, 5);
    });

    it('a streamed update re-sent with a stale number keeps the slot it was given', () => {
      seed(3);
      store.appendMessages('agent-a', 's1', [human('new0', 0, 'part')], 'grok-build', 1);
      store.appendMessages('agent-a', 's1', [human('new0', 0, 'part+more')], 'grok-build', 2);
      assert.deepEqual(order(), ['old0', 'old1', 'old2', 'new0']);
      assert.equal((store.readSession('agent-a', 's1', 'grok-build')?.[3] as { text: string }).text, 'part+more');
    });

    it('a correctly numbered append is written exactly as sent', () => {
      seed(3);
      const stored = store.appendMessages('agent-a', 's1', [human('new0', 3), human('new1', 4)], 'grok-build', 1);
      assert.deepEqual(stored.map(m => m.flatIndex), [3, 4]);
      assert.deepEqual(order(), ['old0', 'old1', 'old2', 'new0', 'new1']);
    });

    it('a full re-projection that legitimately shifts rows is not renumbered (patch-all)', () => {
      seed(3);
      // An earlier message shows up late: it takes slot 1 and everything after it moves down by one.
      const projection = [human('old0', 0), human('mid', 1), human('old1', 2), human('old2', 3)];
      const stored = store.appendMessages('agent-a', 's1', projection, 'grok-build', 1);
      assert.deepEqual(stored.map(m => m.flatIndex), [0, 1, 2, 3]);
      assert.deepEqual(order(), ['old0', 'mid', 'old1', 'old2']);
    });

    it('duplicates inside one batch do not stack on the same slot', () => {
      seed(2);
      const stored = store.appendMessages('agent-a', 's1', [human('n0', 7), human('n1', 7)], 'grok-build', 1);
      assert.deepEqual(stored.map(m => m.flatIndex), [7, 8]);
      assert.deepEqual(order(), ['old0', 'old1', 'n0', 'n1']);
    });
  });

  it('keeps the body stream seq per session (full resets, append advances)', () => {
    const appendMessage: ChatElement = { type: 'assistant', id: 'a1', flatIndex: 1, text: 'yo' };
    store.writeSession(
      'agent-a',
      's1',
      [{ type: 'human', id: 'h1', flatIndex: 0, text: 'hi', mentions: [] }],
      'grok-build',
      0,
    );
    assert.equal(store.readSessionSeq('agent-a', 's1', 'grok-build'), 0);
    store.appendSession('agent-a', 's1', [appendMessage], 'grok-build', 1);
    assert.equal(store.readSessionSeq('agent-a', 's1', 'grok-build'), 1);
    // append without seq (old agent): keep the last known value, do not rewind
    store.appendSession('agent-a', 's1', [{ ...appendMessage, flatIndex: 2 }], 'grok-build');
    assert.equal(store.readSessionSeq('agent-a', 's1', 'grok-build'), 1);
    // full resets to zero
    store.writeSession('agent-a', 's1', [], 'grok-build', 0);
    assert.equal(store.readSessionSeq('agent-a', 's1', 'grok-build'), 0);
    // Unknown session / the other ide do not leak across
    assert.equal(store.readSessionSeq('agent-a', 'nope', 'grok-build'), null);
    assert.equal(store.readSessionSeq('agent-a', 's1', 'codebuddy'), null);
  });

  it('keeps the same sessionId on two ides apart', () => {
    store.writeIndex('agent-a', [
      meta({ ref: { ide: 'grok-build', workspaceId: 'ws', sessionId: 's1' }, title: 'G' }),
      meta({ ref: { ide: 'codebuddy', workspaceId: 'ws', sessionId: 's1' }, title: 'B' }),
    ]);
    const rows = store.readIndex('agent-a');
    assert.equal(rows.find(r => r.ref.ide === 'grok-build')?.title, 'G');
    assert.equal(rows.find(r => r.ref.ide === 'codebuddy')?.title, 'B');
    store.writeSession('agent-a', 's1', [
      { type: 'human', id: 'h1', flatIndex: 0, text: 'g', mentions: [] },
    ], 'grok-build');
    store.writeSession('agent-a', 's1', [
      { type: 'human', id: 'h1', flatIndex: 0, text: 'b', mentions: [] },
    ], 'codebuddy');
    assert.equal((store.readSession('agent-a', 's1', 'grok-build')?.[0] as { text: string }).text, 'g');
    assert.equal((store.readSession('agent-a', 's1', 'codebuddy')?.[0] as { text: string }).text, 'b');
  });

  it('single-ide writeIndex does not delete codebuddy rows', () => {
    store.writeIndex('agent-a', [
      meta({ ref: { ide: 'grok-build', workspaceId: 'ws', sessionId: 'g1' } }),
      meta({ ref: { ide: 'codebuddy', workspaceId: 'ws', sessionId: 'b1' }, title: 'Keep' }),
    ]);
    store.writeIndex('agent-a', [
      meta({ ref: { ide: 'grok-build', workspaceId: 'ws', sessionId: 'g2' }, title: 'NewG' }),
    ]);
    const rows = store.readIndex('agent-a');
    assert.equal(rows.some(r => r.ref.ide === 'codebuddy' && r.ref.sessionId === 'b1'), true);
    assert.equal(rows.some(r => r.ref.ide === 'grok-build' && r.ref.sessionId === 'g1'), false);
    assert.equal(rows.some(r => r.ref.sessionId === 'g2'), true);
  });

  it('deletes grok-build rows when reportedIdes includes an empty grok-build tick', () => {
    store.writeIndex('agent-a', [
      meta({ ref: { ide: 'grok-build', workspaceId: 'ws', sessionId: 'g1' } }),
      meta({ ref: { ide: 'codebuddy', workspaceId: 'ws', sessionId: 'b1' }, title: 'Keep' }),
    ]);
    store.writeIndex(
      'agent-a',
      [meta({ ref: { ide: 'codebuddy', workspaceId: 'ws', sessionId: 'b1' }, title: 'Keep' })],
      ['grok-build', 'codebuddy'],
    );
    const rows = store.readIndex('agent-a');
    assert.equal(rows.some(r => r.ref.ide === 'grok-build'), false);
    assert.equal(rows.some(r => r.ref.ide === 'codebuddy' && r.ref.sessionId === 'b1'), true);
  });

  it('migrates a pre-ide database to ide=cursor', async () => {
    store.close();
    const Database = (await import('better-sqlite3')).default;
    const dbPath = join(dir, 'legacy.sqlite');
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE sessions (
        agent_id TEXT NOT NULL, session_id TEXT NOT NULL,
        meta_json TEXT NOT NULL, last_updated_at INTEGER NOT NULL,
        PRIMARY KEY (agent_id, session_id)
      );
      CREATE TABLE messages (
        agent_id TEXT NOT NULL, session_id TEXT NOT NULL, message_id TEXT NOT NULL,
        flat_index INTEGER NOT NULL, payload TEXT NOT NULL,
        PRIMARY KEY (agent_id, session_id, message_id)
      );
    `);
    db.prepare('INSERT INTO sessions VALUES (?,?,?,?)').run(
      'agent-a',
      's1',
      JSON.stringify(meta({ ref: { ide: 'cursor' as never, workspaceId: 'ws', sessionId: 's1' } })),
      2,
    );
    db.close();
    store = new SessionStore(dbPath);
    const rows = store.readIndex('agent-a');
    assert.equal(rows[0].ref.sessionId, 's1');
    store.writeSession('agent-a', 's1', [
      { type: 'human', id: 'h2', flatIndex: 0, text: 'b', mentions: [] },
    ], 'codebuddy');
    assert.equal(store.readSession('agent-a', 's1', 'cursor' as never), null);
  });

  it('pages a session body tail-first with nextBefore', () => {
    const body: ChatElement[] = Array.from({ length: 450 }, (_, i) => ({
      type: 'assistant',
      id: `a${i}`,
      flatIndex: i,
      text: `${i}`,
    }));
    store.writeSession('agent-a', 's1', body, 'grok-build');

    const tail = store.readSessionPage('agent-a', 's1', 'grok-build', { limit: 200 });
    assert.equal(tail?.messages.length, 200);
    assert.equal(tail?.messages[0].id, 'a250');
    assert.equal(tail?.messages[199].id, 'a449');
    assert.equal(tail?.hasMore, true);
    assert.equal(tail?.nextBefore, 250);

    const prev = store.readSessionPage('agent-a', 's1', 'grok-build', { before: tail!.nextBefore, limit: 200 });
    assert.equal(prev?.messages[0].id, 'a51');
    assert.equal(prev?.messages[prev.messages.length - 1].id, 'a250', '页尾是 overlap token = 尾页首条');
    assert.equal(prev?.hasMore, true);
    assert.equal(prev?.nextBefore, 51);

    const first = store.readSessionPage('agent-a', 's1', 'grok-build', { before: prev!.nextBefore, limit: 200 });
    assert.equal(first?.messages[0].id, 'a0');
    assert.equal(first?.messages[first.messages.length - 1].id, 'a51');
    assert.equal(first?.hasMore, false);
    assert.equal(first?.nextBefore, undefined);

    assert.equal(store.readSessionPage('agent-a', 's1', 'grok-build', { before: -1, limit: 200 }), null);
    assert.equal(store.readSessionPage('agent-a', 's1', 'grok-build', { before: 0, limit: 200 })?.messages[0].id, 'a0', 'lte(0) 是 overlap 那一条，不是空');
    assert.equal(store.readSessionPage('agent-a', 's1', 'grok-build', { before: 0, limit: 200 })?.hasMore, false);
    assert.equal(store.readSessionPage('agent-a', 'nope', 'grok-build', { limit: 200 }), null);
  });

  it('clamps the page limit and keeps two ides apart', () => {
    const body: ChatElement[] = Array.from({ length: 10 }, (_, i) => ({
      type: 'assistant',
      id: `a${i}`,
      flatIndex: i,
      text: `${i}`,
    }));
    store.writeSession('agent-a', 's1', body, 'grok-build');
    store.writeSession('agent-a', 's1', body.slice(0, 4), 'codebuddy');

    const page = store.readSessionPage('agent-a', 's1', 'grok-build', { limit: 100_000 });
    assert.equal(page?.messages.length, 10, 'limit 被夹到 SESSION_PAGE_ITEMS，但会话本来就短');
    assert.equal(store.readSessionPage('agent-a', 's1', 'codebuddy', { limit: 200 })?.messages.length, 4);
    assert.equal(store.readSessionPage('agent-a', 's1', 'grok-build', { limit: 0 })?.messages.length, 1, 'limit 下限 1');
  });

  it('pruneSlotsNotIn deletes orphaned ide rows across sessions, messages, and session_seq atomically', () => {
    const msg = (id: string, text = id): ChatElement => ({ type: 'human', id, flatIndex: 0, text, mentions: [] });
    store.writeIndex('agent-a', [
      meta({ ref: { ide: 'grok-build', workspaceId: 'ws', sessionId: 's-gb' }, title: 'gb' }),
      meta({ ref: { ide: 'codebuddy', workspaceId: 'ws', sessionId: 's-cb' }, title: 'cb' }),
      meta({ ref: { ide: 'codebuddy-insiders', workspaceId: 'ws', sessionId: 's-ins-1' }, title: 'ins1' }),
    ]);
    store.writeSession('agent-a', 's-gb', [msg('h1', 'gb')], 'grok-build', 3);
    store.writeSession('agent-a', 's-cb', [msg('h2', 'cb')], 'codebuddy', 3);
    store.writeSession('agent-a', 's-ins-1', [msg('h3', 'ins1')], 'codebuddy-insiders', 3);
    // Message+seq-only session with no row in `sessions` for this sessionId.
    store.writeSession('agent-a', 's-ins-msg-only', [msg('h4', 'ins2')], 'codebuddy-insiders', 5);

    // Another agent that has ONLY messages + session_seq rows (no `sessions` row at all) to prove all 3 tables are scanned.
    store.writeSession('agent-c', 's-orphan', [msg('h5', 'orphan')], 'codebuddy-insiders', 4);

    // Unrelated machine's codebuddy-insiders rows must stay untouched.
    store.writeIndex('agent-b', [
      meta({ ref: { ide: 'codebuddy-insiders', workspaceId: 'ws', sessionId: 's-b' }, title: 'b' }),
    ]);
    store.writeSession('agent-b', 's-b', [msg('hb', 'b')], 'codebuddy-insiders', 7);

    const pruned = store.pruneSlotsNotIn('agent-a', new Set(['grok-build', 'codebuddy']));
    assert.deepEqual(pruned, ['codebuddy-insiders']);

    assert.deepEqual(
      store.readIndex('agent-a').map(r => `${r.ref.ide}:${r.ref.sessionId}`).sort(),
      ['codebuddy:s-cb', 'grok-build:s-gb'],
    );
    assert.equal(store.readSession('agent-a', 's-ins-1', 'codebuddy-insiders'), null);
    assert.equal(store.readSessionSeq('agent-a', 's-ins-1', 'codebuddy-insiders'), null);
    assert.equal(store.readSession('agent-a', 's-ins-msg-only', 'codebuddy-insiders'), null);
    assert.equal(store.readSessionSeq('agent-a', 's-ins-msg-only', 'codebuddy-insiders'), null);

    // Kept slots on agent-a remain intact.
    assert.equal(store.readSession('agent-a', 's-gb', 'grok-build')?.[0].id, 'h1');
    assert.equal(store.readSessionSeq('agent-a', 's-gb', 'grok-build'), 3);
    assert.equal(store.readSession('agent-a', 's-cb', 'codebuddy')?.[0].id, 'h2');
    assert.equal(store.readSessionSeq('agent-a', 's-cb', 'codebuddy'), 3);

    // agent-b remains completely intact.
    assert.deepEqual(store.readIndex('agent-b').map(r => r.ref.sessionId), ['s-b']);
    assert.equal(store.readSession('agent-b', 's-b', 'codebuddy-insiders')?.[0].id, 'hb');
    assert.equal(store.readSessionSeq('agent-b', 's-b', 'codebuddy-insiders'), 7);

    // Calling again is a no-op.
    assert.deepEqual(store.pruneSlotsNotIn('agent-a', new Set(['grok-build', 'codebuddy'])), []);

    // Table scan independence: agent-c has no `sessions` row at all, yet messages + session_seq are still discovered & deleted.
    assert.deepEqual(store.pruneSlotsNotIn('agent-c', new Set(['grok-build', 'codebuddy'])), ['codebuddy-insiders']);
    assert.equal(store.readSession('agent-c', 's-orphan', 'codebuddy-insiders'), null);
    assert.equal(store.readSessionSeq('agent-c', 's-orphan', 'codebuddy-insiders'), null);
  });

  it('persists remoteEarlier and earlierUnavailable across store reopen, preserves them on append, and migrates pre-existing DBs', () => {
    const msg = (id: string, flatIndex: number): ChatElement => ({ type: 'assistant', id, flatIndex, text: id });
    store.writeSession('agent-a', 's-tail', [msg('m200', 0), msg('m201', 1)], 'antigravity', 0, {
      remoteEarlier: true,
    });
    assert.deepEqual(store.readSessionHistoryState('agent-a', 's-tail', 'antigravity'), {
      seq: 0,
      remoteEarlier: true,
      earlierUnavailable: undefined,
    });

    // appendMessages preserves remoteEarlier.
    store.appendMessages('agent-a', 's-tail', [msg('m202', 2)], 'antigravity', 1);
    assert.deepEqual(store.readSessionHistoryState('agent-a', 's-tail', 'antigravity'), {
      seq: 1,
      remoteEarlier: true,
      earlierUnavailable: undefined,
    });

    // Cap hit persists earlierUnavailable and clears remoteEarlier.
    store.writeSession('agent-a', 's-tail', [msg('m200', 0), msg('m201', 1), msg('m202', 2)], 'antigravity', 0, {
      remoteEarlier: false,
      earlierUnavailable: 'too_large',
    });
    const dbFile = join(dir, 'sessions.sqlite');
    store.close();
    store = new SessionStore(dbFile);
    assert.deepEqual(store.readSessionHistoryState('agent-a', 's-tail', 'antigravity'), {
      seq: 0,
      remoteEarlier: false,
      earlierUnavailable: 'too_large',
    });

    // Full backfill clears both flags.
    store.writeSession('agent-a', 's-tail', [msg('m0', 0), msg('m200', 1)], 'antigravity', 0, {
      remoteEarlier: false,
    });
    assert.deepEqual(store.readSessionHistoryState('agent-a', 's-tail', 'antigravity'), {
      seq: 0,
      remoteEarlier: false,
      earlierUnavailable: undefined,
    });
  });

  it('migrates pre-existing session_seq table idempotently without losing last_seq', async () => {
    const { loadBetterSqlite3 } = await import('../packages/server/src/load-sqlite.js');
    const Database = loadBetterSqlite3();
    const legacyPath = join(dir, 'legacy.sqlite');
    const raw = new Database(legacyPath);
    raw.exec(`
      CREATE TABLE session_seq (
        agent_id TEXT NOT NULL,
        ide TEXT NOT NULL,
        session_id TEXT NOT NULL,
        last_seq INTEGER NOT NULL,
        PRIMARY KEY (agent_id, ide, session_id)
      );
      INSERT INTO session_seq (agent_id, ide, session_id, last_seq)
      VALUES ('agent-legacy', 'antigravity', 's-old', 7);
    `);
    raw.close();

    const migrated = new SessionStore(legacyPath);
    try {
      assert.deepEqual(migrated.readSessionHistoryState('agent-legacy', 's-old', 'antigravity'), {
        seq: 7,
        remoteEarlier: false,
        earlierUnavailable: undefined,
      });
      migrated.writeSession('agent-legacy', 's-old', [
        { type: 'assistant', id: 'm1', flatIndex: 0, text: 'hi' },
      ], 'antigravity', 8, { remoteEarlier: true });
      assert.deepEqual(migrated.readSessionHistoryState('agent-legacy', 's-old', 'antigravity'), {
        seq: 8,
        remoteEarlier: true,
        earlierUnavailable: undefined,
      });
    }
    finally {
      migrated.close();
    }
  });

  it('writeIndex and mergeIndex accept cursor while ignoring unknown or retired-ide rows', () => {
    const retired = meta({ ref: { ide: 'retired-ide' as never, workspaceId: 'ws', sessionId: 's-retired' }, title: 'Old' });
    const cursorRow = meta({ ref: { ide: 'cursor', workspaceId: 'ws', sessionId: 's-cursor' }, title: 'Legacy Cursor' });
    const valid = meta({ ref: { ide: 'codebuddy', workspaceId: 'ws', sessionId: 's-cb' }, title: 'Valid' });

    store.writeIndex('agent-a', [retired, cursorRow, valid]);
    assert.deepEqual(
      store.readIndex('agent-a').map(r => `${r.ref.ide}:${r.ref.sessionId}`).sort(),
      ['codebuddy:s-cb', 'cursor:s-cursor'],
    );

    const retired2 = meta({ ref: { ide: 'retired-ide' as never, workspaceId: 'ws', sessionId: 's-retired-2' }, title: 'Old2' });
    const cursorRow2 = meta({ ref: { ide: 'cursor', workspaceId: 'ws', sessionId: 's-cursor-2' }, title: 'Legacy Cursor 2' });
    store.mergeIndex('agent-a', [retired2, cursorRow2]);
    assert.deepEqual(
      store.readIndex('agent-a').map(r => `${r.ref.ide}:${r.ref.sessionId}`).sort(),
      ['codebuddy:s-cb', 'cursor:s-cursor', 'cursor:s-cursor-2'],
    );
  });

  it('pruneSlotsNotIn deletes pre-existing cursor and retired-ide rows from sessions, messages, and session_seq while returning only known pruned IDEs', async () => {
    const { loadBetterSqlite3 } = await import('../packages/server/src/load-sqlite.js');
    const Database = loadBetterSqlite3();
    const dbPath = join(dir, 'sessions.sqlite');
    const msg = (id: string): ChatElement => ({ type: 'human', id, flatIndex: 0, text: id, mentions: [] });

    store.writeIndex('agent-a', [
      meta({ ref: { ide: 'grok-build', workspaceId: 'ws', sessionId: 's-gb' }, title: 'gb' }),
      meta({ ref: { ide: 'codebuddy', workspaceId: 'ws', sessionId: 's-cb' }, title: 'cb' }),
      meta({ ref: { ide: 'codebuddy-insiders', workspaceId: 'ws', sessionId: 's-ins' }, title: 'ins' }),
    ]);
    store.writeSession('agent-a', 's-gb', [msg('h-gb')], 'grok-build', 1);
    store.writeSession('agent-a', 's-cb', [msg('h-cb')], 'codebuddy', 2);
    store.writeSession('agent-a', 's-ins', [msg('h-ins')], 'codebuddy-insiders', 4);
    store.writeIndex('agent-b', [
      meta({ ref: { ide: 'grok-build', workspaceId: 'ws', sessionId: 's-gb-b' }, title: 'gb-b' }),
      meta({ ref: { ide: 'codebuddy', workspaceId: 'ws', sessionId: 's-cb-b' }, title: 'cb-b' }),
    ]);
    store.writeSession('agent-b', 's-gb-b', [msg('h-gb-b')], 'grok-build', 1);
    store.writeSession('agent-b', 's-cb-b', [msg('h-cb-b')], 'codebuddy', 1);

    const raw = new Database(dbPath);
    try {
      const insertLegacy = (agentId: string, ide: string, sessionId: string): void => {
        const legacyMeta = JSON.stringify(meta({
          ref: { ide: ide as never, workspaceId: 'ws', sessionId },
          title: `Legacy ${ide}`,
        }));
        raw.prepare('INSERT INTO sessions (agent_id, ide, session_id, meta_json, last_updated_at) VALUES (?,?,?,?,?)')
          .run(agentId, ide, sessionId, legacyMeta, 10);
        raw.prepare('INSERT INTO messages (agent_id, ide, session_id, message_id, flat_index, payload) VALUES (?,?,?,?,?,?)')
          .run(agentId, ide, sessionId, `m-${ide}`, 0, JSON.stringify(msg(`m-${ide}`)));
        raw.prepare('INSERT INTO session_seq (agent_id, ide, session_id, last_seq) VALUES (?,?,?,?)')
          .run(agentId, ide, sessionId, 9);
      };
      insertLegacy('agent-a', 'cursor', 's-cur-a');
      insertLegacy('agent-a', 'retired-ide', 's-ret-a');
      insertLegacy('agent-b', 'cursor', 's-cur-b');
      insertLegacy('agent-b', 'retired-ide', 's-ret-b');
    }
    finally {
      raw.close();
    }

    const prunedA = store.pruneSlotsNotIn('agent-a', new Set(['grok-build', 'codebuddy']));
    assert.deepEqual([...prunedA].sort(), ['codebuddy-insiders', 'cursor']);

    const prunedB = store.pruneSlotsNotIn('agent-b', new Set(['grok-build', 'codebuddy']));
    assert.deepEqual(prunedB, ['cursor']);

    const verify = new Database(dbPath);
    try {
      const count = (table: string, agentId: string, ide: string): number =>
        (verify.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE agent_id = ? AND ide = ?`).get(agentId, ide) as { n: number }).n;

      for (const table of ['sessions', 'messages', 'session_seq']) {
        assert.equal(count(table, 'agent-a', 'cursor'), 0, `${table} must delete cursor for agent-a`);
        assert.equal(count(table, 'agent-a', 'retired-ide'), 0, `${table} must delete retired-ide for agent-a`);
        assert.equal(count(table, 'agent-a', 'codebuddy-insiders'), 0, `${table} must delete codebuddy-insiders for agent-a`);
        assert.equal(count(table, 'agent-a', 'grok-build'), 1, `${table} must keep grok-build for agent-a`);
        assert.equal(count(table, 'agent-a', 'codebuddy'), 1, `${table} must keep codebuddy for agent-a`);
        assert.equal(count(table, 'agent-b', 'cursor'), 0, `${table} must delete cursor for agent-b`);
        assert.equal(count(table, 'agent-b', 'retired-ide'), 0, `${table} must delete retired-ide for agent-b`);
        assert.equal(count(table, 'agent-b', 'grok-build'), 1, `${table} must keep grok-build for agent-b`);
        assert.equal(count(table, 'agent-b', 'codebuddy'), 1, `${table} must keep codebuddy for agent-b`);
      }
    }
    finally {
      verify.close();
    }
  });

  it('AgentDirectory.restoreContentIdes and readSessionIndex keep cursor while ignoring retired-ide rows in SQLite', async () => {
    const { loadBetterSqlite3 } = await import('../packages/server/src/load-sqlite.js');
    const Database = loadBetterSqlite3();
    const dbPath = join(dir, 'sessions.sqlite');

    store.writeIndex('agent-mixed', [
      meta({ ref: { ide: 'codebuddy', workspaceId: 'ws', sessionId: 's-cb' }, title: 'cb' }),
    ]);

    const raw = new Database(dbPath);
    try {
      const insertLegacy = (agentId: string, ide: string, sessionId: string): void => {
        const legacyMeta = JSON.stringify(meta({
          ref: { ide: ide as never, workspaceId: 'ws', sessionId },
          title: `Legacy ${ide}`,
        }));
        raw.prepare('INSERT INTO sessions (agent_id, ide, session_id, meta_json, last_updated_at) VALUES (?,?,?,?,?)')
          .run(agentId, ide, sessionId, legacyMeta, 10);
      };
      insertLegacy('agent-mixed', 'cursor', 's-cur-mixed');
      insertLegacy('agent-mixed', 'retired-ide', 's-ret-mixed');
      insertLegacy('agent-cursor-only', 'cursor', 's-cur-only');
      insertLegacy('agent-retired-only', 'retired-ide', 's-ret-only');
    }
    finally {
      raw.close();
    }

    const identity = new IdentityStore(join(dir, 'identity.sqlite'));
    try {
      identity.upsertMachine({ agentId: 'agent-mixed', hostname: 'mixed', lastSeenAt: 1 });
      identity.upsertMachine({ agentId: 'agent-cursor-only', hostname: 'cursor-only', lastSeenAt: 1 });
      identity.upsertMachine({ agentId: 'agent-retired-only', hostname: 'retired-only', lastSeenAt: 1 });

      const directory = new AgentDirectory(identity, { persistDebounceMs: 0, sessionStore: store });
      try {
        assert.deepEqual(
          directory.readSessionIndex('agent-mixed').map(r => `${r.ref.ide}:${r.ref.sessionId}`).sort(),
          ['codebuddy:s-cb', 'cursor:s-cur-mixed'],
        );
        assert.deepEqual(
          directory.readSessionIndex('agent-cursor-only').map(r => `${r.ref.ide}:${r.ref.sessionId}`),
          ['cursor:s-cur-only'],
        );
        assert.deepEqual(directory.readSessionIndex('agent-retired-only'), []);

        const machines = directory.listMachines();
        assert.deepEqual(
          [...(machines.find(m => m.agentId === 'agent-mixed')?.contentIdes ?? [])].sort(),
          ['codebuddy', 'cursor'],
        );
        assert.deepEqual(machines.find(m => m.agentId === 'agent-cursor-only')?.contentIdes, ['cursor']);
        assert.equal(machines.find(m => m.agentId === 'agent-retired-only')?.contentIdes, undefined);
      }
      finally {
        directory.dispose();
      }
    }
    finally {
      identity.close();
    }
  });
});
