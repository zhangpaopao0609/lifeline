import type { ChatElement, SessionBodyPayload } from '../packages/web/src/net/protocol.ts';
import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { sessionBodyKey, useSessionsStore } from '../packages/web/src/store/sessions.ts';

function a(id: string, flatIndex: number, text = id): ChatElement {
  return { type: 'assistant', id, flatIndex, text };
}

const IDE = 'codebuddy' as const;

function page(messages: ChatElement[], extra: Partial<SessionBodyPayload> = {}): SessionBodyPayload {
  return { sessionId: 's1', ide: IDE, messages, ...extra };
}

const KEY = sessionBodyKey('s1', IDE);

describe('sessions store paging', () => {
  beforeEach(() => {
    useSessionsStore.getState().clearBodies();
  });

  it('keeps the older prefix when a tail page arrives and records hasMore', () => {
    useSessionsStore.getState().applySessionFull(page([a('a1', 0), a('a2', 1)]), '');
    useSessionsStore.getState().applySessionFull(
      page([a('a2', 1, 'A2new'), a('a3', 2)], { isPage: true, hasMore: true, nextBefore: 1, seq: 3 }),
      '',
    );
    const body = useSessionsStore.getState().bodies[KEY];
    assert.deepEqual(body.map(m => m.id), ['a1', 'a2', 'a3']);
    assert.equal((body[1] as { text: string }).text, 'A2new');
    assert.deepEqual(useSessionsStore.getState().pageMeta[KEY], {
      hasMore: true,
      nextBefore: 1,
      loadingAt: 0,
    });
    assert.equal(useSessionsStore.getState().bodySeq[KEY], 3);
  });

  it('prepends an earlier page and counts what was added', () => {
    useSessionsStore.getState().applySessionFull(
      page([a('a3', 2), a('a4', 3)], { isPage: true, hasMore: true, nextBefore: 2 }),
      '',
    );
    useSessionsStore.getState().applySessionFull(
      page([a('a1', 0), a('a2', 1), a('a3', 2)], { isPage: true, hasMore: false, before: 2 }),
      '',
    );
    assert.deepEqual(useSessionsStore.getState().bodies[KEY].map(m => m.id), ['a1', 'a2', 'a3', 'a4']);
    assert.equal(useSessionsStore.getState().prependedItems[KEY], 2);
    assert.equal(useSessionsStore.getState().pageMeta[KEY].hasMore, false);
  });

  it('drops an earlier page that does not touch the local body', () => {
    useSessionsStore.getState().applySessionFull(
      page([a('a5', 4)], { isPage: true, hasMore: true, nextBefore: 4 }),
      '',
    );
    useSessionsStore.getState().applySessionFull(
      page([a('a1', 0), a('a2', 1)], { isPage: true, hasMore: true, before: 4, nextBefore: 0 }),
      '',
    );
    assert.deepEqual(useSessionsStore.getState().bodies[KEY].map(m => m.id), ['a5']);
    assert.equal(useSessionsStore.getState().prependedItems[KEY], undefined, '没插进去就不动窗口');
    assert.equal(useSessionsStore.getState().pageMeta[KEY].nextBefore, 4, '游标不拨走，下次还用 4');
  });

  it('an authoritative full still replaces and clears hasMore', () => {
    useSessionsStore.getState().applySessionFull(
      page([a('a1', 0), a('a2', 1)], { isPage: true, hasMore: true, nextBefore: 1 }),
      '',
    );
    useSessionsStore.getState().applySessionFull(page([a('a9', 8)]), '');
    assert.deepEqual(useSessionsStore.getState().bodies[KEY].map(m => m.id), ['a9']);
    assert.equal(useSessionsStore.getState().pageMeta[KEY], undefined);
    assert.equal(useSessionsStore.getState().prependedItems[KEY], undefined);
  });

  it('merges a patch by id and jumps the checkpoint', () => {
    useSessionsStore.getState().applySessionFull(page([a('a1', 0)], { seq: 0 }), '');
    useSessionsStore.getState().applySessionPatch(
      { sessionId: 's1', ide: IDE, seq: 5, messages: [a('a2', 1), a('a1', 0, 'A1new')] },
    );
    const body = useSessionsStore.getState().bodies[KEY];
    assert.deepEqual(body.map(m => m.id), ['a1', 'a2']);
    assert.equal((body[0] as { text: string }).text, 'A1new');
    assert.equal(useSessionsStore.getState().bodySeq[KEY], 5);
  });

  it('beginEarlier hands out nextBefore once and blocks repeats', () => {
    useSessionsStore.getState().applySessionFull(
      page([a('a2', 1)], { isPage: true, hasMore: true, nextBefore: 1 }),
      '',
    );
    assert.deepEqual(useSessionsStore.getState().beginEarlier(KEY), { before: 1 });
    assert.equal(useSessionsStore.getState().beginEarlier(KEY), null, '在飞时不重复要');
    useSessionsStore.getState().applySessionFull(
      page([a('a1', 0), a('a2', 1)], { isPage: true, hasMore: true, before: 1, nextBefore: 0 }),
      '',
    );
    assert.deepEqual(useSessionsStore.getState().beginEarlier(KEY), { before: 0 }, '页到了就放行下一次');
  });

  it('beginEarlier stays quiet when there is nothing earlier', () => {
    useSessionsStore.getState().applySessionFull(page([a('a1', 0)], { isPage: true, hasMore: false }), '');
    assert.equal(useSessionsStore.getState().beginEarlier(KEY), null);
    assert.equal(useSessionsStore.getState().beginEarlier(`${IDE}:nope`), null);
  });

  it('preserves existing pageMeta cursor when a tail refresh keeps the earlier prefix', () => {
    // Initial tail page [a200, a201] with nextBefore=200, then user loads earlier page [a100..a200] with nextBefore=100.
    useSessionsStore.getState().applySessionFull(
      page([a('a200', 200), a('a201', 201)], { isPage: true, hasMore: true, nextBefore: 200 }),
      '',
    );
    useSessionsStore.getState().applySessionFull(
      page([a('a100', 100), a('a199', 199), a('a200', 200)], { isPage: true, hasMore: true, before: 200, nextBefore: 100 }),
      '',
    );
    assert.equal(useSessionsStore.getState().pageMeta[KEY]?.nextBefore, 100);

    // Later tail refresh arrives [a200, a201, a202] with nextBefore=240: prefix [a100, a199] is kept so cursor must stay 100.
    useSessionsStore.getState().applySessionFull(
      page([a('a200', 240), a('a201', 241), a('a202', 242)], { isPage: true, hasMore: true, nextBefore: 240, seq: 5 }),
      '',
    );
    assert.deepEqual(useSessionsStore.getState().bodies[KEY].map(m => m.id), ['a100', 'a199', 'a200', 'a201', 'a202']);
    assert.deepEqual(useSessionsStore.getState().pageMeta[KEY], {
      hasMore: true,
      nextBefore: 100,
      loadingAt: 0,
    });
  });

  it('records earlierUnavailable=too_large on an anchored earlier-page cap response without losing body', () => {
    useSessionsStore.getState().applySessionFull(
      page([a('a400', 0), a('a401', 1)], { isPage: true, hasMore: true, nextBefore: 0 }),
      '',
    );
    assert.deepEqual(useSessionsStore.getState().beginEarlier(KEY), { before: 0 });

    useSessionsStore.getState().applySessionFull(
      page([a('a400', 0)], { isPage: true, before: 0, hasMore: false, earlierUnavailable: 'too_large' }),
      '',
    );
    assert.deepEqual(useSessionsStore.getState().bodies[KEY].map(m => m.id), ['a400', 'a401']);
    assert.deepEqual(useSessionsStore.getState().pageMeta[KEY], {
      hasMore: false,
      loadingAt: 0,
      earlierUnavailable: 'too_large',
    });
    assert.equal(useSessionsStore.getState().beginEarlier(KEY), null);
  });

  it('retains earlierUnavailable=too_large in pageMeta on non-page reload/second-device full body', () => {
    useSessionsStore.getState().applySessionFull(
      page([a('a400', 0), a('a401', 1)], { earlierUnavailable: 'too_large' }),
      '',
    );
    assert.deepEqual(useSessionsStore.getState().bodies[KEY].map(m => m.id), ['a400', 'a401']);
    assert.deepEqual(useSessionsStore.getState().pageMeta[KEY], {
      hasMore: false,
      loadingAt: 0,
      earlierUnavailable: 'too_large',
    });
    assert.equal(useSessionsStore.getState().beginEarlier(KEY), null);
  });
});

