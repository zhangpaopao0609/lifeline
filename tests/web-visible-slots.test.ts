import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { LEGACY_SLOTS, visibleSlots } from '../packages/web/src/lib/visible-slots.js';

/**
 * The rail must render exactly the slots a machine reported.
 *
 * Pre-split this was `IDE_KINDS.map(...)` — harmless while every machine had the
 * same slots, but with a conditional `vscode` slot it put a "VS Code" row on every
 * plugin-less machine.
 */
describe('visibleSlots', () => {
  it('renders only reported slots, in canonical order', () => {
    assert.deepEqual(visibleSlots(['codebuddy', 'vscode']), ['codebuddy', 'vscode']);
    assert.deepEqual(visibleSlots(['codebuddy', 'vscode', 'antigravity']), ['codebuddy', 'vscode', 'antigravity']);
    // Order comes from IDE_KINDS, not from insertion order.
    assert.deepEqual(visibleSlots(['vscode', 'codebuddy']), ['codebuddy', 'vscode']);
  });

  it('drops keys this build does not know', () => {
    assert.deepEqual(visibleSlots(['codebuddy', 'nope']), ['codebuddy']);
  });

  it('falls back to LEGACY_SLOTS (codebuddy only) when there is no summary at all', () => {
    assert.deepEqual(LEGACY_SLOTS, ['codebuddy']);
    assert.deepEqual(visibleSlots(undefined), ['codebuddy']);
    assert.deepEqual(visibleSlots([]), ['codebuddy']);
  });

  it('can be told to render nothing when a caller has a better answer', () => {
    assert.deepEqual(visibleSlots([], []), []);
  });
});
