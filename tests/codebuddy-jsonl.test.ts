import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  CODEBUDDY_JSONL_ROOT_DEFAULT,
  CodeBuddyJsonlAdapter,
  resolveConversationProviders,
} from '../packages/agent/src/sources/codebuddy-jsonl-adapter.js';

const SLUG = 'Users-me-proj';

function line(o: Record<string, unknown>): string {
  return `${JSON.stringify(o)}\n`;
}

function makeRoot(): string {
  return mkdtempSync(join(tmpdir(), 'cb-jsonl-'));
}

function writeSession(root: string, id: string, extra: string[] = []): void {
  const dir = join(root, SLUG);
  mkdirSync(dir, { recursive: true });
  const lines = [
    line({
      id: 'm1',
      type: 'message',
      role: 'user',
      timestamp: 1000,
      content: [{ type: 'input_text', text: '<system-reminder data-role="user-context">rules</system-reminder>hello there' }],
    }),
    line({ id: 't1', type: 'ai-title', aiTitle: 'My session', sessionId: id }),
    line({
      id: 'm2',
      type: 'message',
      role: 'assistant',
      timestamp: 2000,
      content: [{ type: 'output_text', text: 'hi back' }],
    }),
    ...extra,
  ];
  writeFileSync(join(dir, `${id}.jsonl`), lines.join(''));
}