function h(id: string, flatIndex: number, text = id): ChatElement {
  return { type: 'human', id, flatIndex, text, mentions: [] };
}

describe('sessions store pending send reconcile', () => {
  beforeEach(() => {
    useSessionsStore.getState().clearBodies();
  });

  it('pops the optimistic bubble even when the twin lands before this session is live', () => {
    // The reported ghost (2026-10-31): first message of a new session. The disk twin lands while the IDE state
    // still reports a draft, i.e. liveKey is still '' — the pop used to be gated on `key === liveKey` and was
    // never retried, leaving a second ✓-less copy of the sent text underneath the optimistic one.
    const s = useSessionsStore.getState();
    s.echoPendingSend('我是跑跑', 'c1', KEY);
    useSessionsStore.getState().applySessionAppend(page([h('h1', 0, '我是跑跑')], { seq: 1 }));
    assert.deepEqual(useSessionsStore.getState().bodies[KEY].map(m => m.id), ['h1']);
    assert.deepEqual(Object.keys(useSessionsStore.getState().pendingSends), [], 'meta 一起回收');
  });

  it('pops on a patch as well', () => {
    const s = useSessionsStore.getState();
    s.applySessionFull(page([a('a1', 0)], { seq: 0 }), '');
    s.echoPendingSend('继续', 'c2', KEY);
    useSessionsStore.getState().applySessionPatch({ sessionId: 's1', ide: IDE, seq: 1, messages: [h('h1', 1, '继续')] });
    assert.deepEqual(useSessionsStore.getState().bodies[KEY].map(m => m.id), ['a1', 'h1']);
  });

  it('an older identical message does not pop a fresh bubble', () => {
    const s = useSessionsStore.getState();
    s.applySessionFull(page([h('h0', 0, '好')], { seq: 0 }), '');
    s.echoPendingSend('好', 'c3', KEY);
    useSessionsStore.getState().applySessionAppend(page([a('a1', 1)], { seq: 1 }));
    assert.deepEqual(
      useSessionsStore.getState().bodies[KEY].map(m => m.id),
      ['h0', 'pending-send:c3', 'a1'],
      '历史里的“好”在气泡之前，不算这条的落盘',
    );
  });

  it('the same text sent twice pops one bubble per landed message', () => {
    const s = useSessionsStore.getState();
    s.echoPendingSend('好', 'c4', KEY);
    s.echoPendingSend('好', 'c5', KEY);
    useSessionsStore.getState().applySessionAppend(page([h('h1', 0, '好')], { seq: 1 }));
    const pendingIds = (): string[] => {
      const ids = useSessionsStore.getState().bodies[KEY].map(m => m.id);
      return ids.filter(id => id.startsWith('pending-send:'));
    };
    assert.equal(pendingIds().length, 1, '只落一条，就只弹一个（另一个别闪没）');
    useSessionsStore.getState().applySessionAppend(page([h('h2', 1, '好')], { seq: 2 }));
    assert.deepEqual(pendingIds(), []);
    assert.deepEqual(useSessionsStore.getState().bodies[KEY].map(m => m.id), ['h1', 'h2']);
  });

  it('reconcileQueuedPending pops matching delivered pending sends one-to-one without touching sending or failed', () => {
    const s = useSessionsStore.getState();
    s.echoPendingSend('queued msg', 'q1', KEY);
    s.resolveCommandResult({ commandId: 'q1', ok: true });
    s.echoPendingSend('queued msg', 'q2', KEY);
    s.resolveCommandResult({ commandId: 'q2', ok: true });
    s.echoPendingSend('still sending', 'q3', KEY);
    s.echoPendingSend('failed msg', 'q4', KEY);
    s.resolveCommandResult({ commandId: 'q4', ok: false, error: 'boom' });

    useSessionsStore.getState().reconcileQueuedPending(KEY, ['queued msg', 'still sending', 'failed msg']);

    assert.deepEqual(
      useSessionsStore.getState().bodies[KEY].map(m => m.id),
      ['pending-send:q2', 'pending-send:q3', 'pending-send:q4'],
    );
    assert.equal(useSessionsStore.getState().pendingSends.q1, undefined);
    assert.ok(useSessionsStore.getState().pendingSends.q2);
    assert.ok(useSessionsStore.getState().pendingSends.q3);
    assert.ok(useSessionsStore.getState().pendingSends.q4);
  });
});

