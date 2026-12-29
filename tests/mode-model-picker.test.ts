import type { ModeInfo, ModelOptionsData } from '../packages/protocol/src/index.js';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { emptyCursorState } from '../packages/protocol/src/index.js';
import {
  activeModelOptionInGroup,
  currentPermissionOption,
  dangerPermissionWarning,
  isCurrentPermissionDanger,
  isDangerPermissionOption,
  isFromSettingsOption,
  isModelOptionSelected,
  normalizeModelOptionsData,
  pickerVisibility,
  resolvePermissionClick,
  shouldShowUseGlobalSettings,
  shouldUseGroupedModelMenu,
} from '../packages/web/src/lib/mode-model-picker.ts';

describe('pickerVisibility', () => {
  it('hides all pickers for antigravity on default emptyCursorState (Auto/agent)', () => {
    const state = emptyCursorState();
    assert.deepEqual(pickerVisibility('antigravity', state), {
      showMode: false,
      showPermission: false,
      showModel: false,
    });
  });

  it('shows only model for antigravity when model.currentId is populated', () => {
    const state = {
      ...emptyCursorState(),
      model: { current: 'Gemini Pro', currentId: 'gemini-pro' },
    };
    assert.deepEqual(pickerVisibility('antigravity', state), {
      showMode: false,
      showPermission: false,
      showModel: true,
    });
  });

  it('shows only permission for antigravity when permission is populated', () => {
    const state = {
      ...emptyCursorState(),
      permission: { current: 'Ask', available: [{ id: 'ask', label: 'Ask' }] },
    };
    assert.deepEqual(pickerVisibility('antigravity', state), {
      showMode: false,
      showPermission: true,
      showModel: false,
    });
  });

  it('shows mode for antigravity only when mode.available is non-empty', () => {
    const state = {
      ...emptyCursorState(),
      mode: { current: 'Agent', available: [{ id: 'agent', label: 'Agent' }] },
    };
    assert.deepEqual(pickerVisibility('antigravity', state), {
      showMode: true,
      showPermission: false,
      showModel: false,
    });
  });

  it('keeps mode and model visible for CDP IDEs (vscode and codebuddy) even with emptyCursorState', () => {
    const base = emptyCursorState();
    assert.deepEqual(pickerVisibility('vscode', base), {
      showMode: true,
      showPermission: false,
      showModel: true,
    });
    assert.deepEqual(pickerVisibility('codebuddy', {
      ...base,
      permission: { current: 'Auto', available: [{ id: 'auto', label: 'Auto', icon: '' }] },
    }), {
      showMode: true,
      showPermission: true,
      showModel: true,
    });
  });

  it('hides mode, permission, and model pickers on read-only slots', () => {
    const state = {
      ...emptyCursorState(),
      mode: { current: 'Agent', available: [{ id: 'agent', label: 'Agent' }] },
      permission: { current: 'Auto', available: [{ id: 'auto', label: 'Auto', icon: '' }] },
      model: { current: 'Model', currentId: 'm1' },
    };
    assert.deepEqual(pickerVisibility('codebuddy', state, true), {
      showMode: false,
      showPermission: false,
      showModel: false,
    });
    assert.deepEqual(pickerVisibility('grok-build', state, true), {
      showMode: false,
      showPermission: false,
      showModel: false,
    });
  });
});

describe('model menu helpers', () => {
  it('supports legacy flat options without groups and enables two-level mode only when multiple groups exist', () => {
    const legacy = normalizeModelOptionsData({
      options: [
        { id: 'm1', label: 'Model 1', selected: true },
        { id: 'm2', label: 'Model 2' },
      ],
    });
    assert.ok(legacy);
    assert.equal(legacy.options.length, 2);
    assert.equal(shouldUseGroupedModelMenu(legacy), false);

    const singleGroup: ModelOptionsData = {
      options: [{ id: 'm1', label: 'Model 1' }],
      groups: [{ id: 'g1', label: 'Group 1', options: [{ id: 'm1', label: 'Model 1' }] }],
    };
    assert.equal(shouldUseGroupedModelMenu(singleGroup), false);

    const grouped = normalizeModelOptionsData({
      options: [
        { id: 'M532', label: 'Gemini 4 Neon High', groupId: 'neon', groupLabel: 'Gemini 4 Neon', thinking: 'High' },
        { id: 'M535', label: 'Gemini 4 Neon Extra High', groupId: 'neon', groupLabel: 'Gemini 4 Neon', thinking: 'Extra High' },
        { id: 'M537', label: 'Orchestrator Neon', groupId: 'orchestrator', groupLabel: 'Orchestrator', thinking: 'Neon' },
      ],
      groups: [
        {
          id: 'neon',
          label: 'Gemini 4 Neon',
          options: [
            { id: 'M532', label: 'Gemini 4 Neon High', groupId: 'neon', groupLabel: 'Gemini 4 Neon', thinking: 'High' },
            { id: 'M535', label: 'Gemini 4 Neon Extra High', groupId: 'neon', groupLabel: 'Gemini 4 Neon', thinking: 'Extra High' },
          ],
        },
        {
          id: 'orchestrator',
          label: 'Orchestrator',
          options: [
            { id: 'M537', label: 'Orchestrator Neon', groupId: 'orchestrator', groupLabel: 'Orchestrator', thinking: 'Neon' },
          ],
        },
      ],
    });
    assert.ok(grouped);
    assert.equal(shouldUseGroupedModelMenu(grouped), true);
    assert.equal(activeModelOptionInGroup(grouped.groups![0], 'M535')?.thinking, 'Extra High');
    assert.equal(activeModelOptionInGroup(grouped.groups![1], 'M535'), undefined);
    assert.equal(isModelOptionSelected({ id: 'M535', label: 'X', selected: false }, 'M535'), true);
    assert.equal(isModelOptionSelected({ id: 'M532', label: 'Y', selected: true }, 'M535'), false);
    assert.equal(isModelOptionSelected({ id: 'M532', label: 'Y', selected: true }, ''), true);
    assert.equal(normalizeModelOptionsData({ options: [] }), null);
  });
});

