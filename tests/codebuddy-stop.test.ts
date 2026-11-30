import type { CdpClient } from '../packages/agent/src/cdp/client.js';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { JSDOM } from 'jsdom';
import { CODEBUDDY_STOP_JS, CodeBuddyExecutor } from '../packages/agent/src/drivers/codebuddy/executor.js';

/**
 * The stop button is the composer bottom-right submit button in another identity. The DOM has
 * no stop class and no aria-label (2026-09-18 live probe); the only handle is React fiber
 * `loading / onSend / onCancel`. These cases pin that: call onCancel only when loading is true;
 * every other case reports the error as-is.
 */
function clientReturning(value: unknown, seen: string[] = []): CdpClient {
  return {
    isConnected: () => true,
    evaluate: async (expression: string) => {
      seen.push(expression);
      return value;
    },
  } as unknown as CdpClient;
}

describe('CodeBuddyExecutor.stop', () => {
  it('走 fiber onCancel，且带 loading 判据（不猜图标 / 不猜类名）', async () => {
    const seen: string[] = [];
    const exec = new CodeBuddyExecutor({ wait: async () => {} });
    exec.setClient(clientReturning({ ok: true, via: 'fiber.onCancel' }, seen));

    const result = await exec.stop('s1');

    assert.equal(result.ok, true);
    assert.equal(seen.length, 1);
    assert.match(seen[0], /__reactFiber\$/);
    assert.match(seen[0], /props\.onCancel\(\)/);
    assert.match(seen[0], /props\.loading === true/);
    assert.match(seen[0], /chat-input-module_container/);
  });

  it('没在生成：把 Not generating 原样带回，不当成功', async () => {
    const exec = new CodeBuddyExecutor({ wait: async () => {} });
    exec.setClient(clientReturning({ ok: false, error: 'Not generating' }));

    const result = await exec.stop('s2');

    assert.equal(result.ok, false);
    assert.equal(result.error, 'Not generating');
  });

  it('找不到提交按钮：Stop button not found', async () => {
    const exec = new CodeBuddyExecutor({ wait: async () => {} });
    exec.setClient(clientReturning({ ok: false, error: 'Stop button not found' }));

    const result = await exec.stop('s3');

    assert.equal(result.ok, false);
    assert.equal(result.error, 'Stop button not found');
  });

  it('onCancel 抛错：报出来，不回假成功', async () => {
    const exec = new CodeBuddyExecutor({ wait: async () => {} });
    exec.setClient(clientReturning({ ok: false, error: 'onCancel threw: boom' }));

    const result = await exec.stop('s4');

    assert.equal(result.ok, false);
    assert.match(result.error ?? '', /onCancel threw/);
  });

  it('未连接：Not connected to CodeBuddy', async () => {
    const exec = new CodeBuddyExecutor({ wait: async () => {} });

    const result = await exec.stop('s5');

    assert.equal(result.ok, false);
    assert.match(result.error ?? '', /Not connected/);
  });

  it('表达式进 iframe 取 composer 容器（和发送同源）', () => {
    assert.match(CODEBUDDY_STOP_JS, /active-frame/);
    assert.match(CODEBUDDY_STOP_JS, /scope\.querySelectorAll\('\[role="button"\], button'\)/);
  });

  it('CODEBUDDY_STOP_JS cancels the active keep-alive slot and ignores a loading hidden slot', () => {
    const dom = new JSDOM(`
      <div class="chat-body-slot chat-body-slot--hidden" data-chat-slot-active="false" inert aria-hidden="true" style="visibility: hidden">
        <div class="chat-input-module_container">
          <div id="stop-1" role="button"></div>
        </div>
      </div>
      <div class="chat-body-slot" data-chat-slot-active="true">
        <div class="chat-input-module_container">
          <div id="stop-2" role="button"></div>
        </div>
      </div>
    `, { runScripts: 'outside-only' });

    let cancel1 = 0;
    let cancel2 = 0;
    const btn1 = dom.window.document.getElementById('stop-1') as unknown as Record<string, unknown>;
    const btn2 = dom.window.document.getElementById('stop-2') as unknown as Record<string, unknown>;
    const props2 = { loading: true, onSend: () => {}, onCancel: () => { cancel2 += 1; } };
    btn1.__reactFiber$test = {
      memoizedProps: { loading: true, onSend: () => {}, onCancel: () => { cancel1 += 1; } },
      return: null,
    };
    btn2.__reactFiber$test = { memoizedProps: props2, return: null };

    const activeStop = dom.window.eval(CODEBUDDY_STOP_JS) as { ok?: boolean; via?: string };
    assert.deepEqual({ ...activeStop }, { ok: true, via: 'fiber.onCancel' });
    assert.equal(cancel2, 1);
    assert.equal(cancel1, 0);

    props2.loading = false;
    const idleStop = dom.window.eval(CODEBUDDY_STOP_JS) as { ok?: boolean; error?: string };
    assert.deepEqual({ ...idleStop }, { ok: false, error: 'Not generating' });
    assert.equal(cancel1, 0);
  });
});
