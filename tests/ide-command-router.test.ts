import type { CDPBridge } from '../packages/agent/src/cdp/bridge.js';
import type { CommandExecutorApi, CommandTarget } from '../packages/agent/src/command-router.js';
import type { HubInteraction, QuestionAnswer } from '../packages/protocol/src/index.js';
import type { CommandPayload, CommandResult } from '../packages/server/src/types.js';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  attachCommandHandlers,
  attachIdeCommandHandlers,
} from '../packages/agent/src/command-router.js';

function mockExecutor(): { calls: number; executor: CommandExecutorApi } {
  let calls = 0;
  const executor = {
    sendMessage: async (commandId: string, _text: string): Promise<CommandResult> => {
      calls += 1;
      return { commandId, ok: true };
    },
  } as unknown as CommandExecutorApi;
  return {
    get calls() {
      return calls;
    },
    executor,
  };
}

function mockBridge(activeTargetId = 'home'): CDPBridge & {
  raised: number;
  switched: string[];
  activeTargetId: string;
} {
  const bridge = {
    raised: 0,
    switched: [] as string[],
    activeTargetId,
    raiseActiveWindow() {
      bridge.raised += 1;
      return Promise.resolve();
    },
    async switchWindow(targetId: string) {
      bridge.switched.push(targetId);
      bridge.activeTargetId = targetId;
    },
  };
  return bridge as CDPBridge & { raised: number; switched: string[]; activeTargetId: string };
}

