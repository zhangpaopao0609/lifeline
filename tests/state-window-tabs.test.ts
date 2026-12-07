import type { ChatTab, CursorWindow } from '../packages/server/src/types.js';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { mergeWindowChatTabs, StateManager } from '../packages/agent/src/state-manager.js';

function tab(title: string, windowId: string): ChatTab {
  return { composerId: `c-${title}`, title, isActive: true, status: 'idle', selectorPath: 'sp', windowId };
}

function win(id: string, extra: Partial<CursorWindow> = {}): CursorWindow {
  return { id, title: id, url: `file:///${id}`, ...extra };
}

describe('mergeWindowChatTabs', () => {
  it('keeps previously extracted sidebars when the CDP list has none', () => {
    const prev = [win('a', { chatTabs: [tab('A chat', 'a')] }), win('b')];
    const next = [win('a'), win('b')];
    const merged = mergeWindowChatTabs(prev, next);
    assert.equal(merged[0].chatTabs?.[0].title, 'A chat');
    assert.equal(merged[1].chatTabs, undefined);
  });

  it('does not replace a fresh sidebar with an empty extract', () => {
    const prev = [win('a', { chatTabs: [tab('Old', 'a')] })];
    const next = [win('a', { chatTabs: [tab('New', 'a')] })];
    assert.equal(mergeWindowChatTabs(prev, next)[0].chatTabs?.[0].title, 'New');
  });

  it('clears tabs when replaceEmptyTabs is set (authoritative Hub window)', () => {
    const prev = [win('hub', { chatTabs: [tab('Last', 'hub')] })];
    const next = [win('hub', { chatTabs: [] })];
    assert.equal(mergeWindowChatTabs(prev, next)[0].chatTabs?.length, 1);
    assert.deepEqual(mergeWindowChatTabs(prev, next, { replaceEmptyTabs: true })[0].chatTabs, []);
  });
});

describe('StateManager window chatTabs', () => {
  it('preserves other-window tabs across updateWindows', () => {
    const sm = new StateManager(10);
    sm.updateWindows([
      win('home'),
      win('other', { chatTabs: [tab('Other chat', 'other')] }),
    ], 'home');
    sm.updateWindows([win('home'), win('other')], 'home');
    assert.equal(sm.getCurrentState().windows[1].chatTabs?.[0].title, 'Other chat');
  });

  it('patches one window\'s tabs without dropping the list', () => {
    const sm = new StateManager(10);
    const patches: unknown[] = [];
    sm.on('state:patch', p => patches.push(p));
    sm.updateWindows([win('home'), win('other')], 'home');
    sm.updateWindowChatTabs('other', [tab('Arrived', 'other')]);
    assert.equal(sm.getCurrentState().windows[1].chatTabs?.[0].title, 'Arrived');
    const last = patches[patches.length - 1] as { windows?: CursorWindow[] };
    assert.equal(last.windows?.[1].chatTabs?.[0].title, 'Arrived');
  });

  it('patches one window\'s local workspace path and can clear it', () => {
    const sm = new StateManager(10);
    sm.updateWindows([win('home'), win('other')], 'home');
    sm.updateWindowWorkspacePath('other', '/Users/me/proj');
    assert.equal(sm.getCurrentState().windows[1].workspacePath, '/Users/me/proj');
    sm.updateWindowWorkspacePath('other', null);
    assert.equal(sm.getCurrentState().windows[1].workspacePath, undefined);
  });

  it('ignores an empty extract so a background poll cannot wipe the sidebar', () => {
    const sm = new StateManager(10);
    sm.updateWindows([win('other', { chatTabs: [tab('Keep', 'other')] })], 'other');
    sm.updateWindowChatTabs('other', []);
    assert.equal(sm.getCurrentState().windows[0].chatTabs?.[0].title, 'Keep');
  });

  it('includes permission changes in extraction patches', async () => {
    const sm = new StateManager(0);
    const permission = {
      current: 'Full Access',
      available: [{ id: 'full-access', label: 'Full Access', icon: '' }],
    };
    const patchPromise = new Promise<{ permission?: typeof permission | null }>((resolve) => {
      sm.once('state:patch', resolve);
    });
    sm.onExtraction({ ...sm.getCurrentState(), permission });
    const patch = await patchPromise;
    assert.equal(patch.permission?.current, 'Full Access');
  });

  it('restores and clears cached permission together with mode and model on window switches', () => {
    const sm = new StateManager(10);
    const state = sm.getCurrentState();
    const permission = {
      current: 'Full Access',
      available: [{ id: 'full-access', label: 'Full Access', icon: '' }],
    };
    sm.updateModeModel(state.mode, state.model, permission);
    assert.equal(sm.getCurrentState().permission?.current, 'Full Access');
    sm.updateModeModel(state.mode, state.model, null);
    assert.equal(sm.getCurrentState().permission, null);
  });

  it('emits null rather than undefined when clearing permission so JSON patches clear the web state', () => {
    const sm = new StateManager(10);
    const permission = {
      current: 'Full Access',
      available: [{ id: 'full-access', label: 'Full Access', icon: '' }],
    };
    sm.updateModeModel(sm.getCurrentState().mode, sm.getCurrentState().model, permission);
    let patch: Record<string, unknown> | undefined;
    sm.once('state:patch', (p: Record<string, unknown>) => {
      patch = p;
    });
    sm.onExtraction({ ...sm.getCurrentState(), permission: undefined });
    sm.flush();
    assert.ok(patch);
    const roundTripped = JSON.parse(JSON.stringify(patch)) as Record<string, unknown>;
    assert.equal('permission' in roundTripped, true);
    assert.equal(roundTripped.permission, null);
  });
});
