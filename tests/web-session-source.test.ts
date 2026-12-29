import type { CursorState, MachineInfo } from '../packages/web/src/net/protocol.ts';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { emptyCursorState } from '../packages/protocol/src/index.js';
import {
  isReadOnlyIde,
  machineReadOnlyIdes,
  nextIdeForMachine,
  SESSION_SOURCE_LABEL,
  sessionSourceIdes,
  splitMachineSlots,
} from '../packages/web/src/lib/session-source.ts';

function makeMachine(overrides: Partial<MachineInfo> = {}): MachineInfo {
  return {
    agentId: 'agent-1',
    hostname: 'devbox',
    connected: true,
    lastSeenAt: 1,
    ...overrides,
  };
}

describe('session source rows', () => {
  it('names a read-only IDE row 会话源·只读', () => {
    assert.equal(SESSION_SOURCE_LABEL, '会话源·只读');
  });

  it('lists only IDEs that have sessions, in rail order', () => {
    assert.deepEqual(sessionSourceIdes(undefined), []);
    assert.deepEqual(sessionSourceIdes([]), []);
    assert.deepEqual(sessionSourceIdes(['codebuddy']), ['codebuddy']);
    assert.deepEqual(sessionSourceIdes(['codebuddy', 'grok-build']), ['grok-build', 'codebuddy']);
    assert.deepEqual(sessionSourceIdes(['grok-build', 'cursor', 'retired-ide', 'not-an-ide']), ['grok-build', 'cursor']);
  });
});

describe('machineReadOnlyIdes', () => {
  it('prefers explicit machine.readOnlyIdes in IDE_KINDS order', () => {
    const hybrid = makeMachine({
      contentOnly: false,
      contentIdes: ['grok-build', 'codebuddy', 'vscode'],
      readOnlyIdes: ['vscode', 'codebuddy'],
    });
    assert.deepEqual(machineReadOnlyIdes(hybrid), ['codebuddy', 'vscode']);
  });

  it('falls back to sessionSourceIdes(contentIdes) when contentOnly is true and readOnlyIdes is absent', () => {
    const legacyContentOnly = makeMachine({
      contentOnly: true,
      contentIdes: ['vscode', 'codebuddy'],
    });
    assert.deepEqual(machineReadOnlyIdes(legacyContentOnly), ['codebuddy', 'vscode']);
  });

  it('returns [] for desktop machines and undefined', () => {
    assert.deepEqual(machineReadOnlyIdes(undefined), []);
    assert.deepEqual(
      machineReadOnlyIdes(makeMachine({ ides: { 'grok-build': { connected: true, pendingApprovals: 0 } } })),
      [],
    );
    assert.deepEqual(
      machineReadOnlyIdes(makeMachine({ contentOnly: false, contentIdes: ['codebuddy'] })),
      [],
    );
  });
});

describe('isReadOnlyIde', () => {
  it('returns per-slot read-only status on hybrid machines', () => {
    const hybrid = makeMachine({
      contentOnly: false,
      ides: { 'grok-build': { connected: true, pendingApprovals: 0 } },
      readOnlyIdes: ['codebuddy'],
    });
    assert.equal(isReadOnlyIde(hybrid, 'codebuddy'), true);
    assert.equal(isReadOnlyIde(hybrid, 'grok-build'), false);
    assert.equal(isReadOnlyIde(hybrid, 'vscode'), false);
  });

  it('returns true for all IDEs when contentOnly is true', () => {
    const contentOnly = makeMachine({
      contentOnly: true,
      contentIdes: ['codebuddy'],
    });
    assert.equal(isReadOnlyIde(contentOnly, 'codebuddy'), true);
    assert.equal(isReadOnlyIde(contentOnly, 'grok-build'), true);
  });

  it('returns false on desktop machines and undefined', () => {
    const desktop = makeMachine({
      contentOnly: false,
      ides: { 'grok-build': { connected: true, pendingApprovals: 0 }, 'codebuddy': { connected: true, pendingApprovals: 0 } },
    });
    assert.equal(isReadOnlyIde(desktop, 'codebuddy'), false);
    assert.equal(isReadOnlyIde(desktop, 'grok-build'), false);
    assert.equal(isReadOnlyIde(undefined, 'codebuddy'), false);
  });
});

describe('splitMachineSlots', () => {
  it('deduplicates projected read-only slots from liveIdes on a selected hybrid Linux machine', () => {
    const hybrid = makeMachine({
      contentOnly: false,
      ides: { 'grok-build': { connected: true, pendingApprovals: 0 } },
      readOnlyIdes: ['codebuddy'],
    });
    const liveIdes: Partial<Record<'grok-build' | 'codebuddy', CursorState>> = {
      'grok-build': { ...emptyCursorState(), connected: true },
      'codebuddy': { ...emptyCursorState(), connected: false },
    };

    assert.deepEqual(splitMachineSlots(hybrid, true, liveIdes), {
      liveSlots: ['grok-build'],
      readOnlySlots: ['codebuddy'],
    });
  });

  it('does not fabricate legacy codebuddy slot on a hybrid machine when only projected read-only slots are present', () => {
    const hybrid = makeMachine({
      contentOnly: false,
      ides: {},
      readOnlyIdes: ['codebuddy'],
    });
    assert.deepEqual(splitMachineSlots(hybrid, true, { codebuddy: emptyCursorState() }), {
      liveSlots: [],
      readOnlySlots: ['codebuddy'],
    });
  });

  it('returns empty liveSlots and readOnlySlots for a pure contentOnly machine', () => {
    const contentOnly = makeMachine({
      contentOnly: true,
      contentIdes: ['codebuddy'],
      readOnlyIdes: ['codebuddy'],
    });
    assert.deepEqual(splitMachineSlots(contentOnly, true, { codebuddy: emptyCursorState() }), {
      liveSlots: [],
      readOnlySlots: ['codebuddy'],
    });
  });

  it('preserves LEGACY_SLOTS fallback on old desktop servers without ides or readOnlyIdes', () => {
    const legacyDesktop = makeMachine({});
    assert.deepEqual(splitMachineSlots(legacyDesktop, false, {}), {
      liveSlots: ['codebuddy'],
      readOnlySlots: [],
    });
  });
});

describe('nextIdeForMachine', () => {
  it('switches to live grok-build when opening a hybrid Linux machine from read-only codebuddy', () => {
    const hybrid = makeMachine({
      contentOnly: false,
      ides: { 'grok-build': { connected: true, pendingApprovals: 0 } },
      readOnlyIdes: ['codebuddy'],
    });
    assert.equal(nextIdeForMachine(hybrid, 'codebuddy'), 'grok-build');
    assert.equal(nextIdeForMachine(hybrid, 'grok-build'), 'grok-build');
  });

  it('selects available content IDE on a pure contentOnly machine', () => {
    const contentOnly = makeMachine({
      contentOnly: true,
      contentIdes: ['codebuddy'],
    });
    assert.equal(nextIdeForMachine(contentOnly, 'grok-build'), 'codebuddy');
    assert.equal(nextIdeForMachine(contentOnly, 'codebuddy'), 'codebuddy');
  });

  it('returns null for normal desktop machines (no forced jump)', () => {
    const desktop = makeMachine({
      contentOnly: false,
      ides: { 'grok-build': { connected: true, pendingApprovals: 0 }, 'codebuddy': { connected: true, pendingApprovals: 0 } },
    });
    assert.equal(nextIdeForMachine(desktop, 'codebuddy'), null);
    assert.equal(nextIdeForMachine(makeMachine({}), 'grok-build'), null);
  });
});
