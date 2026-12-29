import type { CursorState, MachineInfo } from '../packages/web/src/net/protocol.js';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  applyMachineCollapsed,
  collapsedPendingApprovals,
  createCollapseController,
  createCollapseTracker,
} from '../packages/web/src/lib/machine-collapse.js';

function makeMachine(overrides: Partial<MachineInfo> = {}): MachineInfo {
  return {
    agentId: 'agent-a',
    hostname: 'Mac-mini.local',
    connected: true,
    lastSeenAt: 1,
    ...overrides,
  };
}

function makeLiveIde(pendingCount: number): CursorState {
  return {
    connected: true,
    status: 'idle',
    messages: [],
    pendingApprovals: Array.from({ length: pendingCount }, (_, i) => ({
      id: `a-${i}`,
      type: 'command',
      text: `cmd ${i}`,
      actions: [],
    })),
    inputAvailable: true,
    chatTabs: [],
    windows: [],
    mode: { current: 'agent', available: [] },
    model: { current: 'auto', available: [] },
  } as unknown as CursorState;
}

describe('applyMachineCollapsed', () => {
  it('sets collapsed on the target machine without mutating others', () => {
    const a = makeMachine({ agentId: 'agent-a' });
    const b = makeMachine({ agentId: 'agent-b', collapsed: true });
    const list = [a, b];

    const next = applyMachineCollapsed(list, 'agent-a', true);
    assert.notEqual(next, list);
    assert.equal(next[0].collapsed, true);
    assert.equal(next[1], b, '未改动的机器保持原引用');
    assert.equal(a.collapsed, undefined, '不原地修改输入对象');
  });

  it('clears collapsed back to omitted when expanding', () => {
    const a = makeMachine({ agentId: 'agent-a', collapsed: true });
    const next = applyMachineCollapsed([a], 'agent-a', false);
    assert.equal(next[0].collapsed, undefined);
    assert.equal('collapsed' in next[0], false);
  });

  it('returns the same array reference for an unknown id or no-op toggle', () => {
    const list = [
      makeMachine({ agentId: 'agent-a' }),
      makeMachine({ agentId: 'agent-b', collapsed: true }),
    ];
    assert.equal(applyMachineCollapsed(list, 'missing', true), list);
    assert.equal(applyMachineCollapsed(list, 'agent-a', false), list);
    assert.equal(applyMachineCollapsed(list, 'agent-b', true), list);
  });
});

describe('createCollapseTracker', () => {
  it('reverts a rapid double-refusal back to the pre-burst confirmed baseline instead of inverting', () => {
    const tracker = createCollapseTracker();
    const first = tracker.begin('agent-a', false);
    const second = tracker.begin('agent-a', true);

    assert.equal(tracker.reject('agent-a', first), null, '快速连点后，旧 ack 必须失效');
    assert.deepEqual(
      tracker.reject('agent-a', second),
      { revertTo: false },
      '连续两次都被拒绝时必须回到最初确认态 false，而不能反转为 true',
    );
  });

  it('updates baseline when an earlier toggle in a burst is confirmed before a later refusal', () => {
    const tracker = createCollapseTracker();
    const first = tracker.begin('agent-a', false);
    const second = tracker.begin('agent-a', true);

    tracker.confirm('agent-a', first, true);
    assert.deepEqual(
      tracker.reject('agent-a', second),
      { revertTo: true },
      '第一次已被服务端确认、第二次被拒时应回到第一次确认态 true',
    );
  });

  it('invalidates in-flight refusals when superseded by machines:list', () => {
    const tracker = createCollapseTracker();
    const first = tracker.begin('agent-a', false);
    const other = tracker.begin('agent-b', false);

    tracker.invalidateAll(['agent-a']);
    assert.equal(tracker.reject('agent-a', first), null, '收到 machines:list 广播后旧 ack 不得回滚');
    assert.deepEqual(tracker.reject('agent-b', other), { revertTo: false }, '未出现在广播里的机器不受影响');
  });
});