function createBus(): {
  on: (event: string, handler: (payload: CommandPayload) => void) => void;
  emit: (event: string, payload: CommandPayload) => Promise<void>;
} {
  const handlers = new Map<string, Array<(payload: CommandPayload) => unknown>>();
  return {
    on(event, handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    async emit(event, payload) {
      const list = handlers.get(event) ?? [];
      await Promise.all(list.map(handler => Promise.resolve(handler(payload))));
    },
  };
}

function targetOf(
  executor: CommandExecutorApi,
  results: CommandResult[],
  opts: { bridge?: false } = {},
): CommandTarget {
  return {
    commandExecutor: executor,
    ...(opts.bridge === false ? {} : { cdpBridge: mockBridge() }),
    emitResult: (result) => {
      results.push(result);
    },
  };
}

describe('attachIdeCommandHandlers', () => {
  it('rejects omitted ide, unknown retired-ide, and unregistered cursor slot with IDE unavailable', async () => {
    const grok = mockExecutor();
    const buddy = mockExecutor();
    const results: CommandResult[] = [];
    const bus = createBus();
    attachIdeCommandHandlers(bus.on, {
      'grok-build': targetOf(grok.executor, results, { bridge: false }),
      'codebuddy': targetOf(buddy.executor, results),
    });

    await bus.emit('command:send_message', {
      commandId: 'c1-missing',
      type: 'send_message',
      text: 'hello',
    });
    await bus.emit('command:send_message', {
      commandId: 'c1-retired',
      type: 'send_message',
      text: 'hello',
      ide: 'retired-ide' as CommandPayload['ide'],
    });
    await bus.emit('command:send_message', {
      commandId: 'c1-cursor',
      type: 'send_message',
      text: 'hello',
      ide: 'cursor',
    });

    assert.equal(grok.calls, 0);
    assert.equal(buddy.calls, 0);
    assert.deepEqual(results, [
      { commandId: 'c1-missing', ok: false, error: 'IDE unavailable: unknown' },
      { commandId: 'c1-retired', ok: false, error: 'IDE unavailable: retired-ide' },
      { commandId: 'c1-cursor', ok: false, error: 'IDE unavailable: cursor' },
    ]);
  });

  it('sends ide codebuddy only to the codebuddy executor', async () => {
    const grok = mockExecutor();
    const buddy = mockExecutor();
    const results: CommandResult[] = [];
    const bus = createBus();
    attachIdeCommandHandlers(bus.on, {
      'grok-build': targetOf(grok.executor, results, { bridge: false }),
      'codebuddy': targetOf(buddy.executor, results),
    });

    await bus.emit('command:send_message', {
      commandId: 'c2',
      type: 'send_message',
      text: 'hello',
      ide: 'codebuddy',
    });

    assert.equal(grok.calls, 0);
    assert.equal(buddy.calls, 1);
    assert.equal(results[0]?.ok, true);
  });

  it('fails when codebuddy is requested but the slot is missing', async () => {
    const grok = mockExecutor();
    const buddy = mockExecutor();
    const results: CommandResult[] = [];
    const bus = createBus();
    attachIdeCommandHandlers(bus.on, {
      'grok-build': targetOf(grok.executor, results, { bridge: false }),
    });

    await bus.emit('command:send_message', {
      commandId: 'c3',
      type: 'send_message',
      text: 'hello',
      ide: 'codebuddy',
    });

    assert.equal(grok.calls, 0);
    assert.equal(buddy.calls, 0);
    assert.equal(results[0]?.ok, false);
    assert.equal(results[0]?.error, 'IDE unavailable: codebuddy');
  });

  it('returns unsupported for get_plan_full on codebuddy without reading plan files', async () => {
    const grok = mockExecutor();
    const buddy = mockExecutor();
    const results: CommandResult[] = [];
    const bus = createBus();
    attachIdeCommandHandlers(bus.on, {
      'grok-build': targetOf(grok.executor, results, { bridge: false }),
      'codebuddy': targetOf(buddy.executor, results),
    });

    await bus.emit('command:get_plan_full', {
      commandId: 'c4',
      type: 'get_plan_full',
      planLabel: 'this-file-must-not-be-read.md',
      ide: 'codebuddy',
    });

    assert.equal(results.length, 1);
    assert.equal(results[0]?.ok, false);
    assert.equal(results[0]?.error, 'unsupported');
    assert.equal(grok.calls, 0);
    assert.equal(buddy.calls, 0);
  });

  it('allows get_plan_full on cursor (returns Plan file not found rather than unsupported)', async () => {
    const cursor = mockExecutor();
    const results: CommandResult[] = [];
    const bus = createBus();
    attachIdeCommandHandlers(bus.on, {
      cursor: targetOf(cursor.executor, results),
    });

    await bus.emit('command:get_plan_full', {
      commandId: 'c4-cursor',
      type: 'get_plan_full',
      planLabel: 'nonexistent-plan-for-router-test.md',
      ide: 'cursor',
    });

    assert.deepEqual(results, [
      { commandId: 'c4-cursor', ok: false, error: 'Plan file not found' },
    ]);
    assert.equal(cursor.calls, 0);
  });

  it('routes set_permission_mode with its canonical permission id, rejects invalid ids, and refreshes state', async () => {
    const calls: string[] = [];
    let refreshed = 0;
    const executor = {
      setPermissionMode: async (commandId: string, permissionId: string): Promise<CommandResult> => {
        calls.push(permissionId);
        return { commandId, ok: true };
      },
    } as unknown as CommandExecutorApi;
    const results: CommandResult[] = [];
    const bus = createBus();
    attachIdeCommandHandlers(bus.on, {
      codebuddy: {
        ...targetOf(executor, results),
        refreshState: async () => {
          refreshed += 1;
        },
      },
    });

    await bus.emit('command:set_permission_mode', {
      commandId: 'permission-1',
      ide: 'codebuddy',
      permissionId: 'full-access',
    });
    assert.deepEqual(calls, ['full-access']);
    assert.equal(results[0]?.ok, true);
    assert.equal(refreshed, 1);

    await bus.emit('command:set_permission_mode', {
      commandId: 'permission-2',
      ide: 'codebuddy',
    });
    assert.deepEqual(calls, ['full-access']);
    assert.equal(results[1]?.ok, false);
    assert.match(results[1]?.error ?? '', /permissionId/);

    await bus.emit('command:set_permission_mode', {
      commandId: 'permission-3',
      ide: 'codebuddy',
      permissionId: '   ' as CommandPayload['permissionId'],
    });
    await bus.emit('command:set_permission_mode', {
      commandId: 'permission-4',
      ide: 'codebuddy',
      permissionId: 'access' as CommandPayload['permissionId'],
    });
    assert.deepEqual(calls, ['full-access']);
    assert.equal(results[2]?.ok, false);
    assert.equal(results[3]?.ok, false);
  });

  it('routes Hub permission ids + inherit and triggers refreshState after Hub command:set_model', async () => {
    const permCalls: string[] = [];
    const modelCalls: string[] = [];
    let refreshed = 0;
    const executor = {
      setPermissionMode: async (commandId: string, permissionId: string): Promise<CommandResult> => {
        permCalls.push(permissionId);
        return { commandId, ok: true };
      },
      setModel: async (commandId: string, modelId: string): Promise<CommandResult> => {
        modelCalls.push(modelId);
        return { commandId, ok: true };
      },
    } as unknown as CommandExecutorApi;
    const results: CommandResult[] = [];
    const bus = createBus();
    attachIdeCommandHandlers(bus.on, {
      antigravity: {
        commandExecutor: executor,
        emitResult: r => results.push(r),
        refreshState: async () => {
          refreshed += 1;
        },
      },
    });

    await bus.emit('command:set_permission_mode', { commandId: 'p1', ide: 'antigravity', permissionId: 'request-review' });
    await bus.emit('command:set_permission_mode', { commandId: 'p2', ide: 'antigravity', permissionId: 'auto' });
    await bus.emit('command:set_permission_mode', { commandId: 'p3', ide: 'antigravity', permissionId: 'turbo' });
    await bus.emit('command:set_permission_mode', { commandId: 'p4', ide: 'antigravity', permissionId: 'inherit' });
    await bus.emit('command:set_model', { commandId: 'm1', ide: 'antigravity', modelId: 'MODEL_PLACEHOLDER_M535' });

    assert.deepEqual(permCalls, ['request-review', 'auto', 'turbo', 'inherit']);
    assert.deepEqual(modelCalls, ['MODEL_PLACEHOLDER_M535']);
    assert.equal(results.every(r => r.ok), true);
    assert.equal(refreshed, 5);
  });
});

describe('attachCommandHandlers', () => {
  it('does not raise when the tab click succeeds', async () => {
    const results: CommandResult[] = [];
    const bridge = mockBridge();
    const executor = {
      switchTab: async (commandId: string): Promise<CommandResult> => ({
        commandId,
        ok: true,
        data: { occluded: false },
      }),
    } as unknown as CommandExecutorApi;
    const bus = createBus();
    attachCommandHandlers(bus.on, {
      commandExecutor: executor,
      cdpBridge: bridge,
      emitResult: (result) => {
        results.push(result);
      },
    });

    await bus.emit('command:switch_tab', {
      commandId: 't1',
      type: 'switch_tab',
      tabTitle: 'Other chat',
    });

    assert.equal(results[0]?.ok, true);
    assert.equal(bridge.raised, 0);
  });

  it('does not raise after a successful click even if the page was occluded', async () => {
    const results: CommandResult[] = [];
    const bridge = mockBridge();
    const executor = {
      switchTab: async (commandId: string): Promise<CommandResult> => ({
        commandId,
        ok: true,
        data: { occluded: true },
      }),
    } as unknown as CommandExecutorApi;
    const bus = createBus();
    attachCommandHandlers(bus.on, {
      commandExecutor: executor,
      cdpBridge: bridge,
      emitResult: (result) => {
        results.push(result);
      },
    });

    await bus.emit('command:switch_tab', {
      commandId: 't2',
      type: 'switch_tab',
      tabTitle: 'Other chat',
    });

    assert.equal(results[0]?.ok, true);
    assert.equal(bridge.raised, 0);
  });

  it('raises once and retries when the tab is not found', async () => {
    const results: CommandResult[] = [];
    const bridge = mockBridge();
    let attempts = 0;
    const executor = {
      switchTab: async (commandId: string): Promise<CommandResult> => {
        attempts += 1;
        if (attempts === 1) {
          return { commandId, ok: false, error: 'Tab not found: Other chat' };
        }
        return { commandId, ok: true, data: { occluded: false } };
      },
    } as unknown as CommandExecutorApi;
    const bus = createBus();
    attachCommandHandlers(bus.on, {
      commandExecutor: executor,
      cdpBridge: bridge,
      emitResult: (result) => {
        results.push(result);
      },
    });

    await bus.emit('command:switch_tab', {
      commandId: 't-miss',
      type: 'switch_tab',
      tabTitle: 'Other chat',
    });

    assert.equal(results[0]?.ok, true);
    assert.equal(attempts, 2);
    assert.equal(bridge.raised, 1);
  });

  it('switches to the tab window before clicking the tab', async () => {
    const order: string[] = [];
    const results: CommandResult[] = [];
    const bridge = mockBridge('home');
    bridge.switchWindow = async (targetId: string) => {
      order.push(`window:${targetId}`);
      bridge.switched.push(targetId);
      bridge.activeTargetId = targetId;
    };
    const executor = {
      switchTab: async (commandId: string, title: string): Promise<CommandResult> => {
        order.push(`tab:${title}`);
        return { commandId, ok: true, data: { occluded: false } };
      },
    } as unknown as CommandExecutorApi;
    const bus = createBus();
    attachCommandHandlers(bus.on, {
      commandExecutor: executor,
      cdpBridge: bridge,
      emitResult: (result) => {
        results.push(result);
      },
    });

    await bus.emit('command:switch_tab', {
      commandId: 't-win',
      type: 'switch_tab',
      tabTitle: 'Other chat',
      windowId: 'other',
    });

    assert.equal(results[0]?.ok, true);
    assert.deepEqual(order, ['window:other', 'tab:Other chat']);
  });

  it('does not switch window when the tab is already on the active window', async () => {
    const results: CommandResult[] = [];
    const bridge = mockBridge('home');
    const executor = {
      switchTab: async (commandId: string): Promise<CommandResult> => ({
        commandId,
        ok: true,
        data: { occluded: false },
      }),
    } as unknown as CommandExecutorApi;
    const bus = createBus();
    attachCommandHandlers(bus.on, {
      commandExecutor: executor,
      cdpBridge: bridge,
      emitResult: (result) => {
        results.push(result);
      },
    });

    await bus.emit('command:switch_tab', {
      commandId: 't-same',
      type: 'switch_tab',
      tabTitle: 'This chat',
      windowId: 'home',
    });

    assert.equal(results[0]?.ok, true);
    assert.deepEqual(bridge.switched, []);
  });

  it('does not raise before send_message when the composer is already there', async () => {
    const order: string[] = [];
    const bridge = mockBridge();
    bridge.raiseActiveWindow = () => {
      order.push('raise');
      bridge.raised += 1;
      return Promise.resolve();
    };
    const executor = {
      sendMessage: async (commandId: string): Promise<CommandResult> => {
        order.push('send');
        return { commandId, ok: true };
      },
    } as unknown as CommandExecutorApi;
    const events: string[] = [];
    const results: CommandResult[] = [];
    const bus = createBus();
    attachCommandHandlers(bus.on, {
      commandExecutor: executor,
      cdpBridge: bridge,
      pauseLive: () => events.push('pause'),
      resumeLive: () => events.push('resume'),
      emitResult: (result) => {
        results.push(result);
      },
    });

    await bus.emit('command:send_message', {
      commandId: 's1',
      type: 'send_message',
      text: 'hello',
    });

    assert.equal(results[0]?.ok, true);
    assert.deepEqual(order, ['send']);
    assert.equal(bridge.raised, 0);
    assert.deepEqual(events, ['pause', 'resume']);
  });

  it('raises once and retries send when the composer is missing', async () => {
    const results: CommandResult[] = [];
    const bridge = mockBridge();
    let attempts = 0;
    const executor = {
      sendMessage: async (commandId: string): Promise<CommandResult> => {
        attempts += 1;
        if (attempts === 1) {
          return { commandId, ok: false, error: 'Chat composer not found (refusing terminal input)' };
        }
        return { commandId, ok: true };
      },
    } as unknown as CommandExecutorApi;
    const bus = createBus();
    attachCommandHandlers(bus.on, {
      commandExecutor: executor,
      cdpBridge: bridge,
      emitResult: (result) => {
        results.push(result);
      },
    });

    await bus.emit('command:send_message', {
      commandId: 's-miss',
      type: 'send_message',
      text: 'hello',
    });

    assert.equal(results[0]?.ok, true);
    assert.equal(attempts, 2);
    assert.equal(bridge.raised, 1);
  });

  it('send_message lands on the requested window and tab before typing', async () => {
    const order: string[] = [];
    const bridge = mockBridge('home');
    const executor = {
      switchTab: async (commandId: string, tabTitle: string): Promise<CommandResult> => {
        order.push(`tab:${tabTitle}@${bridge.activeTargetId}`);
        return { commandId, ok: true, data: { occluded: false } };
      },
      sendMessage: async (commandId: string): Promise<CommandResult> => {
        order.push(`send@${bridge.activeTargetId}`);
        return { commandId, ok: true };
      },
    } as unknown as CommandExecutorApi;
    const results: CommandResult[] = [];
    const bus = createBus();
    attachCommandHandlers(bus.on, {
      commandExecutor: executor,
      cdpBridge: bridge,
      emitResult: (result) => {
        results.push(result);
      },
    });

    await bus.emit('command:send_message', {
      commandId: 's-land',
      type: 'send_message',
      text: 'hello',
      windowId: 'other',
      tabTitle: 'This chat',
      selectorPath: 'sp1',
    });

    assert.equal(results[0]?.ok, true);
    assert.deepEqual(order, ['tab:This chat@other', 'send@other']);
    assert.deepEqual(bridge.switched, ['other']);
  });

  it('stop lands on the requested chat before stopping it', async () => {
    const order: string[] = [];
    const bridge = mockBridge('home');
    const executor = {
      switchTab: async (commandId: string, tabTitle: string): Promise<CommandResult> => {
        order.push(`tab:${tabTitle}@${bridge.activeTargetId}`);
        return { commandId, ok: true, data: { occluded: false } };
      },
      stop: async (commandId: string): Promise<CommandResult> => {
        order.push(`stop@${bridge.activeTargetId}`);
        return { commandId, ok: true };
      },
    } as unknown as CommandExecutorApi;
    const results: CommandResult[] = [];
    const bus = createBus();
    attachCommandHandlers(bus.on, {
      commandExecutor: executor,
      cdpBridge: bridge,
      emitResult: (result) => {
        results.push(result);
      },
    });

    await bus.emit('command:stop', {
      commandId: 'x-land',
      type: 'stop',
      windowId: 'other',
      tabTitle: 'Running chat',
    });

    assert.equal(results[0]?.ok, true);
    // Background running session: switch to that one first, then stop — otherwise we stop whichever the IDE currently shows
    assert.deepEqual(order, ['tab:Running chat@other', 'stop@other']);
    assert.deepEqual(bridge.switched, ['other']);
  });

  it('stop without a target stops the active chat in place', async () => {
    const order: string[] = [];
    const bridge = mockBridge();
    const executor = {
      switchTab: async (): Promise<CommandResult> => {
        throw new Error('must not switch without a target');
      },
      stop: async (commandId: string): Promise<CommandResult> => {
        order.push('stop');
        return { commandId, ok: true };
      },
    } as unknown as CommandExecutorApi;
    const results: CommandResult[] = [];
    const bus = createBus();
    attachCommandHandlers(bus.on, {
      commandExecutor: executor,
      cdpBridge: bridge,
      emitResult: (result) => {
        results.push(result);
      },
    });

    await bus.emit('command:stop', { commandId: 'x-inplace', type: 'stop' });

    assert.equal(results[0]?.ok, true);
    assert.deepEqual(order, ['stop']);
    assert.equal(bridge.raised, 0);
  });

  it('waits for CodeBuddy live reconnect after switching windows before send', async () => {
    const order: string[] = [];
    const bridge = mockBridge('home');
    let live = false;
    const executor = {
      switchTab: async (commandId: string): Promise<CommandResult> => {
        order.push(live ? 'tab-ready' : 'tab-early');
        return { commandId, ok: true, data: { occluded: false } };
      },
      sendMessage: async (commandId: string): Promise<CommandResult> => {
        order.push(live ? 'send-ready' : 'send-early');
        return { commandId, ok: true };
      },
    } as unknown as CommandExecutorApi;
    const results: CommandResult[] = [];
    const bus = createBus();
    attachCommandHandlers(bus.on, {
      commandExecutor: executor,
      cdpBridge: bridge,
      waitUntilReady: async () => {
        order.push('wait');
        live = true;
        return true;
      },
      emitResult: (result) => {
        results.push(result);
      },
    });

    await bus.emit('command:send_message', {
      commandId: 's-wait',
      type: 'send_message',
      text: 'hello',
      ide: 'codebuddy',
      windowId: 'other',
      tabTitle: 'Buddy chat',
    });

    assert.equal(results[0]?.ok, true);
    assert.deepEqual(order, ['wait', 'tab-ready', 'send-ready']);
  });

  it('does not type when CodeBuddy is still disconnected after a window switch', async () => {
    let sent = 0;
    const executor = {
      switchTab: async (): Promise<CommandResult> => {
        throw new Error('must not click tab before live client');
      },
      sendMessage: async (): Promise<CommandResult> => {
        sent += 1;
        return { commandId: 's-dead', ok: true };
      },
    } as unknown as CommandExecutorApi;
    const results: CommandResult[] = [];
    const bus = createBus();
    attachCommandHandlers(bus.on, {
      commandExecutor: executor,
      cdpBridge: mockBridge('home'),
      waitUntilReady: async () => false,
      emitResult: (result) => {
        results.push(result);
      },
    });

    await bus.emit('command:send_message', {
      commandId: 's-dead',
      type: 'send_message',
      text: 'hello',
      ide: 'codebuddy',
      windowId: 'other',
      tabTitle: 'Buddy chat',
    });

    assert.equal(sent, 0);
    assert.equal(results[0]?.ok, false);
    assert.equal(results[0]?.error, 'Not connected to CodeBuddy');
  });

  it('send_message does not type when the tab is not in an open sidebar', async () => {
    let sent = 0;
    const executor = {
      switchTab: async (commandId: string): Promise<CommandResult> => ({
        commandId,
        ok: false,
        error: 'Tab not found: Ghost chat',
      }),
      sendMessage: async (commandId: string): Promise<CommandResult> => {
        sent += 1;
        return { commandId, ok: true };
      },
    } as unknown as CommandExecutorApi;
    const results: CommandResult[] = [];
    const bus = createBus();
    attachCommandHandlers(bus.on, {
      commandExecutor: executor,
      cdpBridge: mockBridge(),
      emitResult: (result) => {
        results.push(result);
      },
    });

    await bus.emit('command:send_message', {
      commandId: 's-ghost',
      type: 'send_message',
      text: 'hello',
      windowId: 'home',
      tabTitle: 'Ghost chat',
    });

    assert.equal(sent, 0);
    assert.equal(results[0]?.ok, false);
    assert.match(results[0]?.error || '', /Tab not found: Ghost chat/);
  });

  it('runs a send after an in-flight tab switch on the same IDE', async () => {
    const order: string[] = [];
    let releaseSwitch: () => void = () => {};
    const switchGate = new Promise<void>((resolve) => {
      releaseSwitch = resolve;
    });
    const executor = {
      switchTab: async (commandId: string): Promise<CommandResult> => {
        order.push('switch-start');
        await switchGate;
        order.push('switch-end');
        return { commandId, ok: true, data: { occluded: false } };
      },
      sendMessage: async (commandId: string): Promise<CommandResult> => {
        order.push('send');
        return { commandId, ok: true };
      },
    } as unknown as CommandExecutorApi;
    const bus = createBus();
    attachCommandHandlers(bus.on, targetOf(executor, []));

    const switchP = bus.emit('command:switch_tab', {
      commandId: 'sw',
      type: 'switch_tab',
      tabTitle: 'Other chat',
    });
    const sendP = bus.emit('command:send_message', {
      commandId: 'sm',
      type: 'send_message',
      text: 'hello',
    });
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(order, ['switch-start']);
    releaseSwitch();
    await Promise.all([switchP, sendP]);
    assert.deepEqual(order, ['switch-start', 'switch-end', 'send']);
  });

  it('activates the current session after switching windows', async () => {
    const order: string[] = [];
    const results: CommandResult[] = [];
    const bridge = mockBridge('home');
    const executor = {
      activateCurrentTab: async (commandId: string): Promise<CommandResult> => {
        order.push(`activate:${bridge.activeTargetId}`);
        return { commandId, ok: true, data: { activated: true, title: 'Current chat' } };
      },
    } as unknown as CommandExecutorApi;
    const bus = createBus();
    attachCommandHandlers(bus.on, {
      commandExecutor: executor,
      cdpBridge: bridge,
      emitResult: (result) => {
        results.push(result);
      },
    });

    await bus.emit('command:switch_window', {
      commandId: 'w1',
      type: 'switch_tab',
      windowId: 'other',
    });

    assert.equal(results[0]?.ok, true);
    assert.deepEqual(bridge.switched, ['other']);
    assert.deepEqual(order, ['activate:other']);
  });

  it('does not activate a session when switch_window fails', async () => {
    const order: string[] = [];
    const results: CommandResult[] = [];
    const bridge = mockBridge('home');
    bridge.switchWindow = async () => {
      throw new Error('no such window');
    };
    const executor = {
      activateCurrentTab: async (): Promise<CommandResult> => {
        order.push('activate');
        return { commandId: 'w2', ok: true };
      },
    } as unknown as CommandExecutorApi;
    const bus = createBus();
    attachCommandHandlers(bus.on, {
      commandExecutor: executor,
      cdpBridge: bridge,
      emitResult: (result) => {
        results.push(result);
      },
    });

    await bus.emit('command:switch_window', {
      commandId: 'w2',
      type: 'switch_tab',
      windowId: 'missing',
    });

    assert.equal(results[0]?.ok, false);
    assert.deepEqual(order, []);
  });

  it('still delivers a payload without ide to the single target', async () => {
    const cursor = mockExecutor();
    const results: CommandResult[] = [];
    const bus = createBus();
    attachCommandHandlers(bus.on, targetOf(cursor.executor, results));

    await bus.emit('command:send_message', {
      commandId: 'legacy',
      type: 'send_message',
      text: 'hello',
    });

    assert.equal(cursor.calls, 1);
    assert.equal(results[0]?.ok, true);
  });

  it('passes the allowlist selectorPath through approve_all', async () => {
    // On the web, Run / Always Run are two buttons; the allowlist one cannot be found by copy ("Always Run 'pnpm'"),
    // so the selectorPath the user clicked must be passed through to the executor.
    const calls: Array<{ commandId: string; selectorPath?: string }> = [];
    const results: CommandResult[] = [];
    const executor = {
      approveAll: async (commandId: string, selectorPath?: string): Promise<CommandResult> => {
        calls.push({ commandId, selectorPath });
        return { commandId, ok: true };
      },
    } as unknown as CommandExecutorApi;
    const bus = createBus();
    attachCommandHandlers(bus.on, targetOf(executor, results));

    await bus.emit('command:approve_all', {
      commandId: 'aa1',
      type: 'approve_all',
      selectorPath: '#always-run',
    });

    assert.deepEqual(calls, [{ commandId: 'aa1', selectorPath: '#always-run' }]);
    assert.equal(results[0]?.ok, true);
  });

  it('keeps approve_all working for clients that send no selectorPath', async () => {
    const calls: Array<{ commandId: string; selectorPath?: string }> = [];
    const results: CommandResult[] = [];
    const executor = {
      approveAll: async (commandId: string, selectorPath?: string): Promise<CommandResult> => {
        calls.push({ commandId, selectorPath });
        return { commandId, ok: true };
      },
    } as unknown as CommandExecutorApi;
    const bus = createBus();
    attachCommandHandlers(bus.on, targetOf(executor, results));

    await bus.emit('command:approve_all', {
      commandId: 'aa2',
      type: 'approve_all',
    });

    assert.deepEqual(calls, [{ commandId: 'aa2', selectorPath: undefined }]);
    assert.equal(results[0]?.ok, true);
  });

  it('clicks the selector for a CDP approval', async () => {
    const selectors: string[] = [];
    const results: CommandResult[] = [];
    const executor = {
      clickApproval: async (commandId: string, selectorPath: string): Promise<CommandResult> => {
        selectors.push(selectorPath);
        return { commandId, ok: true };
      },
    } as unknown as CommandExecutorApi;
    const bus = createBus();
    attachCommandHandlers(bus.on, targetOf(executor, results));

    await bus.emit('command:approve', {
      commandId: 'cdp-approve',
      type: 'approve',
      selectorPath: '#accept',
      approvalId: 'ap-cdp',
    });

    assert.deepEqual(selectors, ['#accept']);
    assert.equal(results[0]?.ok, true);
  });

  it('refuses an unresolvable approvalId instead of clicking an empty selector', async () => {
    let clicked = 0;
    const results: CommandResult[] = [];
    const executor = {
      clickApproval: async (commandId: string): Promise<CommandResult> => {
        clicked += 1;
        return { commandId, ok: true };
      },
    } as unknown as CommandExecutorApi;
    const bus = createBus();
    // CDP targets have no Hub interaction resolver: approvalId alone cannot be clicked.
    attachCommandHandlers(bus.on, targetOf(executor, results));

    await bus.emit('command:approve', {
      commandId: 'cdp-approval-id-only',
      type: 'approve',
      approvalId: 'ap-unresolved',
    });

    assert.equal(clicked, 0);
    assert.equal(results[0]?.ok, false);
    assert.equal(results[0]?.error, 'Missing commandId or approval target');
  });
});

/**
 * Hub slots (antigravity) have no CDP bridge: no window switching, no raise,
 * no DOM selectors. Commands address a session by composerId and an approval /
 * question by the Hub interaction coordinates the poller produced.
 */
describe('attachCommandHandlers without a cdpBridge', () => {
  const interaction: HubInteraction = {
    transport: 'hub',
    conversationId: 'conv-1',
    trajectoryId: 'traj-1',
    stepIndex: 4,
    kind: 'run_command',
  };
  const questionInteraction: HubInteraction = {
    transport: 'hub',
    conversationId: 'conv-1',
    trajectoryId: 'traj-1',
    stepIndex: 5,
    kind: 'ask_question',
    question: 'Which one?',
  };
  const answers: QuestionAnswer[] = [{ question: 'Which one?', selectedOptionIds: ['opt-1'] }];

  it('switches tab by composerId without touching a bridge', async () => {
    const calls: Array<{
      commandId: string;
      title: string;
      selectorPath?: string;
      composerId?: string;
      sameTitleIndex?: number;
      section?: string;
    }> = [];
    const executor = {
      switchTab: async (
        commandId: string,
        title: string,
        selectorPath?: string,
        opts?: { composerId?: string; sameTitleIndex?: number; section?: string },
      ): Promise<CommandResult> => {
        calls.push({
          commandId,
          title,
          selectorPath,
          composerId: opts?.composerId,
          sameTitleIndex: opts?.sameTitleIndex,
          section: opts?.section,
        });
        return { commandId, ok: true };
      },
    } as unknown as CommandExecutorApi;
    const results: CommandResult[] = [];
    const bus = createBus();
    attachCommandHandlers(bus.on, targetOf(executor, results, { bridge: false }));

    await bus.emit('command:switch_tab', {
      commandId: 'h-switch',
      type: 'switch_tab',
      tabTitle: 'Hub chat',
      composerId: 'conv-1',
      windowId: 'hub',
    });

    assert.equal(results[0]?.ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.commandId, 'h-switch');
    assert.equal(calls[0]?.title, 'Hub chat');
    assert.equal(calls[0]?.selectorPath, undefined);
    assert.equal(calls[0]?.composerId, 'conv-1');
    assert.equal(calls[0]?.sameTitleIndex, undefined);
    assert.equal(calls[0]?.section, undefined);
  });

  it('sends plain text without a cdpBridge', async () => {
    const calls: Array<{ commandId: string; text: string }> = [];
    const executor = {
      sendMessage: async (commandId: string, text: string): Promise<CommandResult> => {
        calls.push({ commandId, text });
        return { commandId, ok: true };
      },
    } as unknown as CommandExecutorApi;
    const results: CommandResult[] = [];
    const bus = createBus();
    attachCommandHandlers(bus.on, targetOf(executor, results, { bridge: false }));

    await bus.emit('command:send_message', {
      commandId: 'h-send',
      type: 'send_message',
      text: 'hello hub',
    });

    assert.deepEqual(calls, [{ commandId: 'h-send', text: 'hello hub' }]);
    assert.equal(results[0]?.ok, true);
  });

  it('fails attachments without a cdpBridge instead of typing a path', async () => {
    let sent = 0;
    const executor = {
      sendMessage: async (commandId: string): Promise<CommandResult> => {
        sent += 1;
        return { commandId, ok: true };
      },
    } as unknown as CommandExecutorApi;
    const results: CommandResult[] = [];
    const bus = createBus();
    attachCommandHandlers(bus.on, targetOf(executor, results, { bridge: false }));

    await bus.emit('command:send_message', {
      commandId: 'h-attach',
      type: 'send_message',
      text: 'look',
      attachments: [{ name: 'shot.png', size: 4, data: 'AAAA' }],
    });

    assert.equal(sent, 0);
    assert.equal(results[0]?.ok, false);
    assert.match(results[0]?.error ?? '', /Attachments are not supported/);
  });

  it('passes approvalId and interaction to clickApproval', async () => {
    const calls: Array<{ selectorPath: string; opts?: unknown }> = [];
    const executor = {
      clickApproval: async (
        commandId: string,
        selectorPath: string,
        opts?: unknown,
      ): Promise<CommandResult> => {
        calls.push({ selectorPath, opts });
        return { commandId, ok: true };
      },
    } as unknown as CommandExecutorApi;
    const results: CommandResult[] = [];
    const bus = createBus();
    attachCommandHandlers(bus.on, targetOf(executor, results, { bridge: false }));

    await bus.emit('command:approve', {
      commandId: 'h-approve',
      type: 'approve',
      selectorPath: 'hub:allow',
      approvalId: 'ap-1',
      interaction,
    });

    assert.deepEqual(calls, [{ selectorPath: 'hub:allow', opts: { approvalId: 'ap-1', interaction } }]);
    assert.equal(results[0]?.ok, true);
  });

  it('resolves the interaction through CommandTarget.interactions', async () => {
    const seen: string[] = [];
    const calls: Array<{ opts?: unknown }> = [];
    const executor = {
      clickApproval: async (
        commandId: string,
        _selectorPath: string,
        opts?: unknown,
      ): Promise<CommandResult> => {
        calls.push({ opts });
        return { commandId, ok: true };
      },
    } as unknown as CommandExecutorApi;
    const results: CommandResult[] = [];
    const target = targetOf(executor, results, { bridge: false });
    target.interactions = (id) => {
      seen.push(id);
      return interaction;
    };
    const bus = createBus();
    attachCommandHandlers(bus.on, target);

    await bus.emit('command:approve', {
      commandId: 'h-approve-resolve',
      type: 'approve',
      selectorPath: 'hub:allow',
      approvalId: 'ap-9',
    });

    assert.deepEqual(seen, ['ap-9']);
    assert.deepEqual(calls, [{ opts: { approvalId: 'ap-9', interaction } }]);
    assert.equal(results[0]?.ok, true);
  });

  it('passes approvalId and interaction to reject', async () => {
    const calls: Array<{ selectorPath: string; opts?: unknown }> = [];
    const executor = {
      reject: async (
        commandId: string,
        selectorPath: string,
        opts?: unknown,
      ): Promise<CommandResult> => {
        calls.push({ selectorPath, opts });
        return { commandId, ok: true };
      },
    } as unknown as CommandExecutorApi;
    const results: CommandResult[] = [];
    const bus = createBus();
    attachCommandHandlers(bus.on, targetOf(executor, results, { bridge: false }));

    await bus.emit('command:reject', {
      commandId: 'h-reject',
      type: 'reject',
      selectorPath: 'hub:deny',
      approvalId: 'ap-2',
      interaction,
    });

    assert.deepEqual(calls, [{ selectorPath: 'hub:deny', opts: { approvalId: 'ap-2', interaction } }]);
    assert.equal(results[0]?.ok, true);
  });

  it('passes approvalId and interaction to approveAll', async () => {
    const calls: Array<{ selectorPath?: string; opts?: unknown }> = [];
    const executor = {
      approveAll: async (
        commandId: string,
        selectorPath?: string,
        opts?: unknown,
      ): Promise<CommandResult> => {
        calls.push({ selectorPath, opts });
        return { commandId, ok: true };
      },
    } as unknown as CommandExecutorApi;
    const results: CommandResult[] = [];
    const bus = createBus();
    attachCommandHandlers(bus.on, targetOf(executor, results, { bridge: false }));

    await bus.emit('command:approve_all', {
      commandId: 'h-approve-all',
      type: 'approve_all',
      approvalId: 'ap-3',
      interaction,
    });

    assert.deepEqual(calls, [{ selectorPath: undefined, opts: { approvalId: 'ap-3', interaction } }]);
    assert.equal(results[0]?.ok, true);
  });

  it('passes interaction and answers to clickAction', async () => {
    const calls: Array<{ selectorPath: string; label?: string; opts?: unknown }> = [];
    const executor = {
      clickAction: async (
        commandId: string,
        selectorPath: string,
        label?: string,
        opts?: unknown,
      ): Promise<CommandResult> => {
        calls.push({ selectorPath, label, opts });
        return { commandId, ok: true };
      },
    } as unknown as CommandExecutorApi;
    const results: CommandResult[] = [];
    const bus = createBus();
    attachCommandHandlers(bus.on, targetOf(executor, results, { bridge: false }));

    await bus.emit('command:click_action', {
      commandId: 'h-action',
      type: 'click_action',
      actionLabel: 'Submit',
      interaction: questionInteraction,
      answers,
    });

    assert.deepEqual(calls, [{
      selectorPath: '',
      label: 'Submit',
      opts: { interaction: questionInteraction, answers },
    }]);
    assert.equal(results[0]?.ok, true);
  });

  it('returns unsupported for switch_window', async () => {
    const executor = {} as unknown as CommandExecutorApi;
    const results: CommandResult[] = [];
    const bus = createBus();
    attachCommandHandlers(bus.on, targetOf(executor, results, { bridge: false }));

    await bus.emit('command:switch_window', {
      commandId: 'h-window',
      type: 'switch_window',
      windowId: 'hub',
    });

    assert.equal(results[0]?.ok, false);
    assert.equal(results[0]?.error, 'unsupported');
  });

  it('creates a new chat without a cdpBridge', async () => {
    const calls: string[] = [];
    const executor = {
      newChat: async (commandId: string): Promise<CommandResult> => {
        calls.push('newChat');
        return { commandId, ok: true };
      },
    } as unknown as CommandExecutorApi;
    const results: CommandResult[] = [];
    const bus = createBus();
    attachCommandHandlers(bus.on, targetOf(executor, results, { bridge: false }));

    await bus.emit('command:new_chat', {
      commandId: 'h-new',
      type: 'new_chat',
      windowId: 'hub',
    });

    assert.deepEqual(calls, ['newChat']);
    assert.equal(results[0]?.ok, true);
  });

  it('stops the conversation by composerId without a cdpBridge', async () => {
    const calls: string[] = [];
    const executor = {
      switchTab: async (
        commandId: string,
        _title: string,
        _selectorPath?: string,
        opts?: { composerId?: string },
      ): Promise<CommandResult> => {
        calls.push(`tab:${opts?.composerId ?? ''}`);
        return { commandId, ok: true };
      },
      stop: async (commandId: string): Promise<CommandResult> => {
        calls.push('stop');
        return { commandId, ok: true };
      },
    } as unknown as CommandExecutorApi;
    const results: CommandResult[] = [];
    const bus = createBus();
    attachCommandHandlers(bus.on, targetOf(executor, results, { bridge: false }));

    await bus.emit('command:stop', {
      commandId: 'h-stop',
      type: 'stop',
      windowId: 'hub',
      composerId: 'conv-1',
    });

    assert.deepEqual(calls, ['tab:conv-1', 'stop']);
    assert.equal(results[0]?.ok, true);
  });

  it('passes explicit composerId to sendMessage and stop, skips switchTab when composerId is absent on empty Hub, and triggers refreshState after Hub mutations', async () => {
    const calls: string[] = [];
    let refreshes = 0;
    const executor = {
      switchTab: async (commandId: string, _t: string, _sp?: string, opts?: { composerId?: string }): Promise<CommandResult> => {
        calls.push(`switch:${opts?.composerId ?? ''}`);
        return { commandId, ok: true };
      },
      sendMessage: async (commandId: string, text: string, opts?: { composerId?: string }): Promise<CommandResult> => {
        calls.push(`send:${opts?.composerId ?? 'none'}:${text}`);
        return { commandId, ok: true };
      },
      stop: async (commandId: string, opts?: { composerId?: string }): Promise<CommandResult> => {
        calls.push(`stop:${opts?.composerId ?? 'none'}`);
        return { commandId, ok: true };
      },
      clickApproval: async (commandId: string): Promise<CommandResult> => {
        calls.push('approve');
        return { commandId, ok: true };
      },
    } as unknown as CommandExecutorApi;
    const results: CommandResult[] = [];
    const bus = createBus();
    attachCommandHandlers(bus.on, {
      ...targetOf(executor, results, { bridge: false }),
      refreshState: async () => {
        refreshes += 1;
      },
    });

    // Empty Hub send (windowId/tabTitle set, composerId absent): skips switchTab, calls sendMessage directly.
    await bus.emit('command:send_message', {
      commandId: 'h-empty-send',
      type: 'send_message',
      windowId: 'hub',
      tabTitle: 'Antigravity Hub',
      text: 'first message',
    });
    // Targeted send & stop pass composerId explicitly.
    await bus.emit('command:send_message', {
      commandId: 'h-targeted-send',
      type: 'send_message',
      windowId: 'hub',
      composerId: 'conv-7',
      text: 'hi',
    });
    await bus.emit('command:stop', {
      commandId: 'h-targeted-stop',
      type: 'stop',
      windowId: 'hub',
      composerId: 'conv-7',
    });
    await bus.emit('command:approve', {
      commandId: 'h-targeted-approve',
      type: 'approve',
      interaction,
    });

    assert.deepEqual(calls, [
      'send:none:first message',
      'switch:conv-7',
      'send:conv-7:hi',
      'switch:conv-7',
      'stop:conv-7',
      'approve',
    ]);
    assert.equal(refreshes, 4);
    assert.ok(results.every(r => r.ok));
  });

  it('forwards windowId to newChat on hub-api slots', async () => {
    const seen: Array<{ section?: string; windowId?: string } | undefined> = [];
    const executor = {
      newChat: async (commandId: string, opts?: { section?: string; windowId?: string }): Promise<CommandResult> => {
        seen.push(opts);
        return { commandId, ok: true };
      },
    } as unknown as CommandExecutorApi;
    const results: CommandResult[] = [];
    const bus = createBus();
    attachCommandHandlers(bus.on, targetOf(executor, results, { bridge: false }));

    await bus.emit('command:new_chat', {
      commandId: 'nc-1',
      type: 'new_chat',
      windowId: 'hub:project:proj-xyz',
    });

    assert.equal(results[0]?.ok, true);
    assert.deepEqual(seen, [{ section: undefined, windowId: 'hub:project:proj-xyz' }]);
  });
});