describe('CodeBuddyJsonlAdapter', () => {
  it('probes the runtime projects root by default', () => {
    assert.equal(CODEBUDDY_JSONL_ROOT_DEFAULT, join(process.env.HOME ?? '', '.codebuddy', 'projects'));
  });

  it('lists a session with its ai-title and timestamps', () => {
    const root = makeRoot();
    try {
      writeSession(root, 'sess-1');
      const a = new CodeBuddyJsonlAdapter(root);
      assert.equal(a.probe().ok, true);
      const heads = a.listSessionHeads();
      assert.equal(heads.length, 1);
      assert.equal(heads[0]!.title, 'My session');
      assert.equal(heads[0]!.ref.sessionId, 'sess-1');
      assert.equal(heads[0]!.ref.workspaceId, SLUG);
      assert.equal(heads[0]!.createdAt, 1000);
      assert.equal(heads[0]!.lastUpdatedAt, 2000);
    }
    finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('projects the turns and strips the system-reminder preamble', () => {
    const root = makeRoot();
    try {
      writeSession(root, 'sess-1');
      const a = new CodeBuddyJsonlAdapter(root);
      const els = a.projectSession('sess-1');
      assert.equal(els.length, 2);
      const [human, assistant] = els as any[];
      assert.equal(human.type, 'human');
      assert.equal(human.text, 'hello there');
      assert.equal(assistant.type, 'assistant');
      assert.equal(assistant.text, 'hi back');
      assert.deepEqual(els.map(e => e.flatIndex), [0, 1]);
    }
    finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('reads index headers with roles and previews', () => {
    const root = makeRoot();
    try {
      writeSession(root, 'sess-1');
      const headers = new CodeBuddyJsonlAdapter(root).readIndex('sess-1');
      assert.deepEqual(headers.map(h => h.role), ['human', 'assistant']);
      assert.equal(headers[1]!.preview, 'hi back');
    }
    finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('survives a half-written trailing line (the IDE appends live)', () => {
    const root = makeRoot();
    try {
      const dir = join(root, SLUG);
      mkdirSync(dir, { recursive: true });
      const good = line({ id: 'm1', type: 'message', role: 'user', timestamp: 1, content: [{ type: 'input_text', text: 'ok' }] });
      writeFileSync(join(dir, 'sess-1.jsonl'), `${good}{"id":"m2","type":"mess`);
      const a = new CodeBuddyJsonlAdapter(root);
      assert.equal(a.listSessionHeads().length, 1);
      assert.equal(a.projectSession('sess-1').length, 1);
    }
    finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('reports no session for an unknown id', () => {
    const root = makeRoot();
    try {
      writeSession(root, 'sess-1');
      const a = new CodeBuddyJsonlAdapter(root);
      assert.equal(a.hasSession('nope'), false);
      assert.deepEqual(a.projectSession('nope'), []);
      assert.deepEqual(a.readIndex('nope'), []);
    }
    finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('finds sessions created after the adapter was constructed', () => {
    const root = makeRoot();
    try {
      writeSession(root, 'sess-1');
      const a = new CodeBuddyJsonlAdapter(root);
      assert.equal(a.listSessionHeads().length, 1);
      writeSession(root, 'sess-2');
      const heads = a.listSessionHeads();
      assert.equal(heads.length, 2);
      assert.equal(heads.some(h => h.ref.sessionId === 'sess-2'), true);
    }
    finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe('CodeBuddyJsonlAdapter — status', () => {
  function session(status: string | undefined, extra: string[] = []): string {
    const root = mkdtempSync(join(tmpdir(), 'cb-status-'));
    const dir = join(root, SLUG);
    mkdirSync(dir, { recursive: true });
    const lines = [
      JSON.stringify({ id: 'u1', type: 'message', role: 'user', timestamp: 1, content: [{ type: 'input_text', text: 'q' }] }),
      JSON.stringify({ id: 'a1', type: 'message', role: 'assistant', timestamp: 2, status, content: [{ type: 'output_text', text: 'a' }] }),
      ...extra,
    ];
    writeFileSync(join(dir, 's1.jsonl'), `${lines.join('\n')}\n`);
    return root;
  }

  // The JSONL assistant line carries `status` (measured: "completed" once the turn
  // ends). Hard-coding 'idle' pins the console to 空闲 mid-generation.
  it('reports generating while the turn is in flight', () => {
    const root = session('generating');
    try {
      const a = new CodeBuddyJsonlAdapter(root);
      assert.equal(a.listSessions()[0]!.status, 'generating');
      assert.equal(a.readIndex('s1')[1]!.complete, false);
    }
    finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('reports completed once the turn ends', () => {
    const root = session('completed');
    try {
      const a = new CodeBuddyJsonlAdapter(root);
      assert.equal(a.listSessions()[0]!.status, 'completed');
      assert.equal(a.readIndex('s1')[1]!.complete, true);
    }
    finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('treats a missing status on a finished turn as completed', () => {
    const root = session(undefined);
    try {
      assert.equal(new CodeBuddyJsonlAdapter(root).listSessions()[0]!.status, 'completed');
    }
    finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('reports aborted for a cancelled turn', () => {
    const root = session('aborted');
    try {
      assert.equal(new CodeBuddyJsonlAdapter(root).listSessions()[0]!.status, 'aborted');
    }
    finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe('CodeBuddyJsonlAdapter — poll-loop cost', () => {
  // `changeSignal` runs every poll interval (300 ms). It must be stat-only: an
  // earlier version parsed every JSONL here (5.7 ms/call on 32 files / 23 MB).
  it('stays cheap on a large history', () => {
    const root = mkdtempSync(join(tmpdir(), 'cb-perf-'));
    try {
      const big = 'x'.repeat(4000);
      for (let s = 0; s < 20; s++) {
        const dir = join(root, `slug-${s}`);
        mkdirSync(dir, { recursive: true });
        const lines: string[] = [];
        for (let i = 0; i < 50; i++) {
          lines.push(JSON.stringify({
            id: `m${i}`,
            type: 'message',
            role: i % 2 ? 'assistant' : 'user',
            timestamp: i,
            content: [{ type: i % 2 ? 'output_text' : 'input_text', text: big }],
          }));
        }
        writeFileSync(join(dir, `s${s}.jsonl`), `${lines.join('\n')}\n`);
      }
      const a = new CodeBuddyJsonlAdapter(root);
      a.listSessionHeads(); // warm the index
      const t0 = performance.now();
      const N = 100;
      for (let i = 0; i < N; i++) a.changeSignal();
      const perCall = (performance.now() - t0) / N;
      assert.ok(perCall < 5, `changeSignal took ${perCall.toFixed(2)}ms/call — must be stat-only`);
    }
    finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe('CodeBuddyJsonlAdapter — 提供者归因缓存', () => {
  /**
   * Measured 2026-11-17: a conversation created in the Insiders UI was invisible
   * in the session list while its body streamed normally.
   *
   * Cause: attribution is `conversations.runtime_provider`, and the runtime
   * inserts that row **after** the JSONL file appears. The adapter scanned in
   * between, filed the session under "no row = not ours", and never re-read the
   * DB because only the projects-tree mtime was part of its cache key. The DB's
   * own change (and, in WAL mode, `-wal`'s) never invalidated the cache.
   */
  it('re-reads the index when the DB changes, without a projects-tree change', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const root = mkdtempSync(join(tmpdir(), 'cb-prov-'));
    const dbPath = join(root, 'codebuddy.db');
    try {
      const dir = join(root, SLUG);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 's1.jsonl'), line({
        id: 'm1',
        type: 'message',
        role: 'user',
        timestamp: 1,
        content: [{ type: 'input_text', text: 'hi' }],
      }));

      const db = new DatabaseSync(dbPath);
      db.exec('CREATE TABLE IF NOT EXISTS conversations (id TEXT, runtime_provider TEXT)');
      db.close();

      const a = new CodeBuddyJsonlAdapter(root, { providers: ['cbc'], dbPath });
      assert.equal(a.listSessionHeads().length, 0, '无归因行时应过滤');

      // 运行时随后写入归因行（这正是「新建对话」的真实时序）
      const db2 = new DatabaseSync(dbPath);
      db2.prepare('INSERT INTO conversations (id, runtime_provider) VALUES (?, ?)').run('s1', 'cbc');
      db2.close();

      assert.equal(a.listSessionHeads().length, 1, 'DB 变化后必须重新归因');
    }
    finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('treats the WAL file as part of the DB fingerprint', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const root = mkdtempSync(join(tmpdir(), 'cb-wal-'));
    try {
      const dbPath = join(root, 'codebuddy.db');
      const dir = join(root, SLUG);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 's1.jsonl'), line({
        id: 'm1',
        type: 'message',
        role: 'user',
        timestamp: 1,
        content: [{ type: 'input_text', text: 'hi' }],
      }));

      // WAL 模式：真实 CodeBuddy 仓库就是这个模式，写入只进 -wal
      const db = new DatabaseSync(dbPath);
      db.exec('PRAGMA journal_mode = WAL');
      db.exec('CREATE TABLE conversations (id TEXT, runtime_provider TEXT)');
      const a = new CodeBuddyJsonlAdapter(root, { providers: ['cbc'], dbPath });
      assert.equal(a.listSessionHeads().length, 0);

      db.prepare('INSERT INTO conversations (id, runtime_provider) VALUES (?, ?)').run('s1', 'cbc');
      assert.equal(a.listSessionHeads().length, 1, 'WAL 写入也必须让缓存失效');
      db.close();
    }
    finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe('CodeBuddyJsonlAdapter — 会话所有权门槛 (hasOwnedSessions)', () => {
  // `openCodeBuddySource` 只在该判据为真时才让 JSONL 侧认领槽位：一个只有 CLI
  // 转录的 projects 目录绝不能遮蔽 legacy 树（2026-11-19 事故）。
  it('is false without a readable attribution db, and lists nothing', () => {
    const root = mkdtempSync(join(tmpdir(), 'cb-own-'));
    try {
      writeSession(root, 's1');
      const a = new CodeBuddyJsonlAdapter(root, { providers: ['codebuddy-ide-4'], dbPath: join(root, 'missing.db') });
      assert.equal(a.listSessionHeads().length, 0, '无 db = 没有任何会话可证明属于本槽');
      assert.equal(a.hasSession('s1'), false, '无 db 时不得认领转录');
      assert.equal(a.hasOwnedSessions(), false, '无 db = 无法证明所有权');
    }
    finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('is false when the db is readable but attributes nothing to this slot', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cb-own-'));
    try {
      writeSession(root, 's1');
      const dbPath = join(root, 'codebuddy.db');
      const { DatabaseSync } = await import('node:sqlite');
      const db = new DatabaseSync(dbPath);
      db.exec('CREATE TABLE conversations (id TEXT, runtime_provider TEXT)');
      db.prepare('INSERT INTO conversations (id, runtime_provider) VALUES (?, ?)').run('s1', 'cli');
      db.close();
      const a = new CodeBuddyJsonlAdapter(root, { providers: ['codebuddy-ide-4'], dbPath });
      assert.equal(a.listSessionHeads().length, 0, 'db 可读但无本槽归因 = 全部过滤');
      assert.equal(a.hasOwnedSessions(), false);
    }
    finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('is true once the db attributes a transcript to this slot', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cb-own-'));
    try {
      writeSession(root, 's1');
      const dbPath = join(root, 'codebuddy.db');
      const { DatabaseSync } = await import('node:sqlite');
      const db = new DatabaseSync(dbPath);
      db.exec('CREATE TABLE conversations (id TEXT, runtime_provider TEXT)');
      db.prepare('INSERT INTO conversations (id, runtime_provider) VALUES (?, ?)').run('s1', 'codebuddy-ide-4');
      db.close();
      const a = new CodeBuddyJsonlAdapter(root, { providers: ['codebuddy-ide-4'], dbPath });
      assert.equal(a.listSessionHeads().length, 1);
      assert.equal(a.hasOwnedSessions(), true, '有本槽归因行 = 证明所有权');
    }
    finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('picks up ownership once the db file appears after construction', async () => {
    // 新装 1.122 机器的真实时序：转录先落盘，runtime 随后才创建 codebuddy.db。
    // 首读失败允许 null（保守拒绝），db 文件出现（dbSignal 0→非0）必须触发重新归因。
    const root = mkdtempSync(join(tmpdir(), 'cb-own-'));
    try {
      writeSession(root, 's1');
      const dbPath = join(root, 'codebuddy.db');
      const a = new CodeBuddyJsonlAdapter(root, { providers: ['codebuddy-ide-4'], dbPath });
      assert.equal(a.hasOwnedSessions(), false, 'db 尚未出现 = 无法证明所有权');

      const { DatabaseSync } = await import('node:sqlite');
      const db = new DatabaseSync(dbPath);
      db.exec('CREATE TABLE conversations (id TEXT, runtime_provider TEXT)');
      db.prepare('INSERT INTO conversations (id, runtime_provider) VALUES (?, ?)').run('s1', 'codebuddy-ide-4');
      db.close();

      assert.equal(a.listSessionHeads().length, 1, 'db 文件出现后必须重新归因');
      assert.equal(a.hasOwnedSessions(), true);
    }
    finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('keeps the last readable attribution when the db becomes unreadable (fail-stale)', async () => {
    // db 运行中消失/被锁：过滤不能退化成「全部转录都是我的」，否则 CLI 转录
    // 会重新灌入 census —— 这正是所有权门槛要消灭的症状。
    const root = mkdtempSync(join(tmpdir(), 'cb-own-'));
    try {
      writeSession(root, 's1');
      const dbPath = join(root, 'codebuddy.db');
      const { DatabaseSync } = await import('node:sqlite');
      const db = new DatabaseSync(dbPath);
      db.exec('CREATE TABLE conversations (id TEXT, runtime_provider TEXT)');
      db.prepare('INSERT INTO conversations (id, runtime_provider) VALUES (?, ?)').run('s1', 'codebuddy-ide-4');
      db.close();

      const a = new CodeBuddyJsonlAdapter(root, { providers: ['codebuddy-ide-4'], dbPath });
      assert.equal(a.listSessionHeads().length, 1);
      assert.equal(a.hasOwnedSessions(), true);

      rmSync(dbPath);
      assert.equal(a.listSessionHeads().length, 1, 'db 消失后沿用上次的归因表，而不是放行全部转录');
      assert.equal(a.hasOwnedSessions(), true);
    }
    finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe('CodeBuddyJsonlAdapter — fork 会话与空 runtime_provider 归因', () => {
  it('inherits runtime_provider across single-hop, multi-hop, and soft-deleted ancestor fork chains', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const root = makeRoot();
    try {
      for (const id of ['root-live', 'fork-1', 'fork-2', 'root-deleted', 'fork-of-deleted', 'fork-deleted'])
        writeSession(root, id);

      const dbPath = join(root, 'codebuddy.db');
      const db = new DatabaseSync(dbPath);
      db.exec(`
        CREATE TABLE conversations (
          id TEXT PRIMARY KEY,
          runtime_provider TEXT,
          fork_source_id TEXT,
          deleted_at INTEGER,
          updated_by TEXT
        )
      `);
      const insert = db.prepare(
        'INSERT INTO conversations (id, runtime_provider, fork_source_id, deleted_at, updated_by) VALUES (?, ?, ?, ?, ?)',
      );
      insert.run('root-live', 'cbc', null, null, 'ide-runtime');
      insert.run('fork-1', null, 'root-live', null, 'ide-runtime');
      insert.run('fork-2', null, 'fork-1', null, 'ide');
      insert.run('root-deleted', 'cbc', null, 1700000000, 'ide-runtime');
      insert.run('fork-of-deleted', null, 'root-deleted', null, 'ide-runtime');
      insert.run('fork-deleted', null, 'root-live', 1700000100, 'ide-runtime');
      db.close();

      const a = new CodeBuddyJsonlAdapter(root, { providers: ['codebuddy-ide-4', 'cbc'], dbPath });
      assert.equal(a.hasSession('root-live'), true);
      assert.equal(a.hasSession('fork-1'), true, '单层 fork 必须继承父会话 runtime_provider');
      assert.equal(a.hasSession('fork-2'), true, '多层嵌套 fork 必须递归继承根祖先 runtime_provider');
      assert.equal(a.hasSession('fork-of-deleted'), true, '父会话被软删除时存活的 fork 仍应继承其 provider');
      assert.equal(a.hasSession('root-deleted'), false, '软删除的祖先自身不得暴露');
      assert.equal(a.hasSession('fork-deleted'), false, '软删除的 fork 自身不得暴露');
      assert.deepEqual(
        a.listSessionHeads().map(h => h.ref.sessionId).sort(),
        ['fork-1', 'fork-2', 'fork-of-deleted', 'root-live'],
      );
      assert.equal(a.projectSession('fork-2').length, 2, 'fork 会话正文应正常投影');
    }
    finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('falls back to cbc for orphan forks and null-provider IDE rows without admitting cli or unattributed rows', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const root = makeRoot();
    try {
      for (const id of ['orphan-fork', 'ide-null', 'cli-root', 'fork-of-cli', 'import-null', 'no-db-cli'])
        writeSession(root, id);

      const dbPath = join(root, 'codebuddy.db');
      const db = new DatabaseSync(dbPath);
      db.exec(`
        CREATE TABLE conversations (
          id TEXT PRIMARY KEY,
          runtime_provider TEXT,
          fork_source_id TEXT,
          deleted_at INTEGER,
          updated_by TEXT
        )
      `);
      const insert = db.prepare(
        'INSERT INTO conversations (id, runtime_provider, fork_source_id, deleted_at, updated_by) VALUES (?, ?, ?, ?, ?)',
      );
      insert.run('orphan-fork', null, 'physically-removed-parent', null, 'ide-runtime');
      insert.run('ide-null', null, null, null, 'ide');
      insert.run('cli-root', 'cli', null, null, 'ide-runtime');
      insert.run('fork-of-cli', null, 'cli-root', null, 'ide-runtime');
      insert.run('import-null', null, null, null, 'ide-main-history-import');
      db.close();

      const a = new CodeBuddyJsonlAdapter(root, { providers: ['cbc'], dbPath });
      assert.equal(a.hasSession('orphan-fork'), true, '祖先缺失的 IDE fork 应通过 updated_by 回退为 cbc');
      assert.equal(a.hasSession('ide-null'), true, 'updated_by=ide 的空 provider 会话应回退为 cbc');
      assert.equal(a.hasSession('cli-root'), false, '显式 cli provider 不得进入 IDE 槽');
      assert.equal(a.hasSession('fork-of-cli'), false, 'cli 祖先的 fork 必须如实继承 cli 而非回退为 cbc');
      assert.equal(a.hasSession('import-null'), false, '非 ide/ide-runtime 的空 provider 不得盲目回退');
      assert.equal(a.hasSession('no-db-cli'), false, '无 DB 行的 CLI 转录仍须被过滤');
    }
    finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('handles fork cycles, blank providers, and minimal schemas safely', async () => {
    const resolved = resolveConversationProviders([
      { id: 'self-loop', runtime_provider: '   ', fork_source_id: 'self-loop', updated_by: null },
      { id: 'cycle-a', runtime_provider: null, fork_source_id: 'cycle-b', updated_by: null },
      { id: 'cycle-b', runtime_provider: null, fork_source_id: 'cycle-a', updated_by: null },
      { id: 'cycle-ide-a', runtime_provider: null, fork_source_id: 'cycle-ide-b', updated_by: 'ide-runtime' },
      { id: 'cycle-ide-b', runtime_provider: null, fork_source_id: 'cycle-ide-a', updated_by: null },
      { id: 'minimal-null', runtime_provider: null },
      { id: 'minimal-ok', runtime_provider: 'cbc' },
    ]);

    assert.equal(resolved.has('self-loop'), false);
    assert.equal(resolved.has('cycle-a'), false);
    assert.equal(resolved.has('cycle-b'), false);
    assert.equal(resolved.get('cycle-ide-a'), 'cbc');
    assert.equal(resolved.get('cycle-ide-b'), 'cbc');
    assert.equal(resolved.has('minimal-null'), false);
    assert.equal(resolved.get('minimal-ok'), 'cbc');

    const { DatabaseSync } = await import('node:sqlite');
    const root = makeRoot();
    try {
      writeSession(root, 'minimal-null');
      writeSession(root, 'minimal-ok');
      const dbPath = join(root, 'codebuddy.db');
      const db = new DatabaseSync(dbPath);
      db.exec('CREATE TABLE conversations (id TEXT, runtime_provider TEXT)');
      db.prepare('INSERT INTO conversations (id, runtime_provider) VALUES (?, ?)').run('minimal-null', null);
      db.prepare('INSERT INTO conversations (id, runtime_provider) VALUES (?, ?)').run('minimal-ok', 'cbc');
      db.close();

      const a = new CodeBuddyJsonlAdapter(root, { providers: ['cbc'], dbPath });
      assert.equal(a.hasSession('minimal-null'), false, '最小 schema 中无依据的 NULL provider 保持过滤');
      assert.equal(a.hasSession('minimal-ok'), true);
    }
    finally { rmSync(root, { recursive: true, force: true }); }
  });
});
