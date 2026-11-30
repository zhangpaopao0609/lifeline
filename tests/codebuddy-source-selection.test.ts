import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { openCodeBuddySource } from '../packages/agent/src/content-runtime.js';
import { CodeBuddyJsonlAdapter } from '../packages/agent/src/sources/codebuddy-jsonl-adapter.js';
import { CompositeContentSource } from '../packages/agent/src/sources/composite-content-source.js';

const LEGACY_FIXTURE = join(dirname(fileURLToPath(import.meta.url)), 'fixtures/codebuddy-history');
const OWNED = 'codebuddy-ide-4';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'lifeline-source-sel-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function writeTranscript(sessionId: string, text: string): void {
  const dir = join(root, 'projects', 'ws');
  mkdirSync(dir, { recursive: true });
  const lines = [
    JSON.stringify({ type: 'ai-title', aiTitle: text }),
    JSON.stringify({ type: 'message', role: 'user', id: `${sessionId}-u`, timestamp: 1000, content: text }),
  ];
  writeFileSync(join(dir, `${sessionId}.jsonl`), `${lines.join('\n')}\n`);
}

async function writeAttributionDb(rows: Array<[string, string]>): Promise<string> {
  const { DatabaseSync } = await import('node:sqlite');
  const dbPath = join(root, 'codebuddy.db');
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE conversations (id TEXT, runtime_provider TEXT)');
  const insert = db.prepare('INSERT INTO conversations (id, runtime_provider) VALUES (?, ?)');
  for (const [id, provider] of rows)
    insert.run(id, provider);
  db.close();
  return dbPath;
}

