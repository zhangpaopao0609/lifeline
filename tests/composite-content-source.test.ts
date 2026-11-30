import type { ContentSource } from '../packages/agent/src/sources/content-source.js';
import type { MessageHeader, SessionMeta, SourceProbe } from '../packages/agent/src/sources/types.js';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CompositeContentSource } from '../packages/agent/src/sources/composite-content-source.js';

function meta(sessionId: string, lastUpdatedAt: number): SessionMeta {
  return {
    ref: { ide: 'codebuddy', workspaceId: 'ws', sessionId },
    title: sessionId,
    createdAt: 0,
    lastUpdatedAt,
    isArchived: false,
    isSubagent: false,
    status: 'completed',
    messageCount: 1,
  };
}

let watched: (string | null)[] = [];
let closed = 0;

function stub(opts: {
  ide?: ContentSource['ide'];
  sessions: string[];
  signal?: number;
  indexSignal?: number;
  probeOk?: boolean;
  times?: Record<string, number>;
}): ContentSource {
  return {
    ide: opts.ide ?? 'codebuddy',
    probe: (): SourceProbe => ({ ok: opts.probeOk !== false, rootPath: `/stub/${opts.ide ?? 'codebuddy'}` }),
    changeSignal: () => opts.signal ?? 0,
    indexSignal: opts.indexSignal !== undefined ? () => opts.indexSignal as number : undefined,
    listSessions: () => opts.sessions.map(id => meta(id, opts.times?.[id] ?? 100)),
    enrichMeta: m => ({ ...m, title: `${m.ref.sessionId}-enriched` }),
    readIndex: (sessionId: string): MessageHeader[] =>
      opts.sessions.includes(sessionId) ? [{ messageId: `${sessionId}-m1`, role: 'human', createdAt: 1, complete: true }] : [],
    projectSession: (sessionId: string) =>
      opts.sessions.includes(sessionId) ? [{ type: 'human', id: `${sessionId}-m1`, flatIndex: 0, text: sessionId, mentions: [] }] : [],
    hasSession: (sessionId: string) => opts.sessions.includes(sessionId),
    setWatchedSession: (sessionId) => {
      watched.push(sessionId);
    },
    close: () => {
      closed++;
    },
  };
}

describe('CompositeContentSource', () => {
  it('routes per-session ops to the child that owns the session', () => {
    const legacy = stub({ sessions: ['conv1'], ide: 'codebuddy' });
    const jsonl = stub({ sessions: ['ide-1'], ide: 'codebuddy' });
    const composite = new CompositeContentSource([legacy, jsonl]);

    assert.equal(composite.ide, 'codebuddy', '复合源的 ide = 首个 child（ledger 按 source.ide 记账）');
    assert.equal(composite.hasSession('conv1'), true);
    assert.equal(composite.hasSession('ide-1'), true);
    assert.equal(composite.hasSession('none'), false);

    assert.deepEqual(composite.projectSession('conv1').map(e => e.id), ['conv1-m1']);
    assert.deepEqual(composite.projectSession('ide-1').map(e => e.id), ['ide-1-m1']);
    assert.deepEqual(composite.projectSession('none'), [], '无主会话投影为空，不越权');
    assert.deepEqual(composite.readIndex('ide-1').map(h => h.messageId), ['ide-1-m1']);
    assert.deepEqual(composite.readableIds('ide-1', ['a']), ['a']);
    assert.deepEqual(composite.readableIds('none', ['a']), []);
  });

  it('merges the census as a union, first child wins on id collision, newest first', () => {
    const legacy = stub({ sessions: ['conv1', 'shared'], times: { conv1: 300, shared: 200 }, ide: 'codebuddy' });
    const jsonl = stub({ sessions: ['ide-1', 'shared'], times: { 'ide-1': 400, 'shared': 500 }, ide: 'codebuddy' });
    const composite = new CompositeContentSource([legacy, jsonl]);

    const heads = composite.listSessionHeads();
    assert.deepEqual(
      heads.map(h => h.ref.sessionId),
      ['ide-1', 'conv1', 'shared'],
      '按 lastUpdatedAt 降序；冲突行保留首个 child（shared 用 legacy 的 200，而不是 jsonl 的 500）',
    );
    assert.equal(heads.filter(h => h.ref.sessionId === 'shared').length, 1, 'shared 只出现一次');
    assert.equal(composite.listSessions().length, 3);
  });

  it('routes enrichMeta to the owner and folds probe/signals over the children', () => {
    const legacy = stub({ sessions: ['conv1'], probeOk: false, signal: 10, indexSignal: 1, ide: 'codebuddy' });
    const jsonl = stub({ sessions: ['ide-1'], probeOk: true, signal: 3, indexSignal: 2, ide: 'codebuddy' });
    const composite = new CompositeContentSource([legacy, jsonl]);

    assert.equal(composite.probe().ok, true, '首个 ok 的 child 供 probe');
    assert.equal(composite.changeSignal(), 10, '信号取最大');
    assert.equal(composite.indexSignal(), (0 * 31 + 1) * 31 + 2, '按序折叠 children 指纹');
    assert.equal(composite.indexSignal(), composite.indexSignal(), '同状态下指纹稳定');

    const enriched = composite.enrichMeta(meta('ide-1', 100));
    assert.equal(enriched.title, 'ide-1-enriched', 'enrich 路由到属主 child');

    watched = [];
    composite.setWatchedSession('ide-1');
    assert.deepEqual(watched, ['ide-1', 'ide-1'], 'watched 转发给全部 child');
  });

  it('falls back to changeSignal for children without indexSignal and closes them all', () => {
    const withSignal = stub({ sessions: ['a'], indexSignal: 5, ide: 'codebuddy' });
    const bare = stub({ sessions: ['b'], signal: 7, ide: 'codebuddy' });
    delete (bare as Partial<ContentSource>).indexSignal;
    const composite = new CompositeContentSource([withSignal, bare]);
    assert.equal(composite.indexSignal(), (0 * 31 + 5) * 31 + 7, '无 indexSignal 的 child 回退 changeSignal');

    closed = 0;
    composite.close();
    assert.equal(closed, 2);
  });

  it('rejects children without hasSession or with a mixed ide', () => {
    const legacy = stub({ sessions: ['a'], ide: 'codebuddy' });
    const noOwnership = stub({ sessions: ['b'], ide: 'codebuddy' });
    delete (noOwnership as Partial<ContentSource>).hasSession;
    assert.throws(() => new CompositeContentSource([legacy, noOwnership]), /hasSession/, '无属主能力的子源必须被拒绝');

    const otherIde = stub({ sessions: ['c'], ide: 'vscode' });
    assert.throws(() => new CompositeContentSource([legacy, otherIde]), /share one ide/);
  });
});
