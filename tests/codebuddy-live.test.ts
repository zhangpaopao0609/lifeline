import type { CdpClient } from '../packages/agent/src/cdp/client.js';
import type { CodeBuddyLiveDump } from '../packages/agent/src/drivers/codebuddy/live.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { CODEBUDDY_TITLE_SUFFIXES, parseCdpTitle, pickWorkbenchTarget } from '../packages/agent/src/cdp/bridge.js';
import { CodeBuddyExecutor } from '../packages/agent/src/drivers/codebuddy/executor.js';
import {
  codebuddyClickExpression,
  CodeBuddyExtractor,
  dumpCodeBuddyLive,
  isNamedCodingCopilotTargetUrl,
  isUnnamedCodingCopilotTargetUrl,
  pickCodingCopilotTarget,
} from '../packages/agent/src/drivers/codebuddy/extractor.js';
import {

  mapCodeBuddyLive,
} from '../packages/agent/src/drivers/codebuddy/live.js';

const ROOT = dirname(fileURLToPath(import.meta.url));

function fixtureDump(): CodeBuddyLiveDump {
  return {
    inputAvailable: true,
    agentStatus: 'idle',
    agentActivityText: null,
    chatTabs: [{ id: 'sess-1', title: 'Demo tab', isActive: true }],
    activeComposerId: 'sess-1',
    pendingApprovals: [
      {
        id: 'appr-1',
        selectorPath: '.execute-command-compact__btn--allow',
        description: 'Run command',
      },
    ],
    liveActions: {},
    mode: { current: 'Craft', available: [{ id: 'craft', label: 'Craft', icon: '' }] },
    model: { current: 'Auto', currentId: 'auto' },
  };
}

describe('mapCodeBuddyLive', () => {
  it('maps a fixture dump with one approval, idle status, and one tab', () => {
    const state = mapCodeBuddyLive(fixtureDump());
    assert.equal(state.pendingApprovals?.length, 1);
    assert.equal(state.agentStatus, 'idle');
    assert.equal(state.chatTabs?.length, 1);
    assert.equal(state.chatTabs?.[0]?.title, 'Demo tab');
    assert.equal(state.chatTabs?.[0]?.isActive, true);
    assert.equal(state.inputAvailable, true);
    assert.ok(!('messages' in state) || (state.messages?.length ?? 0) === 0);
  });

  it('maps a running tab to status generating (web 会话列表按行画 loading)', () => {
    const dump = fixtureDump();
    dump.chatTabs = [
      { id: 'sess-run', title: 'Running tab', isActive: false, running: true },
      { id: 'sess-idle', title: 'Idle tab', isActive: false },
      { id: 'sess-active', title: 'Active tab', isActive: true },
    ];
    const state = mapCodeBuddyLive(dump);
    assert.equal(state.chatTabs?.[0]?.status, 'generating');
    assert.equal(state.chatTabs?.[1]?.status, 'idle');
    assert.equal(state.chatTabs?.[2]?.status, 'active');
  });

  it('maps a tab waiting for confirmation to waiting_approval, 且问号优先于转圈', () => {
    const dump = fixtureDump();
    dump.chatTabs = [
      { id: 'sess-ask', title: 'Needs approval', isActive: false, needsAttention: true },
      { id: 'sess-both', title: 'Running + asking', isActive: true, running: true, needsAttention: true },
    ];
    const state = mapCodeBuddyLive(dump);
    assert.equal(state.chatTabs?.[0]?.status, 'waiting_approval');
    assert.equal(state.chatTabs?.[1]?.status, 'waiting_approval');
  });

  it('maps a tab that finished with unread results to status unread, 且不盖转圈/问号', () => {
    const dump = fixtureDump();
    dump.chatTabs = [
      { id: 'sess-done', title: 'Done tab', isActive: false, unread: true },
      { id: 'sess-run-unread', title: 'Running tab', isActive: false, running: true, unread: true },
      { id: 'sess-ask-unread', title: 'Asking tab', isActive: false, needsAttention: true, unread: true },
    ];
    const state = mapCodeBuddyLive(dump);
    assert.equal(state.chatTabs?.[0]?.status, 'unread');
    assert.equal(state.chatTabs?.[1]?.status, 'generating');
    assert.equal(state.chatTabs?.[2]?.status, 'waiting_approval');
  });

  it('keeps every action of a transcript tool menu instead of collapsing it to one', () => {
    const dump = fixtureDump();
    dump.pendingApprovals = [
      {
        id: 'tool:rm -f /tmp/cb.txt',
        selectorPath: 's-run',
        description: 'rm -f /tmp/cb.txt',
        actions: [
          { label: 'Run', type: 'approve', selectorPath: 's-run' },
          { label: 'Skip', type: 'reject', selectorPath: 's-skip' },
          { label: 'Reject', type: 'reject', selectorPath: 's-reject' },
        ],
      },
    ];
    const state = mapCodeBuddyLive(dump);
    assert.equal(state.pendingApprovals?.length, 1);
    const approval = state.pendingApprovals?.[0];
    assert.equal(approval?.description, 'rm -f /tmp/cb.txt');
    assert.deepEqual(approval?.actions.map(a => a.type), ['approve', 'reject', 'reject']);
    assert.deepEqual(approval?.actions.map(a => a.label), ['Run', 'Skip', 'Reject']);
    assert.deepEqual(approval?.actions.map(a => a.selectorPath), ['s-run', 's-skip', 's-reject']);
  });

  it('maps a 拒绝/Deny button as reject when selectorPath has no deny/reject substring', () => {
    const dump = fixtureDump();
    dump.pendingApprovals = [
      {
        id: 'appr-deny',
        selectorPath: '.card-buttons > button:nth-of-type(2)',
        description: '拒绝',
      },
      {
        id: 'appr-deny-en',
        selectorPath: '.checkpoint-confirm-dialog > button:nth-of-type(1)',
        description: 'Deny',
      },
    ];
    assert.doesNotMatch(dump.pendingApprovals[0].selectorPath, /deny|reject/i);
    assert.doesNotMatch(dump.pendingApprovals[1].selectorPath, /deny|reject/i);

    const state = mapCodeBuddyLive(dump);
    for (const approval of state.pendingApprovals ?? []) {
      const action = approval.actions[0];
      assert.equal(action?.type, 'reject');
      assert.equal(action?.label, 'Deny');
    }
  });
});

describe('CodeBuddy live selectors', () => {
  it('does not scrape the message timeline or reuse Cursor composer-bar', () => {
    const live = readFileSync(join(ROOT, '../packages/agent/src/drivers/codebuddy/live.ts'), 'utf8');
    const extractor = readFileSync(join(ROOT, '../packages/agent/src/drivers/codebuddy/extractor.ts'), 'utf8');
    const combined = `${live}\n${extractor}`;
    assert.doesNotMatch(combined, /composer-bar/);
    assert.doesNotMatch(combined, /data-flat-index/);
    assert.match(combined, /execute-command-compact__btn--allow/);
    assert.match(combined, /execute-command-compact__btn--deny/);
    // Verified live: the pending shell-command decision is rendered in the
    // transcript card's bottom menu, not in `.card-buttons`.
    assert.match(combined, /\.tool-menu \.menu-item/);
    assert.match(combined, /roots-confirm-card__actions/);
    assert.match(combined, /checkpoint-confirm-dialog/);
    assert.match(combined, /high-credit-approval-floating-module_confirm/);
  });
});

/**
 * Markup captured from CodeBuddy CN 2026-09 (CDP 9223) while a `rm` command
 * was waiting for a decision. `.card-buttons` is present but empty; the
 * Run/Skip/Reject items live in `.card-bottom > .tool-menu`.
 */
const PENDING_TOOL_MENU_HTML = `
  <div class="session-tab session-tab-active" data-session-tab-id="sess-1" aria-selected="true">
    <span class="session-tab-name">Demo tab</span>
  </div>
  <div class="chat-input-module_container">
    <div data-slate-editor="true"></div>
  </div>
  <div class="message-timeline-module_assistantMessageContent_lkN3o">
    <div class="assistant-message-tools">
      <div class="assistant-message-tool-container">
        <div class="assistant-message-tool execute-command">
          <div class="tool-inner border tool-status-pending">
            <div class="card-header click-header">
              <div class="card-header-top">
                <div class="left">
                  <span class="command-text-expanded">rm -f /tmp/cb.txt</span>
                </div>
              </div>
              <div class="card-buttons"></div>
            </div>
            <div class="card-content"><span class="content"></span></div>
            <div class="card-bottom">
              <div class="tool-menu">
                <div class="menu-title menu-title-danger">
                  <span class="menu-title-warn-icon"></span>
                  <span class="menu-title-danger-text">Contains dangerous command, run anyway?</span>
                  <span class="menu-title-settings">
                    <span class="command-text">STALE COMMAND FROM A PREVIOUS CARD</span>
                  </span>
                </div>
                <div class="menu-content">
                  <div class="menu-item">Run</div>
                  <div class="menu-item">Skip</div>
                  <div class="menu-item">Reject</div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
`;

