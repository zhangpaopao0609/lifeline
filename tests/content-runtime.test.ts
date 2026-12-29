import type { ContentSource } from '../packages/agent/src/sources/content-source.js';
import type { IdeKind, MessageHeader, SessionMeta, SourceProbe } from '../packages/agent/src/sources/types.js';
import type { AssistantMessage, ChatElement, ToolCallElement } from '../packages/server/src/types.js';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import Database from 'better-sqlite3';
import { ContentLiveRuntime, DEFAULT_CODEBUDDY_ROOT, DEFAULT_CURSOR_VSCDB, defaultCodeBuddyRoot, defaultCursorMoltenPrefs, defaultCursorVscdb, tryOpenCursorAdapter } from '../packages/agent/src/content-runtime.js';
import { CompositeContentSource } from '../packages/agent/src/sources/composite-content-source.js';

// Platform-specific path pure functions. Measured: Cursor's DB is under %APPDATA%, while CodeBuddy's **content root**
// is not userDataDir but %LOCALAPPDATA%\CodeBuddyExtension\Data — different layers; do not "unify" them.
describe('default content roots', () => {
  const env = { APPDATA: 'C:\\a\\Roaming', LOCALAPPDATA: 'C:\\a\\Local' };

  it('resolves Windows roots from the environment', () => {
    assert.equal(
      defaultCursorVscdb(env, 'C:\\h', 'win32'),
      'C:\\a\\Roaming\\Cursor\\User\\globalStorage\\state.vscdb',
    );
    assert.equal(
      defaultCursorMoltenPrefs(env, 'C:\\h', 'win32'),
      'C:\\a\\Roaming\\Cursor\\molten\\prefs.json',
    );
    assert.equal(
      defaultCodeBuddyRoot(env, 'C:\\h', 'win32'),
      'C:\\a\\Local\\CodeBuddyExtension\\Data',
    );
  });

  it('keeps the macOS and Linux roots byte-identical to the old constants', () => {
    assert.equal(
      defaultCursorVscdb(env, '/Users/x', 'darwin'),
      join('/Users/x', 'Library/Application Support/Cursor/User/globalStorage/state.vscdb'),
    );
    assert.equal(
      defaultCursorMoltenPrefs(env, '/Users/x', 'darwin'),
      join('/Users/x', 'Library/Application Support/Cursor/molten/prefs.json'),
    );
    assert.equal(
      defaultCodeBuddyRoot(env, '/Users/x', 'darwin'),
      join('/Users/x', 'Library/Application Support/CodeBuddyExtension/Data'),
    );
    assert.equal(
      defaultCursorVscdb(env, '/home/x', 'linux'),
      join('/home/x', '.config/Cursor/User/globalStorage/state.vscdb'),
    );
    assert.equal(
      defaultCursorMoltenPrefs(env, '/home/x', 'linux'),
      join('/home/x', '.config/Cursor/molten/prefs.json'),
    );
    assert.equal(
      defaultCodeBuddyRoot(env, '/home/x', 'linux'),
      join('/home/x', '.local/share/CodeBuddyExtension/Data'),
    );
  });

  // The constants are the production path values (default args of `tryOpen*Adapter`); tests always go through the functions.
  it('exports constants equal to the platform function with defaults', () => {
    assert.equal(DEFAULT_CURSOR_VSCDB, defaultCursorVscdb());
    assert.equal(DEFAULT_CODEBUDDY_ROOT, defaultCodeBuddyRoot());
  });

  it('falls back under the home dir when %APPDATA% / %LOCALAPPDATA% are missing', () => {
    assert.equal(
      defaultCursorVscdb({}, 'C:\\h', 'win32'),
      'C:\\h\\AppData\\Roaming\\Cursor\\User\\globalStorage\\state.vscdb',
    );
    assert.equal(
      defaultCursorMoltenPrefs({}, 'C:\\h', 'win32'),
      'C:\\h\\AppData\\Roaming\\Cursor\\molten\\prefs.json',
    );
    assert.equal(
      defaultCodeBuddyRoot({}, 'C:\\h', 'win32'),
      'C:\\h\\AppData\\Local\\CodeBuddyExtension\\Data',
    );
  });
});

interface Rec {
  index: SessionMeta[][];
  full: { sessionId: string; messages: ChatElement[]; ide: IdeKind; seq: number }[];
  append: { sessionId: string; messages: ChatElement[]; ide: IdeKind; seq: number }[];
  patch: { sessionId: string; messages: ChatElement[]; ide: IdeKind; seq: number }[];
  sync: { sessionId: string; ide: IdeKind; seq: number }[];
}

function recorder(): Rec & {
  handlers: {
    onIndex: (sessions: SessionMeta[]) => void;
    onSessionFull: (sessionId: string, messages: ChatElement[], ide: IdeKind, seq: number) => void;
    onSessionAppend: (sessionId: string, messages: ChatElement[], ide: IdeKind, seq: number) => void;
    onSessionPatch: (sessionId: string, messages: ChatElement[], ide: IdeKind, seq: number) => void;
    onSessionSync: (sessionId: string, ide: IdeKind, seq: number) => void;
  };
} {
  const rec: Rec = { index: [], full: [], append: [], patch: [], sync: [] };
  return {
    ...rec,
    handlers: {
      onIndex: sessions => rec.index.push(sessions),
      onSessionFull: (sessionId, messages, ide, seq) => rec.full.push({ sessionId, messages, ide, seq }),
      onSessionAppend: (sessionId, messages, ide, seq) =>
        rec.append.push({ sessionId, messages, ide, seq }),
      onSessionPatch: (sessionId, messages, ide, seq) =>
        rec.patch.push({ sessionId, messages, ide, seq }),
      onSessionSync: (sessionId, ide, seq) => rec.sync.push({ sessionId, ide, seq }),
    },
  };
}

