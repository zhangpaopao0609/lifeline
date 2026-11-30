import type { CdpClient } from '../packages/agent/src/cdp/client.js';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { JSDOM } from 'jsdom';
import { codebuddyDriver, codebuddyInsidersDriver } from '../packages/agent/src/drivers/codebuddy/driver.js';
import {
  CodeBuddyExecutor,
  workbenchNewChatExpression,
} from '../packages/agent/src/drivers/codebuddy/executor.js';
import { vscodeDriver } from '../packages/agent/src/drivers/vscode/driver.js';

/**
 * CodeBuddy CN 2026-09 moved the "+" new-chat control out of the coding-copilot
 * webview into the workbench action bar. newChat must click the workbench
 * button first, and fall back to the old webview cascade for older builds.
 */
describe('CodeBuddyExecutor.newChat', () => {
  it('clicks the workbench action-bar button when the workbench client is set', async () => {
    const workbenchExprs: string[] = [];
    const webviewExprs: string[] = [];
    const workbench = {
      isConnected: () => true,
      evaluate: async (expression: string) => {
        workbenchExprs.push(expression);
        return { ok: true };
      },
    } as unknown as CdpClient;
    const webview = {
      isConnected: () => true,
      evaluate: async (expression: string) => {
        webviewExprs.push(expression);
        return { ok: false, error: 'New Chat button not found' };
      },
    } as unknown as CdpClient;
    const exec = new CodeBuddyExecutor({ wait: async () => {} });
    exec.setClient(webview);
    exec.setWorkbenchClient(workbench);

    const result = await exec.newChat('n1');
    assert.equal(result.ok, true);
    assert.equal(workbenchExprs.length, 1);
    assert.match(workbenchExprs[0], /codicon-codingcopilot-new-chat/);
    assert.match(workbenchExprs[0], /Start New Chat/);
    assert.equal(webviewExprs.length, 0, 'webview cascade must not run when workbench click succeeds');
  });

  it('falls back to the webview cascade when the workbench button is missing', async () => {
    const webviewExprs: string[] = [];
    const workbench = {
      isConnected: () => true,
      evaluate: async () => ({ ok: false, error: 'New Chat button not found' }),
    } as unknown as CdpClient;
    const webview = {
      isConnected: () => true,
      evaluate: async (expression: string) => {
        webviewExprs.push(expression);
        return { ok: true };
      },
    } as unknown as CdpClient;
    const exec = new CodeBuddyExecutor({ wait: async () => {} });
    exec.setClient(webview);
    exec.setWorkbenchClient(workbench);

    const result = await exec.newChat('n2');
    assert.equal(result.ok, true);
    assert.equal(webviewExprs.length, 1);
    assert.match(webviewExprs[0], /session-tab-add/);
  });

  it('falls back when the workbench evaluate throws', async () => {
    const workbench = {
      isConnected: () => true,
      evaluate: async () => {
        throw new Error('WebSocket closed');
      },
    } as unknown as CdpClient;
    const webview = {
      isConnected: () => true,
      evaluate: async () => ({ ok: true }),
    } as unknown as CdpClient;
    const exec = new CodeBuddyExecutor({ wait: async () => {} });
    exec.setClient(webview);
    exec.setWorkbenchClient(workbench);

    const result = await exec.newChat('n3');
    assert.equal(result.ok, true);
  });

  it('keeps the legacy webview-only path when no workbench client is set', async () => {
    const webviewExprs: string[] = [];
    const webview = {
      isConnected: () => true,
      evaluate: async (expression: string) => {
        webviewExprs.push(expression);
        return { ok: false, error: 'New Chat button not found' };
      },
    } as unknown as CdpClient;
    const exec = new CodeBuddyExecutor({ wait: async () => {} });
    exec.setClient(webview);

    const result = await exec.newChat('n4');
    assert.equal(result.ok, false);
    assert.equal(result.error, 'New Chat button not found');
    assert.equal(webviewExprs.length, 1);
  });

  it('reports not connected when both clients are missing', async () => {
    const exec = new CodeBuddyExecutor({ wait: async () => {} });
    const result = await exec.newChat('n5');
    assert.equal(result.ok, false);
    assert.match(result.error ?? '', /Not connected/);
  });
});

interface WorkbenchEvalResult {
  ok: boolean;
  error?: string;
}