describe('parseCdpTitle suffixes', () => {
  it('strips CodeBuddy and VS Code suffixes by default and supports custom suffix overrides', () => {
    assert.equal(parseCdpTitle('demo-repo - CodeBuddy'), 'demo-repo');
    assert.equal(parseCdpTitle('demo-repo - CodeBuddy CN'), 'demo-repo');
    assert.equal(parseCdpTitle('demo-repo — Visual Studio Code'), 'demo-repo');
    assert.equal(parseCdpTitle('demo-repo - CustomIDE', [' - CustomIDE']), 'demo-repo');
  });

  it('strips CodeBuddy product suffixes when they are injected', () => {
    const suffixes = [' - CodeBuddy', ' - CodeBuddy CN'];
    assert.equal(parseCdpTitle('demo-repo - CodeBuddy', suffixes), 'demo-repo');
    assert.equal(parseCdpTitle('demo-repo - CodeBuddy CN', suffixes), 'demo-repo');
  });

  // Measured 2026-11-13: the Insiders workbench window title is
  // `CodeBuddy CN Insiders`. Without its own suffix, ` - CodeBuddy CN` would not
  // match (the title does not end with it) and the folder name would keep the
  // product name attached.
  it('strips the Insiders suffix with the real suffix list', () => {
    assert.equal(parseCdpTitle('demo-repo - CodeBuddy CN Insiders', CODEBUDDY_TITLE_SUFFIXES), 'demo-repo');
    assert.equal(parseCdpTitle('demo-repo - CodeBuddy CN', CODEBUDDY_TITLE_SUFFIXES), 'demo-repo');
  });
});

describe('workbench windows exclude webviews', () => {
  it('does not treat a coding-copilot iframe as a window', () => {
    const target = pickWorkbenchTarget([
      {
        id: 'iframe',
        type: 'iframe',
        title: 'coding-copilot',
        url: 'vscode-webview://hash/coding-copilot',
        webSocketDebuggerUrl: 'ws://iframe',
      },
      {
        id: 'page',
        type: 'page',
        title: 'demo-repo - CodeBuddy',
        url: 'vscode-file://vscode-app/Applications/CodeBuddy CN.app/workbench.html',
        webSocketDebuggerUrl: 'ws://page',
      },
    ]);
    assert.equal(target?.id, 'page');
  });
});

function withDom<T>(html: string, fn: () => T): T {
  const dom = new JSDOM(html);
  const documentDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: dom.window.document,
  });
  try {
    return fn();
  }
  finally {
    if (documentDescriptor) {
      Object.defineProperty(globalThis, 'document', documentDescriptor);
    }
    else {
      delete (globalThis as { document?: unknown }).document;
    }
  }
}

