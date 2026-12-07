import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { emptyCursorState } from '../packages/protocol/src/index.js';
import { pickerVisibility } from '../packages/web/src/lib/mode-model-picker.ts';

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

  it('keeps mode and model visible for cursor and codebuddy even with emptyCursorState', () => {
    const base = emptyCursorState();
    assert.deepEqual(pickerVisibility('cursor', base), {
      showMode: true,
      showPermission: false,
      showModel: true,
    });
    assert.deepEqual(pickerVisibility('codebuddy', {
      ...base,
      permission: { current: 'Auto', available: [{ id: 'auto', label: 'Auto' }] },
    }), {
      showMode: true,
      showPermission: true,
      showModel: true,
    });
  });
});