describe('sessions store strict inbound IDE guards', () => {
  beforeEach(() => {
    useSessionsStore.getState().clearBodies();
  });

  it('ignores applySessionFull, applySessionAppend, applySessionPatch, applySessionSync, and applySessionUnavailable when ide is absent, cursor, or unrecognized', () => {
    const store = useSessionsStore.getState();
    const grokKey = sessionBodyKey('s1', 'grok-build');
    // Seed both grok-build and codebuddy slots to verify invalid payloads never mutate either or create folded keys.
    store.applySessionFull({ sessionId: 's1', ide: 'grok-build', messages: [a('g1', 0)], seq: 2 }, '');
    store.applySessionFull(page([a('a1', 0)], { seq: 1 }), '');

    for (const badIde of [undefined, 'cursor' as never, 'retired-ide' as never]) {
      // Test append FIRST on an unseen sessionId so `'stale'` comes from the IDE guard, not a prior seq.
      assert.equal(
        store.applySessionAppend({ sessionId: 's-unseen', ide: badIde, messages: [a('bad-append', 0)], seq: 1 }),
        'stale',
      );
      store.applySessionFull({ sessionId: 's1', ide: badIde, messages: [a('bad-full', 0)], seq: 9 }, '');
      store.applySessionPatch({ sessionId: 's1', ide: badIde, messages: [a('bad-patch', 1)], seq: 10 });
      store.applySessionSync({ sessionId: 's1', ide: badIde, seq: 11 });
      store.applySessionUnavailable({ sessionId: 's1', ide: badIde, reason: 'missing' });
    }

    const after = useSessionsStore.getState();
    assert.deepEqual(Object.keys(after.bodies).sort(), [KEY, grokKey].sort());
    assert.deepEqual(after.bodies[grokKey].map(m => m.id), ['g1']);
    assert.deepEqual(after.bodies[KEY].map(m => m.id), ['a1']);
    assert.deepEqual(after.bodySeq, { [grokKey]: 2, [KEY]: 1 });
    assert.deepEqual(after.unavailable, {});
    assert.deepEqual(after.unavailableReason, {});
  });
});