describe('dumpCodeBuddyLive', () => {
  it('dumps one approval, one tab, and no messages', () => {
    const dump = withDom(
      `
      <div class="session-tab session-tab-active" data-session-tab-id="sess-1" aria-selected="true">
        <span class="session-tab-name">Demo tab</span>
      </div>
      <div class="chat-input-module_container">
        <div data-slate-editor="true"></div>
      </div>
      <button class="execute-command-compact__btn--allow">Allow</button>
      `,
      () => dumpCodeBuddyLive(),
    );
    assert.ok(dump);
    assert.equal(dump.pendingApprovals.length, 1);
    assert.equal(dump.agentStatus, 'waiting_approval');
    assert.equal(dump.chatTabs.length, 1);
    assert.equal(dump.chatTabs[0].title, 'Demo tab');
    assert.equal(dump.inputAvailable, true);
    assert.equal('messages' in dump, false);
  });

  it('reads the unread dot on a session tab (agent-state-dot) without confusing it with the spinner', () => {
    // 2026-09-16 live check (CodeBuddy CN): an unread finished session tab has
    // `<span class="agent-state-indicator agent-state-dot"><span class="agent-state-dot" aria-label="Unread">`.
    const dump = withDom(
      `
      <div class="session-tab" data-session-tab-id="sess-done">
        <span class="agent-state-indicator agent-state-dot">
          <span class="agent-state-dot" aria-label="Unread"></span>
        </span>
        <span class="session-tab-name">Done tab</span>
      </div>
      <div class="session-tab session-tab-active" data-session-tab-id="sess-run" aria-selected="true">
        <span class="agent-state-indicator agent-state-spinner">
          <svg aria-label="Running"></svg>
        </span>
        <span class="session-tab-name">Running tab</span>
      </div>
      `,
      () => dumpCodeBuddyLive(),
    );
    assert.ok(dump);
    assert.equal(dump.chatTabs.length, 2);
    assert.equal(dump.chatTabs[0].unread, true);
    assert.equal(dump.chatTabs[0].running, false);
    assert.equal(dump.chatTabs[1].running, true);
    assert.equal(dump.chatTabs[1].unread, false);
    // Live "generating" criterion = the current session tab is spinning (2026-09-18 probe: the old
    // `[class*="stop"]` lookup for the composer stop button never hit → always reported idle while generating)
    assert.equal(dump.agentStatus, 'generating');
  });

  // Measured 2026-11-13 on CodeBuddy CN Insiders 1.122.1: the panel renders
  // `.cb-tab-strip__tab` (with `cb-tab-strip__name-text` and the
  // `cb-tab-strip__tab--active` modifier) instead of `.session-tab`. Reading only
  // the old name yields zero tabs, and the console then says "暂无会话" with the
  // whole disk index filled — the exact symptom this case pins.
  it('reads the 1.122 tab strip (cb-tab-strip__tab)', () => {
    const dump = withDom(
      `
      <div class="cb-tab-strip__tab cb-tab-strip__tab--active" role="tab" aria-selected="true"
           data-session-tab-id="eedc909d-4b22-47dc-bbb0-d924d328244e">
        <span class="cb-tab-strip__leading"></span>
        <span class="cb-tab-strip__name"><span class="cb-tab-strip__name-text">新建 lifeline 测试会话</span></span>
        <button class="cb-tab-strip__close"></button>
      </div>
      <div class="chat-input-module_container"><div data-slate-editor="true"></div></div>
      `,
      () => dumpCodeBuddyLive(),
    );
    assert.ok(dump);
    assert.equal(dump.chatTabs.length, 1);
    assert.equal(dump.chatTabs[0].id, 'eedc909d-4b22-47dc-bbb0-d924d328244e');
    assert.equal(dump.chatTabs[0].title, '新建 lifeline 测试会话');
    assert.equal(dump.chatTabs[0].isActive, true);
  });

  it('keeps the 4.x Craft/Ask list and maps 5.0 localized labels to canonical modes', () => {
    const fourX = withDom(
      '<button class="mode-selector-module_modeButton_x">Craft</button>',
      () => dumpCodeBuddyLive(),
    );
    assert.ok(fourX);
    assert.equal(fourX.mode.current, 'Craft');
    assert.deepEqual(
      JSON.parse(JSON.stringify(fourX.mode.available.map(m => [m.id, m.label]))),
      [['craft', 'Craft'], ['ask', 'Ask']],
    );

    const fiveZh = withDom(
      `<div class="chat-body-slot" data-chat-slot-active="true">
        <button class="mode-selector-module_modeButton_x">标准</button>
      </div>`,
      () => dumpCodeBuddyLive(),
    );
    assert.ok(fiveZh);
    assert.equal(fiveZh.mode.current, 'Standard');
    assert.deepEqual(
      JSON.parse(JSON.stringify(fiveZh.mode.available.map(m => [m.id, m.label]))),
      [['craft', 'Standard'], ['plan', 'Plan'], ['ask', 'Ask'], ['ptc', 'PTC']],
    );
  });

  it('recognizes 5.0 AgentStateIndicator classes and aria-labels on cb-tab-strip__tab', () => {
    const dump = withDom(
      `
      <div class="cb-tab-strip__tab cb-tab-strip__tab--active" data-session-tab-id="t-running" aria-selected="true">
        <span class="cb-tab-strip__leading"><span class="agent-state-indicator agent-state-running"></span></span>
        <span class="cb-tab-strip__name-text">Running</span>
      </div>
      <div class="cb-tab-strip__tab" data-session-tab-id="t-preparing">
        <span class="cb-tab-strip__leading"><span class="agent-state-indicator agent-state-preparing"></span></span>
        <span class="cb-tab-strip__name-text">Preparing</span>
      </div>
      <div class="cb-tab-strip__tab" data-session-tab-id="t-summarizing">
        <span class="cb-tab-strip__leading"><span class="agent-state-indicator agent-state-summarizing"></span></span>
        <span class="cb-tab-strip__name-text">Summarizing</span>
      </div>
      <div class="cb-tab-strip__tab" data-session-tab-id="t-cancelling">
        <span class="cb-tab-strip__leading"><span class="agent-state-indicator agent-state-cancelling"></span></span>
        <span class="cb-tab-strip__name-text">Cancelling</span>
      </div>
      <div class="cb-tab-strip__tab" data-session-tab-id="t-bg">
        <span class="cb-tab-strip__leading"><span class="agent-state-indicator agent-state-waiting_background_agents"></span></span>
        <span class="cb-tab-strip__name-text">Waiting BG</span>
      </div>
      <div class="cb-tab-strip__tab" data-session-tab-id="t-aria-run">
        <span class="cb-tab-strip__leading"><span class="agent-state-indicator"><svg aria-label="Running"></svg></span></span>
        <span class="cb-tab-strip__name-text">Aria Running</span>
      </div>
      <div class="cb-tab-strip__tab" data-session-tab-id="t-wait-input">
        <span class="cb-tab-strip__leading"><span class="agent-state-indicator agent-state-waiting_user_input"></span></span>
        <span class="cb-tab-strip__name-text">Waiting Input</span>
      </div>
      <div class="cb-tab-strip__tab" data-session-tab-id="t-aria-wait">
        <span class="cb-tab-strip__leading"><span class="agent-state-indicator"><svg aria-label="Waiting for confirmation"></svg></span></span>
        <span class="cb-tab-strip__name-text">Aria Waiting</span>
      </div>
      <div class="cb-tab-strip__tab" data-session-tab-id="t-dot">
        <span class="cb-tab-strip__leading"><span class="agent-state-indicator agent-state-dot"></span></span>
        <span class="cb-tab-strip__name-text">Unread</span>
      </div>
      <div class="cb-tab-strip__tab" data-session-tab-id="t-error">
        <span class="cb-tab-strip__leading"><span class="agent-state-indicator agent-state-error"></span></span>
        <span class="cb-tab-strip__name-text">Error</span>
      </div>
      <div class="cb-tab-strip__tab" data-session-tab-id="t-empty">
        <span class="cb-tab-strip__leading"></span>
        <span class="cb-tab-strip__name-text">Empty</span>
      </div>
      `,
      () => dumpCodeBuddyLive(),
    );
    assert.ok(dump);
    assert.equal(dump.chatTabs.length, 11);
    const byId = new Map(dump.chatTabs.map(t => [t.id, t]));
    for (const id of ['t-running', 't-preparing', 't-summarizing', 't-cancelling', 't-bg', 't-aria-run']) {
      const tab = byId.get(id);
      assert.equal(tab?.running, true, `${id} should be running`);
      assert.equal(tab?.needsAttention, false, `${id} should not need attention`);
      assert.equal(tab?.unread, false, `${id} should not be unread`);
    }
    for (const id of ['t-wait-input', 't-aria-wait']) {
      const tab = byId.get(id);
      assert.equal(tab?.needsAttention, true, `${id} should need attention`);
      assert.equal(tab?.running, false, `${id} should not be running`);
      assert.equal(tab?.unread, false, `${id} should not be unread`);
    }
    assert.equal(byId.get('t-dot')?.unread, true);
    assert.equal(byId.get('t-dot')?.running, false);
    assert.equal(byId.get('t-dot')?.needsAttention, false);
    for (const id of ['t-error', 't-empty']) {
      const tab = byId.get(id);
      assert.equal(tab?.unread, false, `${id} should not be unread`);
      assert.equal(tab?.running, false, `${id} should not be running`);
      assert.equal(tab?.needsAttention, false, `${id} should not need attention`);
    }
    assert.equal(dump.agentStatus, 'generating');
  });

  it('reads one approval with Run / Skip / Reject from the transcript tool menu', () => {
    const dump = withDom(PENDING_TOOL_MENU_HTML, () => dumpCodeBuddyLive());
    assert.ok(dump);
    assert.equal(dump.pendingApprovals.length, 1);
    assert.equal(dump.agentStatus, 'waiting_approval');

    const approval = dump.pendingApprovals[0];
    assert.equal(approval.description, 'rm -f /tmp/cb.txt');
    assert.deepEqual(
      approval.actions?.map(a => [a.label, a.type]),
      [['Run', 'approve'], ['Skip', 'reject'], ['Reject', 'reject']],
    );
    assert.match(approval.actions?.[0].selectorPath ?? '', /menu-item:nth-of-type\(1\)/);
    assert.match(approval.actions?.[2].selectorPath ?? '', /menu-item:nth-of-type\(3\)/);
  });

  it('reads a hook approval on a non-shell card, ignoring the menu title tooltip', () => {
    // HookApprovalMenu (write / delete / web_fetch / ... cards) renders the
    // same .tool-menu with Run / Skip / Reject and a per-tool title.
    const dump = withDom(
      `
      <div class="assistant-message-tool delete-files">
        <div class="tool-inner border tool-status-pending">
          <div class="card-header">
            <div class="card-header-top">
              <div class="left"><span class="delete-file-name">build/output.js</span></div>
            </div>
          </div>
          <div class="card-bottom">
            <div class="tool-menu">
              <div class="menu-title">Delete file?</div>
              <div class="menu-content">
                <div class="menu-item">Run</div>
                <div class="menu-item">Skip</div>
                <div class="menu-item">Reject</div>
              </div>
            </div>
          </div>
        </div>
      </div>
      `,
      () => dumpCodeBuddyLive(),
    );
    assert.ok(dump);
    assert.equal(dump.pendingApprovals.length, 1);
    assert.equal(dump.agentStatus, 'waiting_approval');
    assert.equal(dump.pendingApprovals[0].description, 'build/output.js');
    assert.deepEqual(
      dump.pendingApprovals[0].actions?.map(a => [a.label, a.type]),
      [['Run', 'approve'], ['Skip', 'reject'], ['Reject', 'reject']],
    );
  });

  it('does not turn "Run in Background" in .card-buttons into an approval', () => {
    const dump = withDom(
      `
      <div class="assistant-message-tool execute-command">
        <div class="tool-inner border">
          <div class="card-header click-header">
            <div class="card-buttons">
              <div class="command-control">
                <div class="button-container">
                  <div class="command-options">
                    <button class="codebuddy-button vscode-tertiary small">Run in Background</button>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
      `,
      () => dumpCodeBuddyLive(),
    );
    assert.ok(dump);
    assert.equal(dump.pendingApprovals.length, 0);
    assert.notEqual(dump.agentStatus, 'waiting_approval');
  });
});

describe('pickCodingCopilotTarget', () => {
  it('finds the coding-copilot iframe among workbench pages', () => {
    const hit = pickCodingCopilotTarget([
      { url: 'vscode-file://app/workbench.html', webSocketDebuggerUrl: 'ws://page', type: 'page' },
      { url: 'vscode-webview://hash/coding-copilot', webSocketDebuggerUrl: 'ws://panel', type: 'iframe' },
    ]);
    assert.equal(hit?.webSocketDebuggerUrl, 'ws://panel');
  });
});

describe('CodeBuddyExtractor', () => {
  it('reports extraction failures on the callback instead of throwing', async () => {
    const seen: Array<{ state: unknown; error: string | null | undefined }> = [];
    const extractor = new CodeBuddyExtractor((state, errorMessage) => {
      seen.push({ state, error: errorMessage });
    });
    const client = {
      isConnected: () => true,
      callFunctionWithTimeout: async () => {
        throw new Error('boom');
      },
    } as unknown as CdpClient;
    extractor.start(client, 20);
    await new Promise(r => setTimeout(r, 30));
    extractor.stop();
    assert.ok(seen.some(s => s.state === null && String(s.error).includes('boom')));
  });
});

