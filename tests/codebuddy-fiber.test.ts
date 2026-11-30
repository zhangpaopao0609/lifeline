import type { CdpClient } from '../packages/agent/src/cdp/client.js';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { JSDOM } from 'jsdom';
import { CodeBuddyExecutor } from '../packages/agent/src/drivers/codebuddy/executor.js';
import {
  FIBER_ENTER_JS,
  FIBER_INSERT_JS,
  fiberInsertExpression,
  interpretFiberSendResult,
} from '../packages/agent/src/drivers/codebuddy/fiber-script.js';

describe('CodeBuddy fiber scripts', () => {
  it('inserts via Slate insertText and submits via onEnter', () => {
    assert.match(FIBER_INSERT_JS, /insertText/);
    assert.match(FIBER_ENTER_JS, /onEnter/);
    assert.doesNotMatch(FIBER_INSERT_JS, /children\s*=/);
    assert.doesNotMatch(FIBER_INSERT_JS, /Input\.insertText/);
  });

  it('keeps $& literal when injecting message text', () => {
    const js = fiberInsertExpression('hello $& world');
    assert.ok(js.includes(JSON.stringify('hello $& world')));
    assert.equal(js.includes('hello __FIBER_TEXT__ world'), false);
  });
});

describe('interpretFiberSendResult', () => {
  it('does not treat a invoked onEnter as delivered when composer still has the text', () => {
    const result = interpretFiberSendResult({
      inserted: { ok: true },
      entered: { called: true },
      stillContains: true,
    });
    assert.equal(result.ok, false);
    assert.equal(result.error, 'onEnter returned early');
  });

  it('succeeds only when the composer no longer contains the sent text', () => {
    const result = interpretFiberSendResult({
      inserted: { ok: true },
      entered: { called: true },
      stillContains: false,
    });
    assert.equal(result.ok, true);
  });
});

