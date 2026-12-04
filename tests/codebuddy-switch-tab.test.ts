import type { CdpClient } from '../packages/agent/src/cdp/client.js';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { JSDOM } from 'jsdom';
import { CodeBuddyExecutor } from '../packages/agent/src/drivers/codebuddy/executor.js';

/**
 * CodeBuddy session rows carry data-session-tab-id (a real id), so switch must click by id
 * and then re-read the active row's id to verify — otherwise same-titled sessions click the
 * first one (same bug as on the Cursor side).
 *
 * Two expression kinds: click (includes session-tab-name / el.click) and read active id
 * (includes session-tab-active).
 */

const ACTIVE_READER = 'session-tab-active';

function fakeClient(handler: (expression: string, call: number) => unknown): {
  client: CdpClient;
  exprs: string[];
} {
  const exprs: string[] = [];
  const client = {
    isConnected: () => true,
    evaluate: async (expression: string) => {
      exprs.push(expression);
      return handler(expression, exprs.length);
    },
  } as unknown as CdpClient;
  return { client, exprs };
}

function executorWith(client: CdpClient): CodeBuddyExecutor {
  // 虚拟时钟：wait 不真的睡，但预算会随它推进，避免长读回预算在测试里空转到超时。
  let virtualNow = 0;
  const exec = new CodeBuddyExecutor({
    wait: async (ms) => { virtualNow += ms; },
    now: () => virtualNow,
  });
  exec.setClient(client);
  return exec;
}