describe('CodeBuddyExecutor clicks', () => {
  it('approve clicks via querySelector(path).click() inside the agent frame', async () => {
    let expr = '';
    const client = {
      isConnected: () => true,
      evaluate: async (expression: string) => {
        expr = expression;
        return { ok: true };
      },
    } as unknown as CdpClient;
    const exec = new CodeBuddyExecutor({ wait: async () => {} });
    exec.setClient(client);
    const result = await exec.clickApproval('c1', '.execute-command-compact__btn--allow');
    assert.equal(result.ok, true);
    assert.match(expr, /querySelector/);
    assert.match(expr, /\.click\(\)/);
    assert.match(expr, /active-frame/);
    assert.doesNotMatch(expr, /composer-bar/);
    assert.match(codebuddyClickExpression('.x'), /querySelector/);
  });

  it('single-question option → select-then-confirm; multi mode keeps the plain click', async () => {
    const seen: string[] = [];
    const client = {
      isConnected: () => true,
      evaluate: async (expression: string) => {
        seen.push(expression);
        return { ok: true };
      },
    } as unknown as CdpClient;
    const exec = new CodeBuddyExecutor({ wait: async () => {} });
    exec.setClient(client);

    const single = '[class*="question-floating-module_singleQuestion_"] [class*="question-floating-module_optionItem_"]:nth-of-type(2)';
    assert.equal((await exec.clickAction('c-single', single)).ok, true);
    // Two-phase expression, not the one-shot click.
    assert.match(seen[0], /single-confirm/);
    assert.match(seen[0], /question-floating-module_selected_/);
    assert.notEqual(seen[0], codebuddyClickExpression(single));

    const multi = '[class*="question-floating-module_questionBlock_"]:nth-of-type(2) [class*="question-floating-module_option_"]:nth-of-type(2)';
    assert.equal((await exec.clickAction('c-multi', multi)).ok, true);
    // Multi mode's option rows toggle: a second click would unselect. Must stay the plain click.
    assert.equal(seen[1], codebuddyClickExpression(multi));

    const cont = '[class*="question-floating-module_continueBtn_"]';
    assert.equal((await exec.clickAction('c-cont', cont)).ok, true);
    assert.equal(seen[2], codebuddyClickExpression(cont));
  });

  it('keeps ok:false when the click target is missing', async () => {
    const client = {
      isConnected: () => true,
      evaluate: async () => ({ ok: false, error: 'Element not found' }),
    } as unknown as CdpClient;
    const exec = new CodeBuddyExecutor({ wait: async () => {} });
    exec.setClient(client);
    const result = await exec.switchTab('c2', 'missing-tab');
    assert.equal(result.ok, false);
  });

  it('approveAll skips 拒绝 and Deny and clicks Allow', async () => {
    const { DENY_RE } = await import('../packages/agent/src/drivers/codebuddy/live.js');
    const clicks: string[] = [];
    const client = {
      isConnected: () => true,
      evaluate: async (expression: string) => {
        const skip = expression.match(/if \((\/(?:\\.|[^/])+\/)\.test\(t\)\) continue/);
        assert.ok(skip, 'approveAll must skip using an interpolated deny regex');
        const re = new Function(`return ${skip[1]}`)() as RegExp;
        assert.equal(re.source, DENY_RE.source, 'must reuse looksLikeDeny DENY_RE, not a third regex');
        for (const label of ['Allow', '拒绝', 'Deny', '取消']) {
          const t = label.toLowerCase();
          if (re.test(t))
            continue;
          clicks.push(label);
        }
        return clicks.length > 0 ? { ok: true } : { ok: false, error: 'No approve buttons' };
      },
    } as unknown as CdpClient;
    const exec = new CodeBuddyExecutor({ wait: async () => {} });
    exec.setClient(client);
    const result = await exec.approveAll('c-all');
    assert.equal(result.ok, true);
    assert.deepEqual(clicks, ['Allow']);
  });
});

describe('coding-copilot panel discovery', () => {
  const wsBase = 'ws://127.0.0.1:9226/devtools/page/';

  it('names the stable build by extension id', () => {
    const url = `${wsBase}ABC&extensionId=Tencent-Cloud.coding-copilot&platform=electron`;
    assert.equal(isNamedCodingCopilotTargetUrl(url), true);
    assert.equal(isUnnamedCodingCopilotTargetUrl(url), false);
  });

  it('recognises Insiders, whose extensionId is empty, only through the unnamed shape', () => {
    // Measured on CodeBuddy CN Insiders: the chat webview ships
    // `...&swVersion=5&extensionId=&platform=electron...`, so a
    // `includes('coding-copilot')` filter finds nothing and the slot never
    // attaches (console: window visible, no session, no send target).
    const url = 'vscode-webview://0gkp486oo8gbe17i3o0akj9/index.html?id=2de2f7f8&swVersion=5&extensionId=&platform=electron';
    assert.equal(isNamedCodingCopilotTargetUrl(url), false);
    assert.equal(isUnnamedCodingCopilotTargetUrl(url), true);
  });

  it('rejects the companion overlay webview and the workbench page', () => {
    const overlay = 'vscode-webview://0ekheo1nhrssrgm4u5cj10prs/index.html?id=636fae7d&swVersion=5&extensionId=CodeBuddy.overlay&platform=electron';
    assert.equal(isUnnamedCodingCopilotTargetUrl(overlay), false);
    assert.equal(isUnnamedCodingCopilotTargetUrl('vscode-file://vscode-app/c:/Programs/CodeBuddy CN/resources/app/out/vs/code/electron-main/main.js'), false);
  });

  it('picks the Insiders panel through the shared picker', () => {
    const targets = [
      { id: 'page1', url: 'vscode-file://vscode-app/index.html', webSocketDebuggerUrl: 'ws://127.0.0.1:9226/devtools/page/page1', title: 'CodeBuddy CN Insiders' },
      { id: 'overlay', url: 'vscode-webview://x/index.html?extensionId=CodeBuddy.overlay', webSocketDebuggerUrl: 'ws://127.0.0.1:9226/devtools/page/overlay' },
      { id: 'panel', url: 'vscode-webview://y/index.html?swVersion=5&extensionId=', webSocketDebuggerUrl: 'ws://127.0.0.1:9226/devtools/page/panel', parentId: 'page1' },
    ];
    assert.equal(pickCodingCopilotTarget(targets, { workbenchId: 'page1', requireUnique: true })?.id, 'panel');
  });

  it('never lets an unnamed webview displace a named panel (macOS / other extensions)', () => {
    // A named coding-copilot panel plus an unrelated extension webview that also
    // lacks the overlay id: the named one must still win, or macOS slots would
    // bind to the wrong webview.
    const targets = [
      { id: 'page1', url: 'vscode-file://vscode-app/index.html', webSocketDebuggerUrl: 'ws://127.0.0.1:9223/devtools/page/page1', title: 'CodeBuddy CN' },
      { id: 'other', url: 'vscode-webview://z/index.html?extensionId=Tencent-Cloud.something-else', webSocketDebuggerUrl: 'ws://127.0.0.1:9223/devtools/page/other' },
      { id: 'copilot', url: 'vscode-webview://w/index.html?extensionId=Tencent-Cloud.coding-copilot', webSocketDebuggerUrl: 'ws://127.0.0.1:9223/devtools/page/copilot', parentId: 'page1' },
    ];
    assert.equal(pickCodingCopilotTarget(targets, { workbenchId: 'page1', requireUnique: true })?.id, 'copilot');
  });

  it('falls back to the unnamed shape only when nothing is named', () => {
    const targets = [
      { id: 'page1', url: 'vscode-file://vscode-app/index.html', webSocketDebuggerUrl: 'ws://127.0.0.1:9226/devtools/page/page1', title: 'CodeBuddy CN Insiders' },
      { id: 'other', url: 'vscode-webview://z/index.html?extensionId=Tencent-Cloud.something-else', webSocketDebuggerUrl: 'ws://127.0.0.1:9226/devtools/page/other' },
      { id: 'panel', url: 'vscode-webview://y/index.html?swVersion=5&extensionId=', webSocketDebuggerUrl: 'ws://127.0.0.1:9226/devtools/page/panel', parentId: 'page1' },
    ];
    assert.equal(pickCodingCopilotTarget(targets, { workbenchId: 'page1', requireUnique: true })?.id, 'panel');
  });

  it('requires empty extensionId= for unnamed targets and ignores third-party extension webviews without parentId', () => {
    assert.equal(
      isUnnamedCodingCopilotTargetUrl('vscode-webview://z/index.html?extensionId=ThirdParty.markdown-preview&platform=electron'),
      false,
    );
    assert.equal(
      isUnnamedCodingCopilotTargetUrl('vscode-webview://z/index.html?swVersion=5'),
      false,
    );
    assert.equal(
      isUnnamedCodingCopilotTargetUrl('vscode-webview://y/index.html?swVersion=5&extensionId='),
      true,
    );
    assert.equal(
      isUnnamedCodingCopilotTargetUrl('vscode-webview://y/index.html?extensionId=&platform=electron'),
      true,
    );

    const targets = [
      {
        id: 'third-party',
        url: 'vscode-webview://z/index.html?extensionId=ThirdParty.markdown-preview&platform=electron',
        webSocketDebuggerUrl: 'ws://127.0.0.1:9226/devtools/page/third-party',
      },
      {
        id: 'native-chat',
        url: 'vscode-webview://y/index.html?swVersion=5&extensionId=',
        webSocketDebuggerUrl: 'ws://127.0.0.1:9226/devtools/page/native-chat',
      },
    ];
    assert.equal(pickCodingCopilotTarget(targets)?.id, 'native-chat');
  });
});