interface FakeSessionSource extends ContentSource {
  listed: number;
  projects: number;
  addAssistant: (id: string, text: string) => void;
  setAssistantText: (id: string, text: string) => void;
  bumpOtherSession: () => void;
  enrichToolWithDiff: () => void;
}

function makeSessionSource(opts?: {
  generatingIds?: string[];
  loadingTool?: boolean;
}): FakeSessionSource {
  const generating = new Set(opts?.generatingIds ?? []);
  let version = 1;
  const headers: MessageHeader[] = [
    { messageId: 'h1', role: 'human', createdAt: 1, complete: true },
    { messageId: 'a1', role: 'assistant', createdAt: 2, complete: !generating.has('a1') },
  ];
  const elements = new Map<string, ChatElement>([
    ['h1', { type: 'human', id: 'h1', flatIndex: 0, text: 'hi', mentions: [] }],
    ['a1', { type: 'assistant', id: 'a1', flatIndex: 1, text: 'ok', createdAt: 2 }],
  ]);
  if (opts?.loadingTool) {
    headers.push({ messageId: 't1', role: 'assistant', createdAt: 3, complete: !generating.has('t1') });
    elements.set('t1', {
      type: 'tool',
      id: 't1',
      flatIndex: 2,
      toolCallId: 'tc1',
      status: generating.has('t1') ? 'loading' : 'completed',
      action: 'read_file',
      details: 'a.ts',
    });
  }

  const source: FakeSessionSource = {
    ide: 'codebuddy',
    listed: 0,
    projects: 0,
    probe: (): SourceProbe => ({ ok: true, rootPath: '/stub/codebuddy' }),
    changeSignal: () => version,
    listSessions: () => {
      source.listed += 1;
      return [{
        sessionId: 'cid1',
        ide: 'codebuddy',
        title: 'Demo',
        createdAt: 1,
        lastUpdatedAt: 2,
      }];
    },
    enrichMeta: m => m,
    hasSession: id => id === 'cid1',
    readIndex: id => (id === 'cid1' ? headers.map(h => ({ ...h })) : []),
    bubbleSizes: (id) => {
      if (id !== 'cid1')
        return new Map();
      return new Map([...elements.entries()].map(([k, v]) => [k, JSON.stringify(v).length]));
    },
    projectSession: (id, onlyIds) => {
      source.projects += 1;
      if (id !== 'cid1')
        return [];
      const wanted = onlyIds ? new Set(onlyIds) : null;
      const out: ChatElement[] = [];
      let flat = 0;
      for (const h of headers) {
        if (wanted && !wanted.has(h.messageId))
          continue;
        const el = elements.get(h.messageId);
        if (el) {
          out.push({ ...el, flatIndex: flat++ });
        }
      }
      return out;
    },
    addAssistant(id, text) {
      headers.push({ messageId: id, role: 'assistant', createdAt: 4, complete: true });
      elements.set(id, { type: 'assistant', id, flatIndex: headers.length - 1, text, createdAt: 4 });
      version += 1;
    },
    setAssistantText(id, text) {
      const prev = elements.get(id);
      if (prev && prev.type === 'assistant') {
        elements.set(id, { ...prev, text });
        version += 1;
      }
    },
    bumpOtherSession() {
      version += 1;
    },
    enrichToolWithDiff() {
      const prev = elements.get('t1');
      if (prev && prev.type === 'tool') {
        elements.set('t1', {
          ...prev,
          status: 'completed',
          diffBlock: { blockKind: 'diff', code: '-before\n+after\n' },
        });
        version += 1;
      }
    },
  };
  return source;
}

