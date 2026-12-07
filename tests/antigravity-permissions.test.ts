import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildPermissionInfo,
  HUB_PERMISSION_PRESET_UNSPECIFIED,
  normalizePreset,
  permissionIdOfPreset,
  presetOfPermissionId,
} from '../packages/agent/src/drivers/antigravity/permissions.js';

describe('antigravity permissions mapping', () => {
  it('maps the four canonical Hub permission ids to and from Hub enums', () => {
    const pairs = [
      ['request-review', 'AGENT_PERMISSION_PRESET_REQUEST_REVIEW'],
      ['default', 'AGENT_PERMISSION_PRESET_DEFAULT'],
      ['auto', 'AGENT_PERMISSION_PRESET_AUTO'],
      ['turbo', 'AGENT_PERMISSION_PRESET_TURBO'],
    ] as const;

    for (const [id, preset] of pairs) {
      assert.equal(presetOfPermissionId(id), preset);
      assert.equal(permissionIdOfPreset(preset), id);
    }
    assert.equal(HUB_PERMISSION_PRESET_UNSPECIFIED, 'AGENT_PERMISSION_PRESET_UNSPECIFIED');
  });

  it('maps VETTED to auto, treats UNSPECIFIED/empty as undefined, and rejects unknown enums', () => {
    assert.equal(permissionIdOfPreset('AGENT_PERMISSION_PRESET_VETTED'), 'auto');
    assert.equal(normalizePreset('AGENT_PERMISSION_PRESET_UNSPECIFIED'), undefined);
    assert.equal(normalizePreset(''), undefined);
    assert.equal(normalizePreset(undefined), undefined);
    assert.equal(normalizePreset('AGENT_PERMISSION_PRESET_AUTO'), 'AGENT_PERMISSION_PRESET_AUTO');
    assert.equal(permissionIdOfPreset('AGENT_PERMISSION_PRESET_UNKNOWN'), undefined);
  });

  it('prefers conversation override over global preset and marks inherited false', () => {
    const info = buildPermissionInfo('AGENT_PERMISSION_PRESET_REQUEST_REVIEW', 'AGENT_PERMISSION_PRESET_AUTO');
    assert.ok(info);
    assert.equal(info.current, 'Request Review');
    assert.equal(info.currentId, 'request-review');
    assert.equal(info.inherited, false);
    assert.equal(info.globalId, 'auto');
    assert.deepEqual(
      info.available.map(o => ({ id: o.id, label: o.label, danger: Boolean(o.danger) })),
      [
        { id: 'request-review', label: 'Request Review', danger: false },
        { id: 'default', label: 'Default', danger: false },
        { id: 'auto', label: 'Auto', danger: false },
        { id: 'turbo', label: 'Turbo', danger: true },
      ],
    );
    assert.ok(info.available.every(o => typeof o.description === 'string' && o.description.length > 0));
  });

  it('falls back to global preset with inherited: true and globalId when override is absent or UNSPECIFIED', () => {
    const fromMissing = buildPermissionInfo(undefined, 'AGENT_PERMISSION_PRESET_TURBO');
    assert.ok(fromMissing);
    assert.equal(fromMissing.current, 'Turbo');
    assert.equal(fromMissing.currentId, 'turbo');
    assert.equal(fromMissing.inherited, true);
    assert.equal(fromMissing.globalId, 'turbo');

    const fromUnspecified = buildPermissionInfo('AGENT_PERMISSION_PRESET_UNSPECIFIED', 'AGENT_PERMISSION_PRESET_VETTED');
    assert.ok(fromUnspecified);
    assert.equal(fromUnspecified.current, 'Auto');
    assert.equal(fromUnspecified.currentId, 'auto');
    assert.equal(fromUnspecified.inherited, true);
    assert.equal(fromUnspecified.globalId, 'auto');
  });

  it('works when override is set even if global preset could not be fetched', () => {
    const info = buildPermissionInfo('AGENT_PERMISSION_PRESET_DEFAULT', undefined);
    assert.ok(info);
    assert.equal(info.current, 'Default');
    assert.equal(info.currentId, 'default');
    assert.equal(info.inherited, false);
    assert.equal(info.globalId, undefined);
  });

  it('returns null when neither override nor global resolves to a known preset', () => {
    assert.equal(buildPermissionInfo(undefined, undefined), null);
    assert.equal(buildPermissionInfo('AGENT_PERMISSION_PRESET_UNSPECIFIED', undefined), null);
    assert.equal(buildPermissionInfo(undefined, 'AGENT_PERMISSION_PRESET_FUTURE'), null);
    // An unknown explicit override must not silently fall back to global.
    assert.equal(buildPermissionInfo('AGENT_PERMISSION_PRESET_FUTURE', 'AGENT_PERMISSION_PRESET_AUTO'), null);
  });
});