function setupWorkbenchDom(html: string, hiddenIds: string[] = []): {
  dom: JSDOM;
  clicked: string[];
} {
  const dom = new JSDOM(html, { runScripts: 'outside-only' });
  const clicked: string[] = [];
  const hidden = new Set(hiddenIds);
  for (const el of Array.from(dom.window.document.querySelectorAll('a, button, [aria-label], [class*="codicon"]'))) {
    if (!hidden.has(el.id)) {
      (el as unknown as { getClientRects: () => unknown[] }).getClientRects = () => [{}];
    }
    el.addEventListener('click', () => {
      clicked.push(el.id || el.getAttribute('aria-label') || el.className);
    });
  }
  return { dom, clicked };
}

function runWorkbenchNewChat(html: string, allowNativeChat: boolean, hiddenIds: string[] = []): {
  result: WorkbenchEvalResult;
  clicked: string[];
} {
  const { dom, clicked } = setupWorkbenchDom(html, hiddenIds);
  const raw = dom.window.eval(workbenchNewChatExpression(allowNativeChat)) as WorkbenchEvalResult;
  // Clone across JSDOM realm boundary so deepStrictEqual checks Node-realm prototypes.
  const result: WorkbenchEvalResult = raw.error !== undefined
    ? { ok: raw.ok, error: raw.error }
    : { ok: raw.ok };
  return { result, clicked };
}