describe('ContentLiveRuntime', () => {
  it('first tick does not list all disk sessions; active session full has h1; unchanged changeSignal does not emit again', () => {
    const adapter = makeSessionSource();
    const rec = recorder();
    const rt = new ContentLiveRuntime(adapter, rec.handlers);

    rt.tick();
    assert.equal(adapter.listed, 0, 'must not scan every session for the web');
    assert.equal(rec.index.length, 0);
    assert.equal(rec.full.length, 0);

    rt.setActiveSession('cid1');
    rt.tick();
    assert.equal(rec.full.length, 1, 'active tick calls onSessionFull');
    assert.equal(rec.full[0].sessionId, 'cid1');
    assert.equal(rec.full[0].ide, 'codebuddy');
    const ids = rec.full[0].messages.map(m => m.id);
    assert.ok(ids.includes('h1'));
    assert.equal(rec.index.length, 0);

    rt.tick();
    assert.equal(rec.full.length, 1, 'unchanged changeSignal does not onSessionFull again');
    assert.equal(rec.index.length, 0);
    assert.equal(adapter.listed, 0);
    assert.equal(rec.append.length, 0);
  });

  it('does not re-project the active session when another session bumps changeSignal', () => {
    const adapter = makeSessionSource();
    const rec = recorder();
    const rt = new ContentLiveRuntime(adapter, rec.handlers);
    rt.setActiveSession('cid1');
    rt.tick();
    assert.equal(adapter.projects, 1);
    assert.equal(rec.full.length, 1);

    adapter.bumpOtherSession();
    rt.tick();
    assert.equal(adapter.projects, 1, 'cid1 index unchanged — skip projectSession');
    assert.equal(rec.full.length, 1);
    assert.equal(rec.append.length, 0);
  });

  it('skips ticks while paused so a command is not blocked by projection', () => {
    const adapter = makeSessionSource();
    const rec = recorder();
    const rt = new ContentLiveRuntime(adapter, rec.handlers);
    rt.setActiveSession('cid1');
    rt.pauseTicks();
    rt.tick();
    assert.equal(rec.full.length, 0);
    rt.resumeTicks();
    rt.tick();
    assert.equal(rec.full.length, 1);
  });

  it('requestSession always emits onSessionFull', () => {
    const adapter = makeSessionSource();
    const rec = recorder();
    const rt = new ContentLiveRuntime(adapter, rec.handlers);
    rt.tick();
    rt.requestSession('cid1');
    assert.equal(rec.full.length, 1);
    const ids = rec.full[0].messages.map(m => m.id);
    assert.ok(ids.includes('h1'));
    rt.requestSession('cid1');
    assert.equal(rec.full.length, 2);
  });

  it('stays silent for a session that is not on this machine', () => {
    const adapter = makeSessionSource();
    const rec = recorder();
    const rt = new ContentLiveRuntime(adapter, rec.handlers);

    // Cross-machine: the active session in the DOM belongs on the remote dev machine's disk — this machine must not answer an empty full,
    // or it would wipe the body the content machine pushed.
    rt.setActiveSession('cid-remote-only');
    rt.tick();
    rt.tick();
    assert.equal(rec.full.length, 0, '本地没有的会话不投影');
    assert.equal(rec.append.length, 0);

    rt.requestSession('cid-remote-only');
    assert.equal(rec.full.length, 0, '点名要也不答');

    // Local sessions that actually exist stay as they were
    rt.requestSession('cid1');
    assert.equal(rec.full.length, 1);
    assert.equal(rec.full[0].sessionId, 'cid1');
  });

  it('full resets the stream seq, appends advance it, and a sinceSeq hit answers sync only', () => {
    const adapter = makeSessionSource();
    const rec = recorder();
    const rt = new ContentLiveRuntime(adapter, rec.handlers);
    rt.setActiveSession('cid1');
    rt.tick();
    assert.equal(rec.full.length, 1);
    assert.equal(rec.full[0].seq, 0, 'full 是基准重置，恒为 0');

    adapter.addAssistant('a2', 'later');
    rt.tick();
    assert.equal(rec.append.length, 1);
    assert.equal(rec.append[0].seq, 1);

    adapter.addAssistant('a3', 'even later');
    rt.tick();
    assert.equal(rec.append.length, 2);
    assert.equal(rec.append[1].seq, 2);

    // Match: do not re-project, only reply sync
    rt.requestSession('cid1', 2);
    assert.deepEqual(rec.sync, [{ sessionId: 'cid1', ide: 'codebuddy', seq: 2 }]);
    assert.equal(rec.full.length, 1);

    // Mismatch (a packet was missed) with a baseline: reply the current full projection as a patch; not a writeSession-style full, and not empty-diff→sync
    rt.requestSession('cid1', 1);
    assert.equal(rec.full.length, 1, '有基准就不再 full');
    assert.equal(rec.patch.length, 1);
    assert.equal(rec.sync.length, 1, '前面 seq 对上的那次 sync 还在；这次落后不许再 sync');
    assert.ok(rec.patch[0].messages.some(m => m.id === 'a3'), '整份投影里必须带上缺口之后的内容');
    assert.equal(rec.patch[0].seq, 2, 'patch 把对账点推到当前 seq');
  });

  it('answers a stale sinceSeq with the current projection as a patch', () => {
    const adapter = makeSessionSource();
    const rec = recorder();
    const rt = new ContentLiveRuntime(adapter, rec.handlers);
    rt.setActiveSession('cid1');
    rt.tick();
    assert.equal(rec.full[0].seq, 0);

    adapter.addAssistant('a2', 'later');
    rt.tick();
    assert.equal(rec.append[0].seq, 1);

    adapter.addAssistant('a3', 'even later');
    rt.tick();
    rt.requestSession('cid1', 0);
    assert.equal(rec.full.length, 1, '不重投影整份权威 full');
    assert.equal(rec.patch.length, 1, '回的是 patch');
    const ids = rec.patch[0].messages.map(m => m.id);
    assert.ok(ids.includes('a2') && ids.includes('a3'), 'seq 落后时发整份投影，不只 lastEmitted 之后那一条');
    assert.equal(rec.patch[0].seq, 2, 'patch 把对账点推到当前 seq');
    assert.equal(rec.sync.filter(s => s.seq === 2).length, 0, '落后不许空 sync');
  });

  it('does not answer sync when the disk changed since the last emit', () => {
    const adapter = makeSessionSource();
    const rec = recorder();
    const rt = new ContentLiveRuntime(adapter, rec.handlers);
    rt.setActiveSession('cid1');
    rt.tick();
    assert.equal(rec.full[0].seq, 0);

    adapter.addAssistant('a2', 'later');
    // seq is still 0 but the disk changed (e.g. the daemon was not following just now): must not reply only sync and drop the new content
    rt.requestSession('cid1', 0);
    assert.equal(rec.sync.length, 0);
    assert.equal(rec.patch.length, 1);
    assert.deepEqual(rec.patch[0].messages.map(m => m.id), ['a2']);
  });

  it('answers sync from a restored watermark without a fresh full', () => {
    const adapter = makeSessionSource();
    const rec = recorder();
    const rt = new ContentLiveRuntime(adapter, rec.handlers);
    rt.setActiveSession('cid1');
    rt.tick();
    const snapshot = rt.watermarkSnapshot();
    assert.equal(snapshot.cid1.seq, 0);
    assert.equal(snapshot.cid1.headers.length > 0, true);

    // New process: only the on-disk watermark (memory is empty)
    const rec2 = recorder();
    const rt2 = new ContentLiveRuntime(adapter, rec2.handlers, { watermark: snapshot });
    rt2.requestSession('cid1', 0);
    assert.deepEqual(rec2.sync, [{ sessionId: 'cid1', ide: 'codebuddy', seq: 0 }]);
    assert.equal(rec2.full.length, 0, '重启后不再整份重投影');
    assert.equal(rec2.patch.length, 0);
  });

  it('re-sends a full when a watermark predates the current projection format', () => {
    const adapter = makeSessionSource();
    const rec = recorder();
    const rt = new ContentLiveRuntime(adapter, rec.handlers);
    rt.setActiveSession('cid1');
    rt.tick();
    const snapshot = rt.watermarkSnapshot();
    snapshot.cid1.diskSig = snapshot.cid1.diskSig.replace(/^projection-v\d+\|/, '');

    const rec2 = recorder();
    const rt2 = new ContentLiveRuntime(adapter, rec2.handlers, { watermark: snapshot });
    rt2.requestSession('cid1', 0);
    assert.equal(rec2.sync.length, 0);
    assert.equal(rec2.full.length, 1);
  });

  // A restored watermark has the disk index but not the emitted element array, so a delta can't be numbered
  // globally: it used to go out numbered from 0, collide with the rows the server already held, and the server
  // (ORDER BY flat_index) interleaved the newest turns into the middle of the session (2026-09-30).
  // After a restart the disk moving means one authoritative full, with unique consecutive flatIndex.
  it('re-sends a numbered full (never a 0-based delta) when the disk moved while the process was down', () => {
    const adapter = makeSessionSource();
    const rec = recorder();
    const rt = new ContentLiveRuntime(adapter, rec.handlers);
    rt.setActiveSession('cid1');
    rt.tick();
    const baseline = rec.full[0].messages.length;
    const snapshot = rt.watermarkSnapshot();

    adapter.addAssistant('a9', 'written while we were down');

    const rec2 = recorder();
    const rt2 = new ContentLiveRuntime(adapter, rec2.handlers, { watermark: snapshot });
    rt2.requestSession('cid1', 0);
    assert.equal(rec2.sync.length, 0, '盘变了，不能只回 sync');
    assert.equal(rec2.patch.length, 0, '没有发送基线时不能发增量');
    assert.equal(rec2.full.length, 1);
    const flat = rec2.full[0].messages.map(m => (m as { flatIndex: number }).flatIndex);
    assert.equal(flat.length, baseline + 1);
    assert.deepEqual(flat, flat.map((_, i) => i), 'flatIndex must be unique and consecutive from 0');
    assert.ok(rec2.full[0].messages.some(m => m.id === 'a9'));
  });

  it('keeps global flatIndex for appends after a restart (first tick after restore heals with a full)', () => {
    const adapter = makeSessionSource();
    const rec = recorder();
    const rt = new ContentLiveRuntime(adapter, rec.handlers);
    rt.setActiveSession('cid1');
    rt.tick();
    const baseline = rec.full[0].messages.length;
    const snapshot = rt.watermarkSnapshot();

    const rec2 = recorder();
    const rt2 = new ContentLiveRuntime(adapter, rec2.handlers, { watermark: snapshot });
    rt2.setActiveSession('cid1');
    adapter.addAssistant('a9', 'new message after restart');
    rt2.tick();

    // No append may restart at 0: either a full (globally numbered) or an append that continues at `baseline`.
    const sent = [...rec2.full.map(f => f.messages), ...rec2.append.map(a => a.messages)];
    assert.ok(sent.length > 0, 'the new message must reach the server');
    const a9 = sent.flat().find(m => m.id === 'a9') as { flatIndex: number } | undefined;
    assert.equal(a9?.flatIndex, baseline, 'the new message keeps its global position');
  });

  it('appends new ids after disk change', () => {
    const adapter = makeSessionSource();
    const rec = recorder();
    const rt = new ContentLiveRuntime(adapter, rec.handlers);
    rt.setActiveSession('cid1');
    rt.tick();
    assert.equal(rec.full.length, 1);

    adapter.addAssistant('a2', 'later');
    rt.tick();
    assert.equal(rec.full.length, 1);
    assert.equal(rec.append.length, 1);
    assert.equal(rec.append[0].sessionId, 'cid1');
    assert.equal(rec.append[0].ide, 'codebuddy');
    assert.ok(rec.append[0].messages.some(m => m.id === 'a2'));
  });

  it('renumbers flatIndex globally on incremental pushes', () => {
    const adapter = makeSessionSource();
    const rec = recorder();
    const rt = new ContentLiveRuntime(adapter, rec.handlers);
    rt.setActiveSession('cid1');
    rt.tick(); // full：0..n-1
    const baseline = rec.full[0].messages.length;
    adapter.addAssistant('a2', 'second assistant message');
    rt.tick();
    const pushed = rec.append.at(-1)!.messages;
    const flat = pushed.map(m => (m as { flatIndex: number }).flatIndex);
    // 旧 bug：patch 投影在请求的子集内从 0 编号 → a2 的 flatIndex 是 0 而不是 baseline
    assert.equal(flat[0], baseline, 'appended elements must continue the global numbering, not restart at 0');
    assert.ok(flat.every((v, i) => i === 0 || v === flat[i - 1] + 1), 'numbering stays consecutive');
  });

  it('overlays liveTail only on its own message and only while that message is incomplete', () => {
    const adapter = makeSessionSource({ generatingIds: ['a1'] });
    const rec = recorder();
    const rt = new ContentLiveRuntime(adapter, rec.handlers);
    rt.setActiveSession('cid1');

    // 归属命中 + 未完成 → 贴（full 路径）
    rt.tick({ liveTail: { sessionId: 'cid1', messageId: 'a1', text: 'ok from the live DOM' } });
    const first = rec.full[0].messages.find(m => m.id === 'a1') as AssistantMessage;
    assert.equal(first.text, 'ok from the live DOM');

    // 归属错（liveTail 指向不存在的 a2）→ a1 任何时刻都不得挂上 a2 声称的文字。
    rt.tick({ liveTail: { sessionId: 'cid1', messageId: 'a2', text: 'text that belongs to another message' } });
    const emitted1 = [...rec.full, ...rec.append, ...rec.patch].flatMap(e => e.messages);
    assert.ok(emitted1.every(m => (m as AssistantMessage).text !== 'text that belongs to another message'));

    // 归属命中 + 未完成 + 文字变长 → 照常增长（G4 不回退）
    rt.tick({ liveTail: { sessionId: 'cid1', messageId: 'a1', text: 'ok from the live DOM plus more' } });
    const a1Texts = [...rec.full, ...rec.append, ...rec.patch]
      .flatMap(e => e.messages)
      .filter(m => m.id === 'a1')
      .map(m => (m as AssistantMessage).text);
    assert.ok(a1Texts.includes('ok from the live DOM plus more'), 'live growth must still flow');
  });

  it('never overlays when the target header is complete', () => {
    const adapter = makeSessionSource(); // 全部 complete
    const rec = recorder();
    const rt = new ContentLiveRuntime(adapter, rec.handlers);
    rt.setActiveSession('cid1');
    rt.tick({ liveTail: { sessionId: 'cid1', messageId: 'a1', text: 'much longer than the disk text' } });
    const asst = rec.full[0].messages.find(m => m.id === 'a1') as AssistantMessage;
    assert.equal(asst.text, 'ok');
  });

  it('does not overlay shorter live text even when ownership matches (length guard stays)', () => {
    const adapter = makeSessionSource({ generatingIds: ['a1'] });
    const rec = recorder();
    const rt = new ContentLiveRuntime(adapter, rec.handlers);
    rt.setActiveSession('cid1');
    rt.tick({ liveTail: { sessionId: 'cid1', messageId: 'a1', text: 'o' } });
    const asst = rec.full[0].messages.find(m => m.id === 'a1') as AssistantMessage;
    assert.equal(asst.text, 'ok');
  });

  it('re-reads a tainted id on the next tick and clears the taint once the disk text is back', () => {
    const adapter = makeSessionSource({ generatingIds: ['a1'] });
    const rec = recorder();
    const rt = new ContentLiveRuntime(adapter, rec.handlers);
    rt.setActiveSession('cid1');
    rt.tick({ liveTail: { sessionId: 'cid1', messageId: 'a1', text: 'live text pushed early' } });
    assert.equal((rec.full[0].messages.find(m => m.id === 'a1') as AssistantMessage).text, 'live text pushed early');

    // 磁盘一字未动（changeSignal 不变）—— 老实现就此永久不再纠正
    rt.tick();
    const healed = rec.append.at(-1)!.messages.find(m => m.id === 'a1') as AssistantMessage;
    assert.equal(healed.text, 'ok');
    rt.tick();
    assert.equal(rec.append.length, 1, 'taint cleared → no more re-fetch');
  });

  it('clears the taint when the disk converges to the tainted text (streaming happy path)', () => {
    const adapter = makeSessionSource({ generatingIds: ['a1'] });
    const rec = recorder();
    const rt = new ContentLiveRuntime(adapter, rec.handlers);
    rt.setActiveSession('cid1');
    rt.tick({ liveTail: { sessionId: 'cid1', messageId: 'a1', text: 'live text pushed early' } });

    // 磁盘最终写入的正文与污染文字逐字相同（流式收敛的正常结局）：
    // 清集依据必须是「已重读」，否则 taint 卡死、sync 从此失效
    adapter.setAssistantText('a1', 'live text pushed early');
    rt.tick();
    // 未完成末条的例行重发会把 seq 推进一格（既有行为），对账要用当前 seq
    rt.requestSession('cid1', rec.append.at(-1)?.seq ?? 0);
    assert.equal(rec.sync.length, 1, 'converged taint must clear → sync is answerable again');
  });

  it('does not answer sync while the taint set is not empty', () => {
    const adapter = makeSessionSource({ generatingIds: ['a1'] });
    const rec = recorder();
    const rt = new ContentLiveRuntime(adapter, rec.handlers);
    rt.setActiveSession('cid1');
    rt.tick({ liveTail: { sessionId: 'cid1', messageId: 'a1', text: 'live text pushed early' } });
    rt.requestSession('cid1', rec.full[0].seq);
    assert.equal(rec.sync.length, 0, 'must not claim "already up to date" while tainted');
    assert.equal(rec.patch.length, 1, 'falls back to patch which re-reads the tainted id');
  });

  it('does not overlay liveTail for another session or shorter text', () => {
    const adapter = makeSessionSource();
    const rec = recorder();
    const rt = new ContentLiveRuntime(adapter, rec.handlers);
    rt.setActiveSession('cid1');
    rt.tick({ liveTail: { sessionId: 'other', text: 'much longer than disk' } });
    const asst = rec.full[0].messages.find(m => m.type === 'assistant') as AssistantMessage;
    assert.equal(asst.text, 'ok');

    rt.tick({ liveTail: { sessionId: 'cid1', text: 'o' } });
    assert.equal(rec.append.length, 0);
  });

  it('appends same-id tool when payload gains diff after first tick', () => {
    const adapter = makeSessionSource({ loadingTool: true });
    const rec = recorder();
    const rt = new ContentLiveRuntime(adapter, rec.handlers);
    rt.setActiveSession('cid1');
    rt.tick();
    const first = rec.full[0].messages.find(m => m.type === 'tool') as ToolCallElement;
    assert.equal(first.status, 'completed');
    assert.equal(first.diffBlock, undefined);
    assert.equal(rec.append.length, 0);

    adapter.enrichToolWithDiff();
    rt.tick();
    assert.equal(rec.append.length, 1);
    const appended = rec.append[0].messages.find(m => m.id === 't1') as ToolCallElement;
    assert.ok(appended, 'onSessionAppend should include the same-id tool');
    assert.equal(appended.status, 'completed');
    assert.equal(appended.diffBlock?.blockKind, 'diff');
  });

  it('does not overlay liveTail onto an earlier assistant when last element is a tool', () => {
    const adapter = makeSessionSource({ loadingTool: true });
    const rec = recorder();
    const rt = new ContentLiveRuntime(adapter, rec.handlers);
    rt.setActiveSession('cid1');
    rt.tick({ liveTail: { sessionId: 'cid1', text: 'ok from the live DOM plus extra' } });
    const last = rec.full[0].messages[rec.full[0].messages.length - 1];
    assert.equal(last.type, 'tool');
    const asst = rec.full[0].messages.find(m => m.type === 'assistant') as AssistantMessage;
    assert.equal(asst.text, 'ok');
    assert.equal(rec.append.length, 0);
  });

  it('tick does not throw when adapter.changeSignal fails', () => {
    const adapter = makeSessionSource();
    const rec = recorder();
    const rt = new ContentLiveRuntime(adapter, rec.handlers);
    adapter.changeSignal = () => {
      throw new Error('SQLITE_BUSY: database is locked');
    };
    assert.doesNotThrow(() => rt.tick());
    assert.equal(rec.index.length, 0);
    assert.equal(rec.full.length, 0);
  });

  it('tryOpenCursorAdapter forwards includeProcess false', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cursor-rt-'));
    const dbPath = join(dir, 'state.vscdb');
    try {
      const db = new Database(dbPath);
      db.exec(`
        CREATE TABLE composerHeaders (
          composerId TEXT PRIMARY KEY, workspaceId TEXT,
          createdAt INTEGER, lastUpdatedAt INTEGER,
          isArchived INTEGER, isSubagent INTEGER, value TEXT
        );
        CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value TEXT);
      `);
      db.prepare(`INSERT INTO composerHeaders VALUES (?,?,?,?,?,?,?)`).run(
        'cid1',
        'ws1',
        1,
        2,
        0,
        0,
        JSON.stringify({ name: 'Demo', unifiedMode: 'agent' }),
      );
      db.prepare(`INSERT INTO cursorDiskKV VALUES (?,?)`).run(
        'composerData:cid1',
        JSON.stringify({
          _v: 18,
          composerId: 'cid1',
          fullConversationHeadersOnly: [
            { bubbleId: 'h1', type: 1, createdAt: '2026-01-01T00:00:00.000Z', grouping: { isRenderable: true, textPreview: 'hi' } },
            { bubbleId: 't1', type: 2, createdAt: '2026-01-01T00:00:01.000Z', grouping: { isRenderable: true } },
          ],
        }),
      );
      db.prepare(`INSERT INTO cursorDiskKV VALUES (?,?)`).run(
        'bubbleId:cid1:h1',
        JSON.stringify({ bubbleId: 'h1', type: 1, text: 'hi' }),
      );
      db.prepare(`INSERT INTO cursorDiskKV VALUES (?,?)`).run(
        'bubbleId:cid1:t1',
        JSON.stringify({
          bubbleId: 't1',
          type: 2,
          toolFormerData: { toolCallId: 'tc1', name: 'run_terminal_command_v2', status: 'loading', params: { command: 'ls' } },
        }),
      );
      db.close();

      const a = tryOpenCursorAdapter(dbPath, { includeProcess: false });
      assert.ok(a);
      const msgs = a.projectSession('cid1');
      assert.equal(msgs.some(m => m.type === 'tool' || m.type === 'thought'), false);
      a.close();
    }
    finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('ContentLiveRuntime online source switch (legacy -> jsonl)', () => {
  function makeStubSource(opts: {
    has: () => boolean;
    changeSignal: () => number;
    readIndex: () => MessageHeader[];
    projectSession: () => ChatElement[];
    bodySignal?: () => string;
  }): ContentSource {
    return {
      ide: 'codebuddy',
      probe: (): SourceProbe => ({ ok: true, rootPath: '/stub/codebuddy' }),
      changeSignal: opts.changeSignal,
      listSessions: () => [],
      enrichMeta: m => m,
      readIndex: id => (id === 's1' && opts.has() ? opts.readIndex() : []),
      projectSession: id => (id === 's1' && opts.has() ? opts.projectSession() : []),
      hasSession: id => id === 's1' && opts.has(),
      sessionBodySignal: id => (id === 's1' && opts.has() ? (opts.bodySignal?.() ?? '') : ''),
    };
  }

  const legacyHeaders: MessageHeader[] = [
    { messageId: 'legacy-u1', role: 'human', createdAt: 1, complete: true },
    { messageId: 'legacy-a1', role: 'assistant', createdAt: 2, complete: true },
  ];
  const legacyElements: ChatElement[] = [
    { type: 'human', id: 'legacy-u1', flatIndex: 0, text: 'hi', mentions: [] },
    { type: 'assistant', id: 'legacy-a1', flatIndex: 1, text: 'legacy reply', createdAt: 2 },
  ];
  const jsonlHeaders: MessageHeader[] = [
    { messageId: 'eu1', role: 'human', createdAt: 1, complete: true },
    { messageId: 'eu1:text:0', role: 'assistant', createdAt: 2, complete: true },
  ];
  const jsonlElements: ChatElement[] = [
    { type: 'human', id: 'eu1', flatIndex: 0, text: 'hi', mentions: [] },
    { type: 'assistant', id: 'eu1:text:0', flatIndex: 1, text: 'jsonl reply', createdAt: 2 },
  ];

  it('forces full reset on tick when source switches even if composite changeSignal stays unchanged', () => {
    let jsonlHas = false;
    const jsonlStub = makeStubSource({
      has: () => jsonlHas,
      changeSignal: () => 50,
      readIndex: () => jsonlHeaders,
      projectSession: () => jsonlElements,
      bodySignal: () => 'jsonl-sig',
    });
    const legacyStub = makeStubSource({
      has: () => true,
      changeSignal: () => 100,
      readIndex: () => legacyHeaders,
      projectSession: () => legacyElements,
      bodySignal: () => 'legacy-sig',
    });
    const composite = new CompositeContentSource([jsonlStub, legacyStub]);
    const rec = recorder();
    const rt = new ContentLiveRuntime(composite, rec.handlers);

    rt.setActiveSession('s1');
    rt.tick();
    assert.equal(rec.full.length, 1);
    assert.equal(rec.full[0].seq, 0);
    assert.deepEqual(rec.full[0].messages.map(m => m.id), ['legacy-u1', 'legacy-a1']);

    // Flip to jsonl; composite.changeSignal() remains max(50, 100) === 100 (changed === false)
    jsonlHas = true;
    rt.tick();
    assert.equal(rec.full.length, 2);
    assert.equal(rec.full[1].seq, 0);
    assert.deepEqual(rec.full[1].messages.map(m => m.id), ['eu1', 'eu1:text:0']);
    assert.equal(rec.append.length, 0);
    assert.equal(rec.patch.length, 0);
  });

  it('forces full reset on requestSession (both matching seq and behind seq) after flip', () => {
    // 1. Matching seq (normally upToDate -> sync / patch)
    let jsonlHas1 = false;
    const composite1 = new CompositeContentSource([
      makeStubSource({
        has: () => jsonlHas1,
        changeSignal: () => 50,
        readIndex: () => jsonlHeaders,
        projectSession: () => jsonlElements,
        bodySignal: () => 'jsonl-sig',
      }),
      makeStubSource({
        has: () => true,
        changeSignal: () => 100,
        readIndex: () => legacyHeaders,
        projectSession: () => legacyElements,
        bodySignal: () => 'legacy-sig',
      }),
    ]);
    const rec1 = recorder();
    const rt1 = new ContentLiveRuntime(composite1, rec1.handlers);
    rt1.setActiveSession('s1');
    rt1.tick();
    assert.equal(rec1.full.length, 1);

    jsonlHas1 = true;
    assert.equal(rt1.requestSession('s1', 0), true);
    assert.equal(rec1.full.length, 2);
    assert.equal(rec1.full[1].seq, 0);
    assert.deepEqual(rec1.full[1].messages.map(m => m.id), ['eu1', 'eu1:text:0']);
    assert.equal(rec1.sync.length, 0);
    assert.equal(rec1.patch.length, 0);

    // 2. Behind seq (seq advanced to 2 on legacy, requester asks sinceSeq = 0 -> normally patch-all)
    let jsonlHas2 = false;
    let legacySignal = 100;
    const growingHeaders = [...legacyHeaders];
    const growingElements = [...legacyElements];
    const composite2 = new CompositeContentSource([
      makeStubSource({
        has: () => jsonlHas2,
        changeSignal: () => 50,
        readIndex: () => jsonlHeaders,
        projectSession: () => jsonlElements,
        bodySignal: () => 'jsonl-sig',
      }),
      makeStubSource({
        has: () => true,
        changeSignal: () => legacySignal,
        readIndex: () => growingHeaders,
        projectSession: () => growingElements,
        bodySignal: () => `legacy-${legacySignal}`,
      }),
    ]);
    const rec2 = recorder();
    const rt2 = new ContentLiveRuntime(composite2, rec2.handlers);
    rt2.setActiveSession('s1');
    rt2.tick();

    growingHeaders.push({ messageId: 'legacy-a2', role: 'assistant', createdAt: 3, complete: true });
    growingElements.push({ type: 'assistant', id: 'legacy-a2', flatIndex: 2, text: 'turn 2', createdAt: 3 });
    legacySignal = 101;
    rt2.tick();

    growingHeaders.push({ messageId: 'legacy-a3', role: 'assistant', createdAt: 4, complete: true });
    growingElements.push({ type: 'assistant', id: 'legacy-a3', flatIndex: 3, text: 'turn 3', createdAt: 4 });
    legacySignal = 102;
    rt2.tick();
    assert.equal(rec2.append.at(-1)?.seq, 2);

    jsonlHas2 = true;
    assert.equal(rt2.requestSession('s1', 0), true);
    assert.equal(rec2.full.length, 2);
    assert.equal(rec2.full[1].seq, 0);
    assert.deepEqual(rec2.full[1].messages.map(m => m.id), ['eu1', 'eu1:text:0']);
    assert.equal(rec2.patch.length, 0);
    assert.equal(rec2.sync.length, 0);
  });

  it('forces full reset on restart with a pre-upgrade v2 watermark missing sourceKey and persists sourceKey', () => {
    let legacySignal = 100;
    const growingHeaders = [...legacyHeaders];
    const growingElements = [...legacyElements];
    const legacyStub = makeStubSource({
      has: () => true,
      changeSignal: () => legacySignal,
      readIndex: () => growingHeaders,
      projectSession: () => growingElements,
      bodySignal: () => `legacy-${legacySignal}`,
    });
    const preRec = recorder();
    const preRt = new ContentLiveRuntime(legacyStub, preRec.handlers);
    preRt.setActiveSession('s1');
    preRt.tick();
    growingHeaders.push({ messageId: 'legacy-a2', role: 'assistant', createdAt: 3, complete: true });
    growingElements.push({ type: 'assistant', id: 'legacy-a2', flatIndex: 2, text: 'turn 2', createdAt: 3 });
    legacySignal = 101;
    preRt.tick();

    const preUpgradeWm = preRt.watermarkSnapshot().s1;
    assert.equal(preUpgradeWm.seq, 1);

    const jsonlStub = makeStubSource({
      has: () => true,
      changeSignal: () => 50,
      readIndex: () => jsonlHeaders,
      projectSession: () => jsonlElements,
      bodySignal: () => 'jsonl-sig',
    });
    const composite = new CompositeContentSource([jsonlStub, legacyStub]);

    // 1. Pre-upgrade v2 watermark (legacy diskSig, no sourceKey)
    const rec = recorder();
    const rt = new ContentLiveRuntime(composite, rec.handlers, {
      watermark: { s1: preUpgradeWm },
    });
    assert.equal(rt.requestSession('s1', 1), true);
    assert.equal(rec.full.length, 1);
    assert.equal(rec.full[0].seq, 0);
    assert.deepEqual(rec.full[0].messages.map(m => m.id), ['eu1', 'eu1:text:0']);
    assert.equal(rec.sync.length, 0);
    assert.equal(rec.patch.length, 0);
    assert.equal(rt.watermarkSnapshot().s1.sourceKey, '0');

    // 2. Even if diskSig happened to match jsonl, missing sourceKey must still force full (not sync)
    const preJsonlRt = new ContentLiveRuntime(jsonlStub, recorder().handlers);
    preJsonlRt.setActiveSession('s1');
    preJsonlRt.tick();
    const jsonlWmNoKey = { ...preJsonlRt.watermarkSnapshot().s1, seq: 1 };
    const recSameSig = recorder();
    const rtSameSig = new ContentLiveRuntime(composite, recSameSig.handlers, {
      watermark: { s1: jsonlWmNoKey },
    });
    assert.equal(rtSameSig.requestSession('s1', 1), true);
    assert.equal(recSameSig.full.length, 1);
    assert.equal(recSameSig.sync.length, 0);
    assert.equal(recSameSig.patch.length, 0);
    assert.equal(rtSameSig.watermarkSnapshot().s1.sourceKey, '0');
  });

  it('forces an authoritative full reset when the session index shrinks (deleted/pruned steps)', () => {
    let signal = 1;
    let headers: MessageHeader[] = [
      { messageId: 'm1', role: 'human', createdAt: 1, complete: true },
      { messageId: 'm2', role: 'assistant', createdAt: 2, complete: true },
      { messageId: 'm3', role: 'assistant', createdAt: 3, complete: true },
    ];
    let elements: ChatElement[] = [
      { type: 'human', id: 'm1', flatIndex: 0, text: 'hi', mentions: [] },
      { type: 'assistant', id: 'm2', flatIndex: 1, text: 'one' },
      { type: 'assistant', id: 'm3', flatIndex: 2, text: 'two' },
    ];
    const stub = makeStubSource({
      has: () => true,
      changeSignal: () => signal,
      readIndex: () => headers,
      projectSession: () => elements,
      bodySignal: () => `${headers.length}`,
    });
    const rec = recorder();
    const rt = new ContentLiveRuntime(stub, rec.handlers);
    rt.setActiveSession('s1');
    rt.tick();
    assert.equal(rec.full.length, 1);
    assert.deepEqual(rec.full[0].messages.map(m => m.id), ['m1', 'm2', 'm3']);

    // Hub prunes m3: index shrinks to 2 elements. Must send authoritative onSessionFull, not append/patch!
    headers = headers.slice(0, 2);
    elements = elements.slice(0, 2);
    signal = 2;
    rt.tick();
    assert.equal(rec.full.length, 2);
    assert.equal(rec.full[1].seq, 0);
    assert.deepEqual(rec.full[1].messages.map(m => m.id), ['m1', 'm2']);
  });

  it('propagates hasMore and earlierUnavailable meta on onSessionFull across sourceKey transitions', () => {
    let sourceKey = 'partial:200';
    let hasEarlier = true;
    let unavailable: 'too_large' | undefined;
    let signal = 1;
    const headers: MessageHeader[] = [{ messageId: 'm200', role: 'human', createdAt: 1, complete: true }];
    const elements: ChatElement[] = [{ type: 'human', id: 'm200', flatIndex: 0, text: 'tail', mentions: [] }];
    const stub: ContentSource = {
      ...makeStubSource({
        has: () => true,
        changeSignal: () => signal,
        readIndex: () => headers,
        projectSession: () => elements,
        bodySignal: () => `${sourceKey}:${headers.length}`,
      }),
      sessionSourceKey: () => sourceKey,
      hasEarlierHistory: () => hasEarlier,
      earlierUnavailableReason: () => unavailable,
    };
    const fullCalls: Array<{ hasMore?: boolean; earlierUnavailable?: 'too_large' }> = [];
    const rt = new ContentLiveRuntime(stub, {
      onIndex() {},
      onSessionFull(_sessionId, _messages, _ide, _seq, meta) {
        fullCalls.push({ hasMore: meta?.hasMore, earlierUnavailable: meta?.earlierUnavailable });
      },
      onSessionAppend() {},
    });

    rt.setActiveSession('s1');
    rt.tick();
    assert.deepEqual(fullCalls, [{ hasMore: true, earlierUnavailable: undefined }]);

    // Backfill hits cap -> sourceKey flips -> authoritative full with earlierUnavailable.
    sourceKey = 'partial-cap:200';
    hasEarlier = false;
    unavailable = 'too_large';
    signal = 2;
    rt.tick();
    assert.deepEqual(fullCalls[1], { hasMore: false, earlierUnavailable: 'too_large' });

    // Full history loaded -> sourceKey flips -> authoritative full without hasMore or cap.
    sourceKey = 'full';
    unavailable = undefined;
    signal = 3;
    rt.tick();
    assert.deepEqual(fullCalls[2], { hasMore: undefined, earlierUnavailable: undefined });
  });
});