describe('CodeBuddyExecutor.sendMessage', () => {
  // Policy: Enter ran, so the message may well have gone out. A "failed" verdict here is what produced
  // the duplicate-send prompt (2026-11-09); an unverified success only leaves a bubble that reconciles
  // when the disk projection catches up.
  it('reports an unverified success when the composer never clears after onEnter', async () => {
    let reads = 0;
    const client = {
      isConnected: () => true,
      evaluate: async (expression: string) => {
        if (expression.includes('insertText'))
          return { ok: true };
        if (expression.includes('onEnter'))
          return { called: true };
        reads += 1;
        return { dom: 'keep $& me', model: 'keep $& me' };
      },
    } as unknown as CdpClient;
    const exec = new CodeBuddyExecutor({ wait: async () => {} });
    exec.setClient(client);
    const result = await exec.sendMessage('c1', 'keep $& me');
    assert.equal(result.ok, true);
    assert.deepEqual(result.data, { unverified: true, reason: 'composer-still-contains' });
    assert.ok(reads >= 2, 'the budget is spent watching the composer, not a single read');
  });

  it('does not wait the budget when onEnter reports it did not run', async () => {
    let reads = 0;
    const client = {
      isConnected: () => true,
      evaluate: async (expression: string) => {
        if (expression.includes('insertText'))
          return { ok: true };
        if (expression.includes('onEnter'))
          return { called: false, error: 'enter disabled' };
        reads += 1;
        return { dom: 'still here', model: 'still here' };
      },
    } as unknown as CdpClient;
    const exec = new CodeBuddyExecutor({ wait: async () => {} });
    exec.setClient(client);
    const result = await exec.sendMessage('c3', 'still here');
    assert.equal(result.ok, false);
    assert.equal(reads, 1, 'one read is enough when Enter never ran');
  });

  // Measured 2026-11-09 (vscode slot): the turn reached the disk, but the snapshot taken right after
  // onEnter still showed the text — the executor reported a failure the page turned into a 重试 prompt,
  // and retrying would have sent the message twice. The plugin clears the editor on its own schedule.
  it('succeeds when the composer clears a beat after onEnter', async () => {
    let reads = 0;
    const client = {
      isConnected: () => true,
      evaluate: async (expression: string) => {
        if (expression.includes('insertText'))
          return { ok: true };
        if (expression.includes('onEnter'))
          return { called: true };
        reads += 1;
        return reads < 3
          ? { dom: 'async clear', model: 'async clear' }
          : { dom: '', model: '[]' };
      },
    } as unknown as CdpClient;
    const exec = new CodeBuddyExecutor({ wait: async () => {} });
    exec.setClient(client);
    const result = await exec.sendMessage('c2', 'async clear');
    assert.equal(result.ok, true);
    assert.ok(reads >= 3, 'must keep watching the composer instead of judging on the first read');
  });

  it('FIBER_HELPERS_JS targets the active keep-alive slot, never a preceding hidden slot', async () => {
    const dom = new JSDOM(`
      <div id="slot-1" class="chat-body-slot chat-body-slot--hidden" data-chat-slot-active="false" inert aria-hidden="true" style="visibility: hidden">
        <div id="user-message-1">hidden msg</div>
        <div class="chat-input-module_container">
          <div id="ed-1" data-slate-editor="true"></div>
        </div>
      </div>
      <div id="slot-2" class="chat-body-slot" data-chat-slot-active="true">
        <div id="user-message-2">active msg</div>
        <div class="chat-input-module_container">
          <div id="ed-2" data-slate-editor="true"></div>
        </div>
      </div>
    `, { runScripts: 'outside-only' });

    const tab1Inserted: string[] = [];
    const tab2Inserted: string[] = [];
    let tab1Enter = 0;
    let tab2Enter = 0;

    const makeEditor = (sink: string[]) => ({
      children: [{ children: [{ text: '' }] }],
      selection: null as unknown,
      apply: () => {},
      deleteFragment: () => {},
      insertText: (text: string) => { sink.push(text); },
    });

    const el1 = dom.window.document.getElementById('ed-1') as unknown as Record<string, unknown>;
    const el2 = dom.window.document.getElementById('ed-2') as unknown as Record<string, unknown>;
    el1.__reactFiber$test = {
      type: 'div',
      memoizedProps: { editor: makeEditor(tab1Inserted), onEnter: () => { tab1Enter += 1; } },
      return: null,
    };
    el2.__reactFiber$test = {
      type: 'div',
      memoizedProps: { editor: makeEditor(tab2Inserted), onEnter: () => { tab2Enter += 1; } },
      return: null,
    };

    const insertRes = dom.window.eval(fiberInsertExpression('hello 5.0')) as { ok?: boolean };
    assert.equal(insertRes.ok, true);
    const enterRes = await dom.window.eval(FIBER_ENTER_JS) as { called?: boolean };
    assert.equal(enterRes.called, true);
    assert.deepEqual(Array.from(dom.window.eval('window.__dfV.users()') as Iterable<string>), ['active msg']);

    assert.deepEqual(tab2Inserted, ['hello 5.0']);
    assert.equal(tab2Enter, 1);
    assert.deepEqual(tab1Inserted, []);
    assert.equal(tab1Enter, 0);

    // Dynamic slot switch without re-evaluating FIBER_HELPERS_JS (e.g. preserveComposer send).
    const slot1 = dom.window.document.getElementById('slot-1')!;
    const slot2 = dom.window.document.getElementById('slot-2')!;
    slot2.setAttribute('data-chat-slot-active', 'false');
    slot2.classList.add('chat-body-slot--hidden');
    slot1.setAttribute('data-chat-slot-active', 'true');
    slot1.classList.remove('chat-body-slot--hidden');
    slot1.removeAttribute('inert');
    await dom.window.eval(FIBER_ENTER_JS);
    assert.equal(tab1Enter, 1);
    assert.equal(tab2Enter, 1);
  });
});