describe('5.0 nativeChat & host-aware workbenchNewChatExpression', () => {
  it('pass 1 matches extension labels and icon regardless of allowNativeChat', () => {
    const cases: Array<{ html: string; expectedId: string }> = [
      { html: '<a id="zh-cn" aria-label="创建新对话"></a>', expectedId: 'zh-cn' },
      { html: '<a id="zh-cn-sc" aria-label="创建新对话 (⌘N)"></a>', expectedId: 'zh-cn-sc' },
      { html: '<a id="zh-tw" aria-label="建立新對話"></a>', expectedId: 'zh-tw' },
      { html: '<a id="zh-tw-sc" aria-label="建立新對話 (⌘N)"></a>', expectedId: 'zh-tw-sc' },
      { html: '<a id="en-sc" aria-label="Start New Chat (⌘L)"></a>', expectedId: 'en-sc' },
      { html: '<a id="icon" class="codicon codicon-codingcopilot-new-chat"></a>', expectedId: 'icon' },
    ];

    for (const allowNativeChat of [true, false]) {
      for (const { html, expectedId } of cases) {
        const { result, clicked } = runWorkbenchNewChat(html, allowNativeChat);
        assert.deepEqual(result, { ok: true }, `expected ok for ${expectedId} (allowNativeChat=${allowNativeChat})`);
        assert.deepEqual(clicked, [expectedId], `expected click on ${expectedId} (allowNativeChat=${allowNativeChat})`);
      }
    }
  });

  it('pass 2 clicks explicit New Chat labels inside auxiliary bar when allowNativeChat=true', () => {
    for (const label of ['New Chat', 'New Chat (⌘N)', '新建对话', '新建对话 (⌘N)']) {
      const html = `
        <div id="workbench.parts.auxiliarybar">
          <div class="composite title">
            <div class="actions-container">
              <a id="nc" aria-label="${label}"></a>
            </div>
          </div>
        </div>
      `;
      const { result, clicked } = runWorkbenchNewChat(html, true);
      assert.deepEqual(result, { ok: true }, `label=${label}`);
      assert.deepEqual(clicked, ['nc'], `label=${label}`);
    }
  });

  it('pass 2 clicks .codicon-add inside auxiliary bar .pane-header when sibling .codicon-history exists', () => {
    const html = `
      <div id="workbench.parts.auxiliarybar">
        <div class="pane-header">
          <div class="actions-container">
            <a id="add" class="codicon codicon-add" aria-label="Create"></a>
            <a id="hist" class="codicon codicon-history" aria-label="History"></a>
          </div>
        </div>
      </div>
    `;
    const { result, clicked } = runWorkbenchNewChat(html, true);
    assert.deepEqual(result, { ok: true });
    assert.deepEqual(clicked, ['add']);
  });

  it('prefers visible button over hidden button in Pass 2', () => {
    const html = `
      <div id="workbench.parts.auxiliarybar">
        <div class="composite title">
          <div class="actions-container">
            <a id="nc-hidden" aria-label="New Chat"></a>
            <a id="nc-visible" aria-label="New Chat"></a>
          </div>
        </div>
      </div>
    `;
    const { result, clicked } = runWorkbenchNewChat(html, true, ['nc-hidden']);
    assert.deepEqual(result, { ok: true });
    assert.deepEqual(clicked, ['nc-visible']);
  });

  it('pass 2 does NOT click .codicon-add in auxiliary bar without sibling .codicon-history', () => {
    const html = `
      <div id="workbench.parts.auxiliarybar">
        <div class="pane-header">
          <div class="actions-container">
            <a id="term-add" class="codicon codicon-add" aria-label="New Terminal"></a>
          </div>
        </div>
      </div>
    `;
    const { result, clicked } = runWorkbenchNewChat(html, true);
    assert.deepEqual(result, { ok: false, error: 'New Chat button not found' });
    assert.deepEqual(clicked, []);
  });

  it('VS Code host safety (allowNativeChat=false) never clicks built-in Copilot Chat +', () => {
    const html = `
      <div id="workbench.parts.auxiliarybar">
        <div class="composite title">
          <div class="actions-container">
            <a id="vs-copilot" class="codicon codicon-add" aria-label="New Chat"></a>
            <a class="codicon codicon-history" aria-label="Show Chats..."></a>
          </div>
        </div>
      </div>
    `;
    const { result, clicked } = runWorkbenchNewChat(html, false);
    assert.deepEqual(result, { ok: false, error: 'New Chat button not found' });
    assert.deepEqual(clicked, []);
  });

  it('VS Code host safety (allowNativeChat=false) clicks CodeBuddy extension button when both exist', () => {
    const html = `
      <div id="workbench.parts.auxiliarybar">
        <div class="composite title">
          <div class="actions-container">
            <a id="vs-copilot" class="codicon codicon-add" aria-label="New Chat"></a>
            <a class="codicon codicon-history" aria-label="Show Chats..."></a>
            <a id="cb-ext" aria-label="创建新对话"></a>
          </div>
        </div>
      </div>
    `;
    const { result, clicked } = runWorkbenchNewChat(html, false);
    assert.deepEqual(result, { ok: true });
    assert.deepEqual(clicked, ['cb-ext']);
  });

  it('driver wiring isolates vscodeDriver from nativeChat while codebuddyDriver/codebuddyInsidersDriver allow it', async () => {
    const vsCopilotOnlyHtml = `
      <div id="workbench.parts.auxiliarybar">
        <div class="pane-header">
          <div class="actions-container">
            <a id="vs-copilot" class="codicon codicon-add" aria-label="New Chat"></a>
            <a class="codicon codicon-history" aria-label="Show Chats..."></a>
          </div>
        </div>
      </div>
    `;

    // vscodeDriver must NOT click VS Code's built-in New Chat button
    const vsDom = setupWorkbenchDom(vsCopilotOnlyHtml);
    const vsExec = vscodeDriver.createExecutor({} as never);
    assert.ok(vsExec instanceof CodeBuddyExecutor);
    vsExec.setWorkbenchClient({
      isConnected: () => true,
      evaluate: async (expr: string) => vsDom.dom.window.eval(expr),
    } as unknown as CdpClient);
    vsExec.setClient({
      isConnected: () => true,
      evaluate: async () => ({ ok: false, error: 'New Chat button not found' }),
    } as unknown as CdpClient);
    const vsRes = await vsExec.newChat('drv-vs');
    assert.equal(vsRes.ok, false);
    assert.deepEqual(vsDom.clicked, []);

    // codebuddyDriver and codebuddyInsidersDriver MUST click it
    for (const driver of [codebuddyDriver, codebuddyInsidersDriver]) {
      const cbDom = setupWorkbenchDom(vsCopilotOnlyHtml);
      const cbExec = driver.createExecutor({} as never);
      assert.ok(cbExec instanceof CodeBuddyExecutor);
      cbExec.setWorkbenchClient({
        isConnected: () => true,
        evaluate: async (expr: string) => cbDom.dom.window.eval(expr),
      } as unknown as CdpClient);
      const cbRes = await cbExec.newChat(`drv-${driver.kind}`);
      assert.equal(cbRes.ok, true);
      assert.deepEqual(cbDom.clicked, ['vs-copilot']);
    }
  });
});