describe('permission menu helpers', () => {
  const hubPermission = (overrides: Partial<ModeInfo> = {}): ModeInfo => ({
    current: 'Auto',
    currentId: 'auto',
    inherited: true,
    globalId: 'auto',
    available: [
      { id: 'request-review', label: 'Request Review', icon: 'eye', description: 'Every command requires approval.' },
      { id: 'default', label: 'Default', icon: 'lock', description: 'Ask before sensitive operations.' },
      { id: 'auto', label: 'Auto', icon: 'shield', description: 'Automatically decide if commands run.' },
      { id: 'turbo', label: 'Turbo', icon: 'shield-warning', description: 'Run all commands without restrictions.', danger: true },
    ],
    ...overrides,
  });

  it('badges From settings on the globalId item only when inherited is true', () => {
    const inherited = hubPermission({ inherited: true, globalId: 'auto' });
    assert.equal(isFromSettingsOption(inherited, 'auto'), true);
    assert.equal(isFromSettingsOption(inherited, 'default'), false);
    assert.equal(shouldShowUseGlobalSettings(inherited), false);

    const overridden = hubPermission({ current: 'Default', currentId: 'default', inherited: false, globalId: 'auto' });
    assert.equal(isFromSettingsOption(overridden, 'auto'), false);
    assert.equal(shouldShowUseGlobalSettings(overridden), true);

    // Even when globalId is unknown (global fetch failed), Use Global Settings stays available when inherited === false.
    const overriddenNoGlobal = hubPermission({ current: 'Default', currentId: 'default', inherited: false, globalId: undefined });
    assert.equal(shouldShowUseGlobalSettings(overriddenNoGlobal), true);

    // When explicitly set back to the same tier as globalId, hide redundant Use Global Settings row.
    const overriddenSameAsGlobal = hubPermission({ current: 'Turbo', currentId: 'turbo', inherited: false, globalId: 'turbo' });
    assert.equal(isFromSettingsOption(overriddenSameAsGlobal, 'turbo'), false);
    assert.equal(shouldShowUseGlobalSettings(overriddenSameAsGlobal), false);
  });

  it('requires danger confirmation for Turbo (danger: true) and legacy CodeBuddy full-access', () => {
    const hub = hubPermission();
    const turboClick = resolvePermissionClick(hub, 'turbo');
    assert.equal(turboClick.kind, 'confirm');
    if (turboClick.kind === 'confirm') {
      assert.equal(turboClick.option.id, 'turbo');
      assert.match(dangerPermissionWarning(turboClick.option), /Run all commands without restrictions/);
    }

    assert.equal(isCurrentPermissionDanger(hub), false);
    assert.equal(isCurrentPermissionDanger(hubPermission({ current: 'Turbo', currentId: 'turbo' })), true);

    // Legacy CodeBuddy (no danger flag, no currentId, no inherited field).
    const codebuddy: ModeInfo = {
      current: 'Default',
      available: [
        { id: 'default', label: 'Default', icon: '' },
        { id: 'full-access', label: 'Full Access', icon: '' },
      ],
    };
    assert.equal(shouldShowUseGlobalSettings(codebuddy), false);
    assert.equal(currentPermissionOption(codebuddy)?.id, 'default');
    assert.equal(isDangerPermissionOption(codebuddy.available[1]), true);
    const fullClick = resolvePermissionClick(codebuddy, 'full-access');
    assert.equal(fullClick.kind, 'confirm');
    assert.equal(isCurrentPermissionDanger({ ...codebuddy, current: 'Full Access' }), true);
  });

  it('resolves non-danger clicks, inherit row, and no-op for active or unknown ids', () => {
    const overridden = hubPermission({ current: 'Request Review', currentId: 'request-review', inherited: false, globalId: 'auto' });

    assert.deepEqual(resolvePermissionClick(overridden, 'request-review'), { kind: 'noop' });
    assert.deepEqual(resolvePermissionClick(overridden, 'bogus'), { kind: 'noop' });
    assert.deepEqual(resolvePermissionClick(overridden, 'default'), {
      kind: 'submit',
      id: 'default',
      label: 'Default',
    });
    assert.deepEqual(resolvePermissionClick(overridden, 'inherit'), {
      kind: 'submit',
      id: 'inherit',
      label: 'From settings',
    });

    const inherited = hubPermission({ inherited: true });
    assert.deepEqual(resolvePermissionClick(inherited, 'inherit'), { kind: 'noop' });
  });
});