describe('openCodeBuddySource: two history generations, ownership-gated', () => {
  it('keeps the legacy tree when the projects folder has only unattributed transcripts (2026-11-19 incident)', () => {
    // The incident machine: pre-1.122 IDE writing the legacy tree + codebuddy CLI
    // transcripts filling ~/.codebuddy/projects + NO attribution db. The JSONL
    // adapter claimed the slot and every IDE session answered session:missing —
    // the web showed the ledger rows while every open landed on "本机没有该会话".
    writeTranscript('cli-1', 'CLI 会话一');
    writeTranscript('cli-2', 'CLI 会话二');

    const source = openCodeBuddySource({
      jsonRoot: LEGACY_FIXTURE,
      jsonlRoot: join(root, 'projects'),
      dbPath: join(root, 'codebuddy.db'),
    });
    assert.ok(source, 'legacy 侧有会话，必须能打开');
    assert.equal(source.hasSession?.('conv1'), true, 'IDE 的旧会话仍然可读');
    assert.equal(source.hasSession?.('cli-1'), false, 'CLI 转录不属于 IDE slot');
    assert.equal(
      source.listSessionHeads().some(h => h.ref.sessionId.startsWith('cli-')),
      false,
      'CLI 转录不得进入 census（2026-11-19 事故的核心症状）',
    );
  });

  it('composes both generations when the JSONL side proves ownership', async () => {
    writeTranscript('ide-1', '升级后的会话');
    const dbPath = await writeAttributionDb([['ide-1', OWNED]]);

    const source = openCodeBuddySource({ jsonRoot: LEGACY_FIXTURE, jsonlRoot: join(root, 'projects'), dbPath });
    assert.ok(source instanceof CompositeContentSource, '两代都有内容 = 复合源');
    assert.equal(source.hasSession?.('conv1'), true, '升级前的会话仍可读');
    assert.equal(source.hasSession?.('ide-1'), true, '升级后的会话也可读');

    const heads = source.listSessionHeads().map(h => h.ref.sessionId);
    assert.ok(heads.includes('conv1'));
    assert.ok(heads.includes('ide-1'), 'census 是两代并集');
    assert.deepEqual(source.projectSession('ide-1').map(e => e.type), ['human']);
  });

  it('uses the JSONL adapter alone on a 1.122-only machine (legacy tree absent)', async () => {
    writeTranscript('ide-1', '全新会话');
    const dbPath = await writeAttributionDb([['ide-1', OWNED]]);

    const source = openCodeBuddySource({ jsonRoot: join(root, 'no-legacy'), jsonlRoot: join(root, 'projects'), dbPath });
    assert.ok(source instanceof CodeBuddyJsonlAdapter);
    assert.equal(source.hasSession?.('ide-1'), true);
  });

  it('keeps the legacy tree when the db exists but owns no sessions for this slot', async () => {
    writeTranscript('cli-1', 'CLI 会话');
    const dbPath = await writeAttributionDb([['cli-1', 'cli']]);

    const source = openCodeBuddySource({ jsonRoot: LEGACY_FIXTURE, jsonlRoot: join(root, 'projects'), dbPath });
    assert.equal(source?.hasSession?.('conv1'), true);
    assert.equal(source?.hasSession?.('cli-1'), false);
    assert.equal(source?.listSessionHeads().some(h => h.ref.sessionId === 'cli-1'), false);
  });

  it('returns null when neither generation holds anything', () => {
    const source = openCodeBuddySource({
      jsonRoot: join(root, 'no-legacy'),
      jsonlRoot: join(root, 'no-projects'),
      dbPath: join(root, 'no.db'),
    });
    assert.equal(source, null);
  });

  it('attributes the insiders slot by the cbc provider', async () => {
    writeTranscript('ide-4', '4.x 会话');
    writeTranscript('ide-5', '5.0 会话');
    const dbPath = await writeAttributionDb([
      ['ide-4', OWNED],
      ['ide-5', 'cbc'],
    ]);

    // 稳定版槽（codebuddy）同时认领 codebuddy-ide-4 与 cbc
    const stable = openCodeBuddySource({
      jsonRoot: join(root, 'no-legacy'),
      jsonlRoot: join(root, 'projects'),
      dbPath,
    });
    assert.equal(stable?.hasSession?.('ide-4'), true, 'stable 槽认领 codebuddy-ide-4');
    assert.equal(stable?.hasSession?.('ide-5'), true, 'stable 槽同时认领 cbc');
    assert.deepEqual(
      stable?.listSessionHeads().map(h => h.ref.sessionId).sort(),
      ['ide-4', 'ide-5'],
    );

    // Insiders 槽（cbc）只认领 cbc，且绝不包含 legacy CodeBuddyExtension/Data 会话
    const insiders = openCodeBuddySource({
      ide: 'codebuddy-insiders',
      jsonRoot: LEGACY_FIXTURE,
      jsonlRoot: join(root, 'projects'),
      dbPath,
    });
    assert.ok(insiders instanceof CodeBuddyJsonlAdapter);
    assert.ok(!(insiders instanceof CompositeContentSource));
    assert.equal(insiders.hasSession?.('ide-5'), true);
    assert.equal(insiders.hasSession?.('ide-4'), false);
    assert.equal(insiders.hasSession?.('conv1'), false);
  });

  it('prefers jsonl over legacy when a resumed 4.x session shares the same sessionId while untouched 4.x stays on legacy', async () => {
    writeTranscript('conv1', 'resumed in 5.0');
    const dbPath = await writeAttributionDb([['conv1', OWNED]]);

    const source = openCodeBuddySource({
      jsonRoot: LEGACY_FIXTURE,
      jsonlRoot: join(root, 'projects'),
      dbPath,
    });
    assert.ok(source instanceof CompositeContentSource);
    assert.equal(source.sessionSourceKey?.('conv1'), '0');
    assert.equal(
      source.projectSession('conv1').some(e => e.type === 'human' && e.text.includes('resumed in 5.0')),
      true,
    );
    assert.equal(source.sessionSourceKey?.('conv2'), '1');
    assert.equal(source.sessionSourceKey?.('missing'), '');
  });

  it('filters soft-deleted conversations when deleted_at column exists, and tolerates DBs without deleted_at', async () => {
    writeTranscript('alive', 'Alive session');
    writeTranscript('gone', 'Deleted session');

    const { DatabaseSync } = await import('node:sqlite');
    const dbWithDeletedAt = join(root, 'codebuddy-soft-delete.db');
    const db = new DatabaseSync(dbWithDeletedAt);
    db.exec('CREATE TABLE conversations (id TEXT, runtime_provider TEXT, deleted_at INTEGER)');
    const insert = db.prepare('INSERT INTO conversations (id, runtime_provider, deleted_at) VALUES (?, ?, ?)');
    insert.run('alive', 'cbc', null);
    insert.run('gone', 'cbc', 1700000000);
    db.close();

    const filtered = openCodeBuddySource({
      jsonRoot: join(root, 'no-legacy'),
      jsonlRoot: join(root, 'projects'),
      dbPath: dbWithDeletedAt,
    });
    assert.equal(filtered?.hasSession?.('alive'), true);
    assert.equal(filtered?.hasSession?.('gone'), false);
    assert.deepEqual(filtered?.listSessionHeads().map(h => h.ref.sessionId), ['alive']);

    const dbWithoutDeletedAt = await writeAttributionDb([['alive', 'cbc']]);
    const legacySchema = openCodeBuddySource({
      jsonRoot: join(root, 'no-legacy'),
      jsonlRoot: join(root, 'projects'),
      dbPath: dbWithoutDeletedAt,
    });
    assert.equal(legacySchema?.hasSession?.('alive'), true);
  });

  it('keeps the vscode plugin slot on the legacy tree even with an owned JSONL side', async () => {
    writeTranscript('ide-1', '会话');
    const dbPath = await writeAttributionDb([['ide-1', OWNED]]);

    const source = openCodeBuddySource({
      ide: 'vscode',
      jsonRoot: LEGACY_FIXTURE,
      jsonlRoot: join(root, 'projects'),
      dbPath,
    });
    assert.ok(!(source instanceof CompositeContentSource), '插件槽只有旧目录一代');
    assert.equal(source.hasSession?.('conv6'), true, 'VSCode 分片的会话仍可读');
    assert.equal(source.hasSession?.('ide-1'), false);
  });
});