describe('createCollapseController', () => {
  it('optimistically updates machines and rolls back rapid double-refusal to confirmed baseline', () => {
    let machines: MachineInfo[] = [makeMachine({ agentId: 'agent-a' })];
    const acks: Array<(r?: { ok?: boolean }) => void> = [];
    const emitted: Array<{ agentId: string; collapsed: boolean }> = [];

    const controller = createCollapseController({
      getMachines: () => machines,
      setMachines: (updater) => {
        machines = updater(machines);
      },
      emitCollapse: (payload, ack) => {
        emitted.push(payload);
        acks.push(ack);
      },
    });

    controller.setMachineCollapsed('agent-a', true);
    assert.equal(machines[0].collapsed, true);
    controller.setMachineCollapsed('agent-a', false);
    assert.equal(machines[0].collapsed, undefined);
    assert.deepEqual(emitted, [
      { agentId: 'agent-a', collapsed: true },
      { agentId: 'agent-a', collapsed: false },
    ]);

    // Both acks refuse: UI must stay expanded (confirmed baseline), NOT invert to collapsed: true.
    acks[0]({ ok: false });
    assert.equal(machines[0].collapsed, undefined);
    acks[1]({ ok: false });
    assert.equal(machines[0].collapsed, undefined);
  });

  it('does not roll back after a fresh machines:list broadcast supersedes an in-flight refusal', () => {
    let machines: MachineInfo[] = [makeMachine({ agentId: 'agent-a' })];
    const acks: Array<(r?: { ok?: boolean }) => void> = [];

    const controller = createCollapseController({
      getMachines: () => machines,
      setMachines: (updater) => {
        machines = updater(machines);
      },
      emitCollapse: (_payload, ack) => {
        acks.push(ack);
      },
    });

    controller.setMachineCollapsed('agent-a', true);
    assert.equal(machines[0].collapsed, true);

    // Server broadcasts authoritative list (collapsed: true) before stale refusal ack arrives
    machines = [makeMachine({ agentId: 'agent-a', collapsed: true })];
    controller.onMachinesList(machines);

    acks[0]({ ok: false });
    assert.equal(machines[0].collapsed, true, '广播后的延迟拒绝不得覆盖服务端最新态');
  });
});

describe('collapsedPendingApprovals', () => {
  it('sums pendingApprovals across visibleSlots for a non-selected online machine', () => {
    const machine = makeMachine({
      ides: {
        'grok-build': { connected: true, pendingApprovals: 2 },
        'codebuddy': { connected: true, pendingApprovals: 1 },
        'antigravity': { connected: true, pendingApprovals: 3 },
      },
    });
    assert.equal(collapsedPendingApprovals(machine, false, {}), 6);
  });

  it('prefers live ides store over stale summary for the selected machine', () => {
    const machine = makeMachine({
      ides: {
        'grok-build': { connected: true, pendingApprovals: 5 },
        'codebuddy': { connected: true, pendingApprovals: 4 },
      },
    });
    const live = {
      'grok-build': makeLiveIde(1),
      'codebuddy': makeLiveIde(0),
    };
    assert.equal(collapsedPendingApprovals(machine, true, live), 1);
  });

  it('falls back to machine summary when selected machine live store is still empty', () => {
    const machine = makeMachine({
      ides: {
        'grok-build': { connected: true, pendingApprovals: 2 },
      },
    });
    assert.equal(collapsedPendingApprovals(machine, true, {}), 2);
  });

  it('returns 0 for offline or contentOnly machines', () => {
    const offline = makeMachine({
      connected: false,
      ides: { 'grok-build': { connected: true, pendingApprovals: 3 } },
    });
    const contentOnly = makeMachine({
      connected: true,
      contentOnly: true,
      ides: { codebuddy: { connected: true, pendingApprovals: 2 } },
    });
    assert.equal(collapsedPendingApprovals(offline, false, {}), 0);
    assert.equal(collapsedPendingApprovals(offline, true, { 'grok-build': makeLiveIde(3) }), 0);
    assert.equal(collapsedPendingApprovals(contentOnly, false, {}), 0);
  });

  it('ignores approvals on unknown or retired slot keys outside visibleSlots', () => {
    const machine = makeMachine({
      ides: {
        'grok-build': { connected: true, pendingApprovals: 1 },
        // Simulate retired-ide and a future/unknown key that visibleSlots drops
        ...({
          'retired-ide': { connected: true, pendingApprovals: 5 },
          'unknownIde': { connected: true, pendingApprovals: 9 },
        } as Record<string, unknown>),
      } as MachineInfo['ides'],
    });
    assert.equal(collapsedPendingApprovals(machine, false, {}), 1);
  });

  it('counts live grok-build approvals and ignores read-only codebuddy on a hybrid Linux machine', () => {
    const hybrid = makeMachine({
      contentOnly: false,
      ides: {
        'grok-build': { connected: true, pendingApprovals: 2 },
        'codebuddy': { connected: false, pendingApprovals: 5 },
      },
      readOnlyIdes: ['codebuddy'],
    });
    const live = {
      'grok-build': makeLiveIde(3),
      'codebuddy': makeLiveIde(4),
    };
    assert.equal(collapsedPendingApprovals(hybrid, true, live), 3);
    assert.equal(collapsedPendingApprovals(hybrid, false, {}), 2);
  });
});