describe('CodeBuddyExecutor.switchTab 按 id 点', () => {
  it('优先用 composerId 点，点完读 active 行的 id 校验', async () => {
    const reads: string[] = [];
    const { client, exprs } = fakeClient((expression) => {
      if (expression.includes(ACTIVE_READER)) {
        // First read is still the old session; the second has already switched (UI class change needs a frame)
        reads.push(expression);
        return reads.length === 1 ? 'old-session-id' : 'want-session-id';
      }
      return { ok: true };
    });
    const exec = executorWith(client);

    const result = await exec.switchTab('c1', '同名会话', undefined, { composerId: 'want-session-id' });

    assert.equal(result.ok, true);
    assert.deepEqual(result.data, { landedComposerId: 'want-session-id', via: 'id' });
    // The click expression must have been submitted by id (title is only used if the id misses)
    assert.match(exprs[0], /want-session-id/);
    assert.equal(exprs.filter(e => !e.includes(ACTIVE_READER)).length, 1, '只应点一次');
  });

  it('id 连续两次点空才退回按标题（老行为，不丢功能）', async () => {
    let clickByIdMisses = 0;
    let clickedByTitle = false;
    const { client, exprs } = fakeClient((expression) => {
      if (expression.includes(ACTIVE_READER))
        return 'want-session-id';
      if (!expression.includes('同名会话')) {
        clickByIdMisses += 1;
        return { ok: false, error: 'Element not found' }; // click-by-id missed (row not rendered yet)
      }
      clickedByTitle = true;
      return { ok: true };
    });
    const exec = executorWith(client);

    const result = await exec.switchTab('c2', '同名会话', undefined, { composerId: 'want-session-id' });

    assert.equal(result.ok, true);
    assert.equal((result.data as { via?: string }).via, 'title');
    assert.equal(clickedByTitle, true);
    assert.equal(clickByIdMisses, 2, 'the by-id click is retried once before falling back');
    assert.equal(exprs.length >= 3, true);
  });

  // Measured 2026-11-09: switching windows makes the sidebar re-render, so the first click can hit nothing
  // and the landed read reports the target window's previous session — a single retry lands it.
  it('第一次点完落错，重试后落到目标', async () => {
    let clicks = 0;
    const { client } = fakeClient((expression) => {
      if (expression.includes(ACTIVE_READER))
        return clicks < 2 ? 'previous-session-id' : 'want-session-id';
      clicks += 1;
      return { ok: true };
    });
    const exec = executorWith(client);

    const result = await exec.switchTab('c2b', '同名会话', undefined, { composerId: 'want-session-id' });

    assert.equal(result.ok, true);
    assert.equal((result.data as { via?: string }).via, 'id');
    assert.equal(clicks, 2, 'the click is retried after a misland');
  });

  // A retry must not launder a real misland: attempt 1 clearly landed elsewhere, attempt 2's read came
  // back empty (old DOM / occluded). Reporting success here would violate the method's own contract.
  it('落错之后读到空，仍判失败（不把重试当清洗）', async () => {
    let clicks = 0;
    const { client } = fakeClient((expression) => {
      if (expression.includes(ACTIVE_READER))
        return clicks < 2 ? 'other-session-id' : '';
      clicks += 1;
      return { ok: true };
    });
    const exec = executorWith(client);

    const result = await exec.switchTab('c3b', '同名会话', undefined, { composerId: 'want-session-id' });

    assert.equal(result.ok, false);
    assert.match(result.error ?? '', /落到别的会话/);
    assert.equal((result.data as { landedComposerId?: string }).landedComposerId, 'other-session-id');
  });

  it('点了但 active 一直是别的会话 → 报失败并回带落地 id（不再假成功）', async () => {
    const { client, exprs } = fakeClient((expression) => {
      if (expression.includes(ACTIVE_READER))
        return 'someone-else-id';
      return { ok: true };
    });
    const exec = executorWith(client);

    const result = await exec.switchTab('c3', '同名会话', undefined, { composerId: 'want-session-id' });

    assert.equal(result.ok, false);
    assert.match(result.error ?? '', /落到别的会话/);
    assert.equal((result.data as { landedComposerId?: string }).landedComposerId, 'someone-else-id');
    assert.equal(exprs.filter(e => !e.includes(ACTIVE_READER)).length, 2, 'retried once, then failed');
  });

  it('没带 composerId 时保持老路径：只按标题点一次，不做校验', async () => {
    const { client, exprs } = fakeClient((expression) => {
      if (expression.includes(ACTIVE_READER))
        return 'whatever';
      return { ok: true };
    });
    const exec = executorWith(client);

    const result = await exec.switchTab('c4', '随便什么标题');

    assert.equal(result.ok, true);
    assert.equal(exprs.length, 1, '不带 id 时不读 active（保持老行为）');
    assert.match(exprs[0], /随便什么标题/);
  });

  it('带 id 时不走老的 selectorPath（路径会随重排过期，id 才稳）', async () => {
    const { client, exprs } = fakeClient((expression) => {
      if (expression.includes(ACTIVE_READER))
        return 'want-session-id';
      return { ok: true };
    });
    const exec = executorWith(client);

    const result = await exec.switchTab('c5', '同名会话', 'body > div:nth-of-type(3)', {
      composerId: 'want-session-id',
    });

    assert.equal(result.ok, true);
    assert.equal((result.data as { via?: string }).via, 'id');
    const clicks = exprs.filter(e => !e.includes(ACTIVE_READER));
    assert.equal(clicks.length, 1, '只点一次');
    assert.doesNotMatch(clicks[0], /querySelector\("body > div/);
  });

  it('id 连续点空时退到 selectorPath（老路径兜底）', async () => {
    let byIdMisses = 0;
    const { client, exprs } = fakeClient((expression) => {
      if (expression.includes(ACTIVE_READER))
        return 'want-session-id';
      if (!expression.includes('nth-of-type')) {
        byIdMisses += 1;
        return { ok: false, error: 'Element not found' }; // click-by-id missed twice
      }
      return { ok: true }; // selectorPath hit
    });
    const exec = executorWith(client);

    const result = await exec.switchTab('c6', '同名会话', 'body > div:nth-of-type(3)', {
      composerId: 'want-session-id',
    });

    assert.equal(result.ok, true);
    assert.equal((result.data as { via?: string }).via, 'selectorPath');
    assert.equal(byIdMisses, 2, 'the by-id click is retried once before the old paths');
    const pathExpr = exprs.find(e => e.includes('nth-of-type'));
    assert.ok(pathExpr, 'the selectorPath click must still run after two by-id misses');
    assert.match(pathExpr, /querySelector\("body > div:nth-of-type\(3\)"\)/);
  });

  it('只有 selectorPath（没有 id）时保持老路径', async () => {
    const { client, exprs } = fakeClient(() => ({ ok: true }));
    const exec = executorWith(client);

    const result = await exec.switchTab('c7', '同名会话', 'body > div:nth-of-type(3)');

    assert.equal(result.ok, true);
    assert.equal(exprs.length, 1);
    assert.match(exprs[0], /querySelector\("body > div:nth-of-type\(3\)"\)/);
  });

  // 2026-12-04 实机：VSCode 插件 4.12 切会话会异步重挂载 webview，DOM 的 active class
  // 在命令返回之后才更新；原 800ms 读回预算会误报「落到别的会话」（agent.out.log:216602）。
  it('插件慢切页（2.5s 后才更新 active）不误报，且只点一次', async () => {
    let virtualNow = 0;
    let clicks = 0;
    const { client } = fakeClient((expression) => {
      if (expression.includes(ACTIVE_READER))
        return virtualNow >= 2500 ? 'want-session-id' : 'previous-session-id';
      clicks += 1;
      return { ok: true };
    });
    const exec = new CodeBuddyExecutor({
      wait: async (ms) => { virtualNow += ms; },
      now: () => virtualNow,
    });
    exec.setClient(client);

    const result = await exec.switchTab('slow', '慢切页会话', undefined, { composerId: 'want-session-id' });

    assert.equal(result.ok, true, '旧的 800ms 预算会误报失败，延长后应判成功');
    assert.equal((result.data as { via?: string }).via, 'id');
    assert.equal(clicks, 1, '慢切页不该触发第二次点击');
  });

  it('第一次预算耗尽后 IDE 才落到目标 → 重试前先读 active，不重复点击', async () => {
    let virtualNow = 0;
    let clicks = 0;
    const { client } = fakeClient((expression) => {
      if (expression.includes(ACTIVE_READER))
        return virtualNow >= 3600 ? 'want-session-id' : 'previous-session-id';
      clicks += 1;
      return { ok: true };
    });
    const exec = new CodeBuddyExecutor({
      wait: async (ms) => { virtualNow += ms; },
      now: () => virtualNow,
    });
    exec.setClient(client);

    const result = await exec.switchTab('slow2', '慢切页会话', undefined, { composerId: 'want-session-id' });

    assert.equal(result.ok, true);
    assert.equal(clicks, 1, '重试前的 active 读已命中目标，不应再点第二次');
  });
});

function setupTabStripDom(html: string): { dom: JSDOM; exec: CodeBuddyExecutor } {
  const dom = new JSDOM(html, { runScripts: 'outside-only' });
  const tabs = Array.from(dom.window.document.querySelectorAll('.cb-tab-strip__tab'));
  for (const tab of tabs) {
    tab.addEventListener('click', () => {
      const group = tab.closest('.chat-group') || dom.window.document;
      for (const peer of Array.from(group.querySelectorAll('.cb-tab-strip__tab'))) {
        peer.classList.remove('cb-tab-strip__tab--active');
        peer.setAttribute('aria-selected', 'false');
      }
      tab.classList.add('cb-tab-strip__tab--active');
      tab.setAttribute('aria-selected', 'true');
    });
  }
  const client = {
    isConnected: () => true,
    evaluate: async (expr: string) => dom.window.eval(expr),
  } as unknown as CdpClient;
  return { dom, exec: executorWith(client) };
}

describe('5.0 cb-tab-strip__tab DOM execution', () => {
  it('switchTab clicks .cb-tab-strip__tab by id and verifies active tab', async () => {
    const { exec } = setupTabStripDom(`
      <div class="cb-tab-strip__tab cb-tab-strip__tab--active" data-session-tab-id="tab-1" aria-selected="true">
        <span class="cb-tab-strip__name-text">First Tab</span>
      </div>
      <div class="cb-tab-strip__tab" data-session-tab-id="tab-2" aria-selected="false">
        <span class="cb-tab-strip__name-text">Second Tab</span>
      </div>
    `);
    const res = await exec.switchTab('s5-1', 'Second Tab', undefined, { composerId: 'tab-2' });
    assert.equal(res.ok, true);
    assert.deepEqual(res.data, { landedComposerId: 'tab-2', via: 'id' });
  });

  it('activateCurrentTab finds and activates the active .cb-tab-strip__tab', async () => {
    const { exec } = setupTabStripDom(`
      <div class="cb-tab-strip__tab" data-session-tab-id="tab-1" aria-selected="false">
        <span class="cb-tab-strip__name-text">First Tab</span>
      </div>
      <div class="cb-tab-strip__tab cb-tab-strip__tab--active" data-session-tab-id="tab-2" aria-selected="true">
        <span class="cb-tab-strip__name-text">Second Tab</span>
      </div>
    `);
    const res = await exec.activateCurrentTab('s5-2');
    assert.equal(res.ok, true);
    assert.equal((res.data as { activated?: boolean }).activated, true);
    assert.equal((res.data as { title?: string }).title, 'Second Tab');
  });

  it('reads activeTabId from .chat-group--focused first in split-group mode', async () => {
    const { exec } = setupTabStripDom(`
      <div class="chat-group chat-group--unfocused">
        <div class="cb-tab-strip__tab cb-tab-strip__tab--active" data-session-tab-id="unfocused-id" aria-selected="true">
          <span class="cb-tab-strip__name-text">Unfocused Tab</span>
        </div>
      </div>
      <div class="chat-group chat-group--focused">
        <div class="cb-tab-strip__tab cb-tab-strip__tab--active" data-session-tab-id="other-focused-id" aria-selected="true">
          <span class="cb-tab-strip__name-text">Other Focused Tab</span>
        </div>
        <div class="cb-tab-strip__tab" data-session-tab-id="focused-id" aria-selected="false">
          <span class="cb-tab-strip__name-text">Focused Tab</span>
        </div>
      </div>
    `);
    const res = await exec.switchTab('s5-3', 'Focused Tab', undefined, { composerId: 'focused-id' });
    assert.equal(res.ok, true);
    assert.deepEqual(res.data, { landedComposerId: 'focused-id', via: 'id' });
  });

  it('按 id 点击不受空标题行的模糊匹配影响', async () => {
    // 旧表达式的 want.startsWith(title) 在空标题时恒真，会误点首行。
    const { exec } = setupTabStripDom(`
      <div class="cb-tab-strip__tab cb-tab-strip__tab--active" data-session-tab-id="other-id" aria-selected="true"></div>
      <div class="cb-tab-strip__tab" data-session-tab-id="want-id" aria-selected="false">
        <span class="cb-tab-strip__name-text">目标会话</span>
      </div>
    `);
    const res = await exec.switchTab('s5-4', '目标会话', undefined, { composerId: 'want-id' });
    assert.equal(res.ok, true);
    assert.equal((res.data as { landedComposerId?: string }).landedComposerId, 'want-id');
  });
});