describe('5.0 keep-alive slots and split groups', () => {
  it('dumpCodeBuddyLive runs cleanly when serialized via fn.toString() into an isolated JSDOM window', () => {
    const html = `
      <div class="session-tab" data-session-tab-id="old-4x">
        <span class="session-tab-name">Old 4.x</span>
      </div>
      <div class="cb-tab-strip__tab cb-tab-strip__tab--active" data-session-tab-id="active-5x" aria-selected="true">
        <span class="cb-tab-strip__name-text">Active 5.x</span>
      </div>
      <div class="chat-body-slot chat-body-slot--hidden" data-chat-slot-active="false" inert aria-hidden="true" style="visibility: hidden">
        <div class="chat-input-module_container"><div data-slate-editor="true"></div></div>
        <button class="execute-command-compact__btn--allow">Allow Hidden</button>
        <button class="mode-selector-module_modeButton_1">Plan</button>
        <button class="model-select-module_trigger_1">HiddenModel</button>
      </div>
      <div class="chat-body-slot" data-chat-slot-active="true">
        <div class="chat-input-module_container"><div data-slate-editor="true"></div></div>
        <div class="assistant-message-tool execute-command">
          <div class="card-header"><span class="command-text">echo ok</span></div>
          <div class="tool-menu">
            <div class="menu-content">
              <div class="menu-item">Run</div>
              <div class="menu-item">Reject</div>
            </div>
          </div>
        </div>
        <button class="mode-selector-module_modeButton_1">Standard</button>
        <button class="model-select-module_trigger_1">GLM-5</button>
      </div>
    `;
    const dom = new JSDOM(html, { runScripts: 'outside-only' });
    // Mirror CdpClient.callFunctionWithTimeout's __name shim for tsx/esbuild keepNames.
    const shim = 'var __name = function(fn, _n){ return fn; };';
    const dump = dom.window.eval(`${shim}(${dumpCodeBuddyLive.toString()})()`) as CodeBuddyLiveDump | null;
    assert.ok(dump, 'dumpCodeBuddyLive must run standalone via fn.toString()');
    assert.equal(dump.activeComposerId, 'active-5x');
    assert.equal(dump.pendingApprovals.length, 1);
    assert.equal(dump.pendingApprovals[0].description, 'echo ok');
    assert.equal(dump.mode.current, 'Standard');
    assert.deepEqual(
      JSON.parse(JSON.stringify(dump.mode.available.map(m => [m.id, m.label]))),
      [['craft', 'Standard'], ['plan', 'Plan'], ['ask', 'Ask'], ['ptc', 'PTC']],
    );
    assert.equal(dump.model.current, 'GLM-5');
  });

  it('scopes active tab, approvals, mode, model, and escaped selectorPath to the focused group active keep-alive slot', () => {
    const html = `
      <div class="chat-group chat-group--unfocused">
        <div class="cb-tab-strip__tab cb-tab-strip__tab--active" data-session-tab-id="unfocused-tab" aria-selected="true">
          <span class="cb-tab-strip__name-text">Unfocused</span>
        </div>
        <div class="chat-body-slot" data-chat-slot-active="true">
          <div class="chat-input-module_container"><div data-slate-editor="true"></div></div>
          <button class="execute-command-compact__btn--allow">Allow Unfocused</button>
          <button class="mode-selector-module_modeButton_x">Ask</button>
          <button class="model-select-module_trigger_x">OldModel</button>
        </div>
      </div>
      <div class="chat-group chat-group--focused">
        <div class="cb-tab-strip__tab" data-session-tab-id="hidden-tab">
          <span class="cb-tab-strip__name-text">Hidden Tab</span>
        </div>
        <div class="cb-tab-strip__tab cb-tab-strip__tab--active" data-session-tab-id="focused-tab" aria-selected="true">
          <span class="cb-tab-strip__name-text">Focused Tab</span>
        </div>
        <div class="chat-body-slot chat-body-slot--hidden" data-chat-slot-active="false" inert aria-hidden="true" style="visibility: hidden">
          <div class="chat-input-module_container"><div data-slate-editor="true"></div></div>
          <div class="assistant-message-tool execute-command">
            <div class="card-header"><span class="command-text">echo hidden</span></div>
            <div class="tool-menu">
              <div class="menu-content">
                <div class="menu-item">Run</div>
                <div class="menu-item">Reject</div>
              </div>
            </div>
          </div>
          <button class="mode-selector-module_modeButton_x">Plan</button>
          <button class="model-select-module_trigger_x">HiddenModel</button>
          <div class="exec-status-text">Running hidden</div>
          <div class="tool-call" data-tool-call-id="hidden-tc"><button>Run</button></div>
          <div class="question-floating-module_questionFloating_x">
            <div class="question-floating-module_singleQuestion_x">
              <div class="question-floating-module_questionText_x">Hidden Q</div>
              <div class="question-floating-module_optionItem_x">
                <span class="question-floating-module_optionLetter_x">A</span>
                <span class="question-floating-module_optionText_x">Opt</span>
              </div>
            </div>
          </div>
        </div>
        <div class="chat-body-slot" data-chat-slot-active="true">
          <div class="chat-input-module_container"><div data-slate-editor="true"></div></div>
          <div id="123-card:a.b" class="assistant-message-tool execute-command">
            <div class="card-header"><span class="command-text">ls -la</span></div>
            <div class="tool-menu">
              <div class="menu-content">
                <div class="menu-item" data-tab="2">Run</div>
                <div class="menu-item">Skip</div>
                <div class="menu-item">Reject</div>
              </div>
            </div>
          </div>
          <div class="tool-call" data-tool-call-id="active-tc"><button>Run</button></div>
          <button class="mode-selector-module_modeButton_x">Standard</button>
          <button class="model-select-module_trigger_x">GLM-5</button>
        </div>
      </div>
    `;
    const dom = new JSDOM(html, { runScripts: 'outside-only' });
    const dump = withDom(html, () => dumpCodeBuddyLive());
    assert.ok(dump);
    assert.deepEqual(dump.chatTabs.filter(t => t.isActive).map(t => t.id), ['focused-tab']);
    assert.equal(dump.activeComposerId, 'focused-tab');
    assert.equal(dump.mode.current, 'Standard');
    assert.equal(dump.model.current, 'GLM-5');
    assert.equal(dump.agentActivityText, null);
    assert.equal(dump.questionnaire, null);
    assert.deepEqual(Object.keys(dump.liveActions), ['active-tc']);
    assert.equal(dump.pendingApprovals.length, 1);
    assert.equal(dump.pendingApprovals[0].description, 'ls -la');

    const selectorPath = dump.pendingApprovals[0].actions![0].selectorPath;
    const expectedBtn = dom.window.document.querySelector('[data-tab="2"]');
    const resolvedBtn = dom.window.document.querySelector(selectorPath);
    assert.ok(expectedBtn);
    assert.equal(resolvedBtn, expectedBtn, 'selectorPath must resolve strictly to Tab 2 Run item');
  });

  it('setMode, setModel, getModelOptions, and approveAll click the active slot while reading portals from root', async () => {
    const dom = new JSDOM(`
      <div class="chat-body-slot chat-body-slot--hidden" data-chat-slot-active="false" inert aria-hidden="true" style="visibility: hidden">
        <button id="m1-mode" class="mode-selector-module_modeButton_x">Plan</button>
        <button id="m1-model" class="model-select-module_trigger_x">HiddenModel</button>
        <div class="assistant-message-tool">
          <div class="tool-menu"><div class="menu-item" id="hidden-run">Run</div></div>
        </div>
        <button id="hidden-allow" class="execute-command-compact__btn--allow">Allow</button>
      </div>
      <div class="chat-body-slot" data-chat-slot-active="true">
        <button id="m2-mode" class="mode-selector-module_modeButton_x">Craft</button>
        <button id="m2-model" class="model-select-module_trigger_x">GLM-5</button>
        <div class="assistant-message-tool">
          <div class="tool-menu"><div class="menu-item" id="active-run">Run</div></div>
        </div>
      </div>
      <div class="portal">
        <div id="portal-mode" class="mode-selector-dropdown-module_item_x">Ask</div>
        <div id="portal-mode-standard" class="mode-selector-dropdown-module_item_x">Standard</div>
        <div id="portal-model-1" class="model-select-module_modelItem_x">
          <span class="model-select-module_modelName_x">GLM-5</span>
        </div>
        <div id="portal-model-2" class="model-select-module_modelItem_x">
          <span class="model-select-module_modelName_x">DeepSeek-R1</span>
        </div>
      </div>
    `, { runScripts: 'outside-only' });

    const counts: Record<string, number> = {
      'm1-mode': 0,
      'm2-mode': 0,
      'm1-model': 0,
      'm2-model': 0,
      'portal-mode': 0,
      'portal-mode-standard': 0,
      'portal-model-2': 0,
      'hidden-run': 0,
      'hidden-allow': 0,
      'active-run': 0,
    };
    for (const id of Object.keys(counts)) {
      dom.window.document.getElementById(id)?.addEventListener('click', () => {
        counts[id] += 1;
      });
    }

    const client = {
      isConnected: () => true,
      evaluate: async (expr: string) => dom.window.eval(expr),
    } as unknown as CdpClient;
    const exec = new CodeBuddyExecutor({ wait: async () => {} });
    exec.setClient(client);

    const modeRes = await exec.setMode('cmd-mode', 'Ask');
    assert.equal(modeRes.ok, true);
    assert.equal(counts['m1-mode'], 0);
    assert.equal(counts['m2-mode'], 1);
    assert.equal(counts['portal-mode'], 1);

    // 5.0 keeps the `craft` id but labels the row Standard.
    const craftRes = await exec.setMode('cmd-mode-5', 'craft');
    assert.equal(craftRes.ok, true);
    assert.equal(counts['m2-mode'], 2);
    assert.equal(counts['portal-mode-standard'], 1);
    assert.equal(counts['portal-mode'], 1);

    const modelRes = await exec.setModel('cmd-model', 'DeepSeek-R1');
    assert.equal(modelRes.ok, true);
    assert.equal(counts['m1-model'], 0);
    assert.equal(counts['m2-model'], 1);
    assert.equal(counts['portal-model-2'], 1);

    const optsRes = await exec.getModelOptions('cmd-opts');
    assert.equal(optsRes.ok, true);
    assert.deepEqual(JSON.parse(JSON.stringify((optsRes.data as { options?: unknown }).options)), [
      { id: 'GLM-5', label: 'GLM-5' },
      { id: 'DeepSeek-R1', label: 'DeepSeek-R1' },
    ]);
    assert.equal(counts['m1-model'], 0);
    assert.equal(counts['m2-model'], 3, '1 from setModel + open + close');

    const approveRes = await exec.approveAll('cmd-approve');
    assert.equal(approveRes.ok, true);
    assert.equal(counts['hidden-run'], 0);
    assert.equal(counts['hidden-allow'], 0);
    assert.equal(counts['active-run'], 1);
  });

  it('reads canonical permission state from the active slot and hides it on older builds', () => {
    const full = withDom(`
      <div class="chat-body-slot chat-body-slot--hidden" data-chat-slot-active="false" inert>
        <button class="permission-selector-module_permissionButton_x">Default Permissions</button>
      </div>
      <div class="chat-body-slot" data-chat-slot-active="true">
        <button class="permission-selector-module_permissionButton_x permission-selector-module_permissionButtonDanger_x">
          <span class="permission-selector-module_currentLabel_x">Full Access</span>
          <span class="permission-selector-module_badge_x">Beta</span>
        </button>
      </div>
    `, () => dumpCodeBuddyLive());
    assert.ok(full);
    assert.equal(full.permission?.current, 'Full Access');
    assert.deepEqual(full.permission?.available.map(item => item.id), ['default', 'full-access']);
    assert.equal(mapCodeBuddyLive(full).permission?.current, 'Full Access');

    const defaultZh = withDom(
      '<button class="permission-selector-module_permissionButton_x">默认权限</button>',
      () => dumpCodeBuddyLive(),
    );
    assert.ok(defaultZh);
    assert.equal(defaultZh.permission?.current, 'Default Permissions');

    const compactDefault = withDom(
      '<button class="permission-selector-module_permissionButton_x">Default</button>',
      () => dumpCodeBuddyLive(),
    );
    assert.ok(compactDefault);
    assert.equal(compactDefault.permission?.current, 'Default Permissions');

    const inlineBetaFull = withDom(
      '<button class="permission-selector-module_permissionButton_x">Full Access <span>Beta</span></button>',
      () => dumpCodeBuddyLive(),
    );
    assert.ok(inlineBetaFull);
    assert.equal(inlineBetaFull.permission?.current, 'Full Access');

    const onlyHidden = withDom(`
      <div class="chat-body-slot chat-body-slot--hidden" data-chat-slot-active="false" inert>
        <button class="permission-selector-module_permissionButton_x">Full Access</button>
      </div>
    `, () => dumpCodeBuddyLive());
    assert.ok(onlyHidden);
    assert.equal(onlyHidden.permission, null);

    const old = withDom('<div class="chat-input-module_container"></div>', () => dumpCodeBuddyLive());
    assert.ok(old);
    assert.equal(old.permission, null);
    assert.equal(mapCodeBuddyLive(old).permission, null);
  });

  it('setPermissionMode clicks the active trigger and localized portal rows by canonical id', async () => {
    const dom = new JSDOM(`
      <div class="chat-body-slot chat-body-slot--hidden" data-chat-slot-active="false" inert>
        <button id="p1" class="permission-selector-module_permissionButton_x">Default Permissions</button>
      </div>
      <div class="chat-body-slot" data-chat-slot-active="true">
        <button id="p2" class="permission-selector-module_permissionButton_x">Full Access</button>
      </div>
      <div id="portal-host"></div>
    `, { runScripts: 'outside-only' });
    const doc = dom.window.document;
    const portalHost = doc.getElementById('portal-host')!;
    const counts: Record<string, number> = { 'p1': 0, 'p2': 0, 'permission-default': 0, 'permission-full': 0 };
    const mountPortal = () => {
      portalHost.innerHTML = `
        <div class="portal">
          <div id="permission-default" class="permission-selector-module_dropdownItem_x">
            <span class="permission-selector-module_itemLabel_x">默认权限</span>
            <span class="permission-selector-module_itemDesc_x">区别于完全访问，每次运行命令前确认</span>
          </div>
          <div id="permission-full" class="permission-selector-module_dropdownItem_x permission-selector-module_dropdownItemDanger_x">
            <span class="permission-selector-module_itemLabel_x">完全访问</span>
            <span class="permission-selector-module_itemDesc_x">跳过默认权限审批</span>
          </div>
        </div>
      `;
      for (const id of ['permission-default', 'permission-full'] as const) {
        doc.getElementById(id)?.addEventListener('click', () => {
          counts[id] += 1;
          portalHost.innerHTML = '';
        });
      }
    };
    doc.getElementById('p1')?.addEventListener('click', () => {
      counts.p1 += 1;
    });
    doc.getElementById('p2')?.addEventListener('click', () => {
      counts.p2 += 1;
      if (portalHost.innerHTML)
        portalHost.innerHTML = '';
      else
        mountPortal();
    });
    const client = {
      isConnected: () => true,
      evaluate: async (expr: string) => dom.window.eval(expr),
    } as unknown as CdpClient;
    const exec = new CodeBuddyExecutor({ wait: async () => {} });
    exec.setClient(client);

    const defaultRes = await exec.setPermissionMode('cmd-permission-default', 'default');
    assert.equal(defaultRes.ok, true);
    assert.equal(counts.p1, 0);
    assert.equal(counts.p2, 1);
    assert.equal(counts['permission-default'], 1);
    assert.equal(counts['permission-full'], 0);

    const fullRes = await exec.setPermissionMode('cmd-permission-full', 'full-access');
    assert.equal(fullRes.ok, true);
    assert.equal(counts.p2, 2);
    assert.equal(counts['permission-full'], 1);

    // Already-open dropdown must not be toggled closed before clicking the row
    mountPortal();
    const openRes = await exec.setPermissionMode('cmd-permission-already-open', 'default');
    assert.equal(openRes.ok, true);
    assert.equal(counts.p2, 2);
    assert.equal(counts['permission-default'], 2);
  });

  it('setPermissionMode rejects invalid ids without clicking and closes the menu when a row is missing', async () => {
    const dom = new JSDOM(`
      <div class="chat-body-slot" data-chat-slot-active="true">
        <button id="p2" class="permission-selector-module_permissionButton_x">Default Permissions</button>
      </div>
      <div id="portal-host"></div>
    `, { runScripts: 'outside-only' });
    const doc = dom.window.document;
    const portalHost = doc.getElementById('portal-host')!;
    let triggerClicks = 0;
    let wrongRowClicks = 0;
    doc.getElementById('p2')?.addEventListener('click', () => {
      triggerClicks += 1;
      if (portalHost.innerHTML) {
        portalHost.innerHTML = '';
        return;
      }
      portalHost.innerHTML = `
        <div id="only-default" class="permission-selector-module_dropdownItem_x">
          <span class="permission-selector-module_itemLabel_x">Default Permissions</span>
          <span class="permission-selector-module_itemDesc_x">Recommended over Full Access</span>
        </div>
      `;
      doc.getElementById('only-default')?.addEventListener('click', () => {
        wrongRowClicks += 1;
      });
    });
    const client = {
      isConnected: () => true,
      evaluate: async (expr: string) => dom.window.eval(expr),
    } as unknown as CdpClient;
    const exec = new CodeBuddyExecutor({ wait: async () => {} });
    exec.setClient(client);

    for (const bad of ['', '   ', 'access', 'Full Access']) {
      const res = await exec.setPermissionMode(`cmd-bad-${bad}`, bad);
      assert.equal(res.ok, false);
    }
    assert.equal(triggerClicks, 0);
    assert.equal(wrongRowClicks, 0);

    // Description mentions "Full Access" on the Default row: must NOT mis-click it, and must close the menu it opened.
    const missingRes = await exec.setPermissionMode('cmd-missing-full', 'full-access');
    assert.equal(missingRes.ok, false);
    assert.equal(wrongRowClicks, 0);
    assert.equal(triggerClicks, 2, 'opened once then closed on miss');
    assert.equal(portalHost.innerHTML, '');
  });
});

describe('5.0 ToolApprovalMenu approvals', () => {
  it('classifies EN and ZH actions, skips disabled items/menus, and excludes .approval-menu-title-action', () => {
    const html = `
      <div class="chat-body-slot" data-chat-slot-active="true">
        <div class="tool-approval-menu">
          <div class="approval-menu-title">
            <span class="approval-menu-title-text" aria-label="Allow write to workspace">Write file</span>
            <span class="approval-menu-title-action">Settings</span>
          </div>
          <div class="approval-menu-subtitle">src/app.ts</div>
          <div class="approval-menu-items">
            <div class="approval-menu-item">Allow write</div>
            <div class="approval-menu-item">Allow this directory in this session</div>
            <div class="approval-menu-item">Deny</div>
            <div class="approval-menu-item">Skip</div>
          </div>
        </div>
        <div class="tool-approval-menu">
          <div class="approval-menu-title">
            <span class="approval-menu-title-text">运行命令？</span>
          </div>
          <div class="approval-menu-items">
            <div class="approval-menu-item">运行</div>
            <div class="approval-menu-item">本次会话内始终允许</div>
            <div class="approval-menu-item">本次会话始终允许</div>
            <div class="approval-menu-item">本会话内允许此目录</div>
            <div class="approval-menu-item">确认</div>
            <div class="approval-menu-item">拒绝</div>
            <div class="approval-menu-item">取消</div>
            <div class="approval-menu-item">跳过</div>
            <div class="approval-menu-item">更多选项</div>
            <div class="approval-menu-item approval-menu-item--disabled">Allow</div>
            <div class="approval-menu-item" aria-disabled="true">Run</div>
          </div>
        </div>
        <div class="tool-approval-menu tool-approval-menu--disabled">
          <div class="approval-menu-title">
            <span class="approval-menu-title-text">Disabled approval</span>
          </div>
          <div class="approval-menu-items">
            <div class="approval-menu-item">Allow</div>
          </div>
        </div>
      </div>
    `;
    const dump = withDom(html, () => dumpCodeBuddyLive());
    assert.ok(dump);
    assert.equal(dump.agentStatus, 'waiting_approval');
    assert.equal(dump.pendingApprovals.length, 2);

    const en = dump.pendingApprovals[0];
    assert.equal(en.description, 'Allow write to workspace — src/app.ts');
    assert.equal(en.description.includes('Settings'), false);
    assert.deepEqual(
      en.actions?.map(a => [a.label, a.type]),
      [
        ['Allow write', 'approve'],
        ['Allow this directory in this session', 'approve'],
        ['Deny', 'reject'],
        ['Skip', 'reject'],
      ],
    );

    const zh = dump.pendingApprovals[1];
    assert.equal(zh.description, '运行命令？');
    assert.deepEqual(
      zh.actions?.map(a => [a.label, a.type]),
      [
        ['运行', 'approve'],
        ['本次会话内始终允许', 'approve'],
        ['本次会话始终允许', 'approve'],
        ['本会话内允许此目录', 'approve'],
        ['确认', 'approve'],
        ['拒绝', 'reject'],
        ['取消', 'reject'],
        ['跳过', 'reject'],
        ['更多选项', 'reject'],
      ],
    );
  });

  it('scopes Bash command fallback to .execute-command and prevents non-Bash <pre> leak', () => {
    const cmd = `npm run build && echo ${'a'.repeat(230)}`;
    assert.ok(cmd.length > 200);
    const html = `
      <div class="chat-body-slot" data-chat-slot-active="true">
        <div class="ide-tool-content execute-command">
          <div class="command-text">${cmd}</div>
          <div class="tool-approval-menu">
            <span class="approval-menu-title-text">Run Command?</span>
            <div class="approval-menu-item">Run</div>
            <div class="approval-menu-item">Deny</div>
          </div>
        </div>
        <div class="ide-tool-content">
          <pre>{"huge":"json payload"}</pre>
          <div class="tool-approval-menu">
            <span class="approval-menu-title-text">Allow tool?</span>
            <div class="approval-menu-item">Allow</div>
            <div class="approval-menu-item">Deny</div>
          </div>
        </div>
      </div>
    `;
    const dump = withDom(html, () => dumpCodeBuddyLive());
    assert.ok(dump);
    assert.equal(dump.pendingApprovals.length, 2);
    assert.equal(dump.pendingApprovals[0].description, `Run Command? — ${cmd.slice(0, 200)}`);
    assert.equal(dump.pendingApprovals[1].description, 'Allow tool?');
  });

  it('extracts <pre> command when .execute-command is on .ide-tool-content or an ancestor without leaking non-Bash JSON', () => {
    const html = `
      <div class="chat-body-slot" data-chat-slot-active="true">
        <div class="ide-tool-content execute-command">
          <pre>echo hi</pre>
          <div class="tool-approval-menu">
            <span class="approval-menu-title-text">Run Command?</span>
            <div class="approval-menu-item">Run</div>
            <div class="approval-menu-item">Deny</div>
          </div>
        </div>
        <div class="assistant-message-tool execute-command">
          <div class="ide-tool-content">
            <pre>pwd</pre>
            <div class="tool-approval-menu">
              <span class="approval-menu-title-text">Run Command?</span>
              <div class="approval-menu-item">Run</div>
              <div class="approval-menu-item">Deny</div>
            </div>
          </div>
        </div>
        <div class="ide-tool-content execute-command">
          <pre>stale output</pre>
          <div class="command-text">echo preferred</div>
          <div class="tool-approval-menu">
            <span class="approval-menu-title-text">Run Command?</span>
            <div class="approval-menu-item">Run</div>
            <div class="approval-menu-item">Deny</div>
          </div>
        </div>
        <div class="ide-tool-content">
          <pre>{"huge":"json"}</pre>
          <div class="tool-approval-menu">
            <span class="approval-menu-title-text">Allow tool?</span>
            <div class="approval-menu-item">Allow</div>
            <div class="approval-menu-item">Deny</div>
          </div>
        </div>
      </div>
    `;
    const dump = withDom(html, () => dumpCodeBuddyLive());
    assert.ok(dump);
    assert.equal(dump.pendingApprovals.length, 4);
    assert.equal(dump.pendingApprovals[0].description, 'Run Command? — echo hi');
    assert.equal(dump.pendingApprovals[1].description, 'Run Command? — pwd');
    assert.equal(dump.pendingApprovals[2].description, 'Run Command? — echo preferred');
    assert.equal(dump.pendingApprovals[3].description, 'Allow tool?');
  });

  it('ignores approvals inside .chat-body-slot--hidden[inert] when no active slot is mounted', () => {
    const html = `
      <div class="chat-body-slot chat-body-slot--hidden" data-chat-slot-active="false" inert aria-hidden="true">
        <div class="tool-approval-menu">
          <span class="approval-menu-title-text">Hidden approval</span>
          <div class="approval-menu-item">Allow</div>
          <div class="approval-menu-item">Deny</div>
        </div>
        <div class="assistant-message-tool execute-command">
          <div class="card-header"><span class="command-text">echo hidden</span></div>
          <div class="tool-menu">
            <div class="menu-content">
              <div class="menu-item">Run</div>
            </div>
          </div>
        </div>
        <div class="high-credit-approval-floating-module_highCreditApproval_abc12">
          <div class="tool-approval-menu">
            <span class="approval-menu-title-text">Hidden floating</span>
            <div class="approval-menu-item">确认</div>
          </div>
        </div>
        <button class="execute-command-compact__btn--allow">Allow</button>
      </div>
    `;
    const dump = withDom(html, () => dumpCodeBuddyLive());
    assert.ok(dump);
    assert.equal(dump.pendingApprovals.length, 0);
    assert.notEqual(dump.agentStatus, 'waiting_approval');
  });

  it('deduplicates dual-mounted inline + floating high-credit approvals and keeps lone inline copy', () => {
    const dualHtml = `
      <div class="chat-body-slot" data-chat-slot-active="true">
        <div data-high-credit-inline="true">
          <div class="tool-approval-menu">
            <span class="approval-menu-title-text">High credit inline</span>
            <div class="approval-menu-item">确认</div>
            <div class="approval-menu-item">取消</div>
          </div>
        </div>
        <div class="high-credit-approval-floating-module_highCreditApproval_abc12">
          <div class="tool-approval-menu">
            <span class="approval-menu-title-text">High credit floating</span>
            <div class="approval-menu-item">确认</div>
            <div class="approval-menu-item">取消</div>
          </div>
        </div>
      </div>
    `;
    const dualDump = withDom(dualHtml, () => dumpCodeBuddyLive());
    assert.ok(dualDump);
    assert.equal(dualDump.pendingApprovals.length, 1);
    assert.equal(dualDump.pendingApprovals[0].description, 'High credit floating');

    const inlineOnlyHtml = `
      <div class="chat-body-slot" data-chat-slot-active="true">
        <div data-high-credit-inline="true">
          <div class="tool-approval-menu">
            <span class="approval-menu-title-text">High credit inline</span>
            <div class="approval-menu-item">确认</div>
            <div class="approval-menu-item">取消</div>
          </div>
        </div>
      </div>
    `;
    const inlineDump = withDom(inlineOnlyHtml, () => dumpCodeBuddyLive());
    assert.ok(inlineDump);
    assert.equal(inlineDump.pendingApprovals.length, 1);
    assert.equal(inlineDump.pendingApprovals[0].description, 'High credit inline');
  });

  it('disambiguates duplicate approval: ids with #N suffix', () => {
    const html = `
      <div class="chat-body-slot" data-chat-slot-active="true">
        <div class="tool-approval-menu">
          <span class="approval-menu-title-text">Confirm</span>
          <div class="approval-menu-item">Allow</div>
        </div>
        <div class="tool-approval-menu">
          <span class="approval-menu-title-text">Confirm</span>
          <div class="approval-menu-item">Allow</div>
        </div>
      </div>
    `;
    const dump = withDom(html, () => dumpCodeBuddyLive());
    assert.ok(dump);
    assert.equal(dump.pendingApprovals.length, 2);
    assert.deepEqual(
      dump.pendingApprovals.map(a => a.id),
      ['approval:Confirm', 'approval:Confirm#1'],
    );
  });

  it('approveAll clicks single-shot items once per 5.0 menu, skips hidden slots, and deduplicates high-credit pairs', async () => {
    const dom = new JSDOM(`
      <div class="chat-body-slot chat-body-slot--hidden" data-chat-slot-active="false" inert aria-hidden="true">
        <div class="tool-approval-menu">
          <div id="hidden-allow" class="approval-menu-item">Allow</div>
        </div>
      </div>
      <div class="chat-body-slot" data-chat-slot-active="true">
        <div class="tool-approval-menu tool-approval-menu--disabled">
          <div id="disabled-menu-allow" class="approval-menu-item">Allow</div>
        </div>
        <div class="tool-approval-menu">
          <div id="en-disabled-allow" class="approval-menu-item approval-menu-item--disabled">Allow</div>
          <div id="en-aria-disabled-allow" class="approval-menu-item" aria-disabled="true">Run</div>
          <div id="en-session" class="approval-menu-item">Allow this directory in this session</div>
          <div id="en-allow" class="approval-menu-item">Allow</div>
          <div id="en-deny" class="approval-menu-item">Deny</div>
        </div>
        <div class="tool-approval-menu">
          <div id="zh-session" class="approval-menu-item">本次会话内始终允许</div>
          <div id="zh-run" class="approval-menu-item">运行</div>
          <div id="zh-reject" class="approval-menu-item">拒绝</div>
        </div>
        <div class="tool-approval-menu">
          <div id="session-only-allow" class="approval-menu-item">本次会话内始终允许</div>
          <div id="session-only-reject" class="approval-menu-item">拒绝</div>
        </div>
        <div data-high-credit-inline="true">
          <div class="tool-approval-menu">
            <div id="hc-inline-confirm" class="approval-menu-item">确认</div>
            <div id="hc-inline-cancel" class="approval-menu-item">取消</div>
          </div>
        </div>
        <div class="high-credit-approval-floating-module_highCreditApproval_abc12">
          <div class="tool-approval-menu">
            <div id="hc-floating-confirm" class="approval-menu-item">确认</div>
            <div id="hc-floating-cancel" class="approval-menu-item">取消</div>
          </div>
        </div>
      </div>
    `, { runScripts: 'outside-only' });

    const clicked: string[] = [];
    for (const el of Array.from(dom.window.document.querySelectorAll('.approval-menu-item'))) {
      el.addEventListener('click', () => {
        clicked.push(el.id);
      });
    }

    const client = {
      isConnected: () => true,
      evaluate: async (expr: string) => dom.window.eval(expr),
    } as unknown as CdpClient;
    const exec = new CodeBuddyExecutor({ wait: async () => {} });
    exec.setClient(client);

    const res = await exec.approveAll('a-50');
    assert.equal(res.ok, true);
    assert.deepEqual(clicked, ['en-allow', 'zh-run', 'session-only-allow', 'hc-floating-confirm']);
  });

  it('dumpCodeBuddyLive serializes cleanly via fn.toString() for 5.0 .tool-approval-menu markup', () => {
    const html = `
      <div class="cb-tab-strip__tab cb-tab-strip__tab--active" data-session-tab-id="s-50" aria-selected="true">
        <span class="cb-tab-strip__name-text">Session 5.0</span>
      </div>
      <div class="chat-body-slot" data-chat-slot-active="true">
        <div class="chat-input-module_container"><div data-slate-editor="true"></div></div>
        <div class="tool-approval-menu">
          <span class="approval-menu-title-text" aria-label="Allow edit">Edit</span>
          <div class="approval-menu-subtitle">index.ts</div>
          <div class="approval-menu-item">Allow</div>
          <div class="approval-menu-item">Deny</div>
        </div>
      </div>
    `;
    const dom = new JSDOM(html, { runScripts: 'outside-only' });
    const shim = 'var __name = function(fn, _n){ return fn; };';
    const raw = dom.window.eval(`${shim}(${dumpCodeBuddyLive.toString()})()`) as CodeBuddyLiveDump | null;
    assert.ok(raw);
    const dump = JSON.parse(JSON.stringify(raw)) as CodeBuddyLiveDump;
    assert.equal(dump.pendingApprovals.length, 1);
    assert.equal(dump.pendingApprovals[0].id, 'approval:Allow edit — index.ts');
    assert.equal(dump.pendingApprovals[0].description, 'Allow edit — index.ts');
    assert.deepEqual(
      dump.pendingApprovals[0].actions?.map(a => [a.label, a.type]),
      [['Allow', 'approve'], ['Deny', 'reject']],
    );
  });
});
