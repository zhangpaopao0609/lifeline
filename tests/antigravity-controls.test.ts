import type { HubClient, HubModelConfigData, HubPermissionSettings } from '../packages/agent/src/drivers/antigravity/client.js';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { HubControls } from '../packages/agent/src/drivers/antigravity/controls.js';

function makeModelData(modelId = 'MODEL_PLACEHOLDER_M532', label = 'Gemini 4 Neon (High)'): HubModelConfigData {
  return {
    clientModelConfigs: [{ label, modelOrAlias: { model: modelId } }],
    defaultOverrideModelConfig: { modelOrAlias: { model: modelId } },
    groupedModels: {
      'gemini-4-neon': {
        displayName: 'Gemini 4 Neon',
        supportedThinkingLevels: [{ thinkingSuffix: 'high', thinkingDisplayName: 'High' }],
      },
    },
  };
}

describe('HubControls', () => {
  it('caches catalog within TTL, deduplicates concurrent fetches, and refreshes on force or TTL expiry', async () => {
    let now = 1_000;
    let modelCalls = 0;
    let resolveFirst!: (v: HubModelConfigData) => void;
    const firstPromise = new Promise<HubModelConfigData>((resolve) => {
      resolveFirst = resolve;
    });

    const client = {
      getCascadeModelConfigData: async () => {
        modelCalls++;
        if (modelCalls === 1)
          return firstPromise;
        return makeModelData(`MODEL_${modelCalls}`, 'Gemini 4 Neon (High)');
      },
    } as unknown as HubClient;

    const controls = new HubControls({ now: () => now, catalogTtlMs: 60_000 });
    assert.equal(controls.version(), 0);
    assert.equal(controls.catalogSnapshot(), null);

    const p1 = controls.catalog(client);
    const p2 = controls.catalog(client);
    assert.equal(modelCalls, 1);
    resolveFirst(makeModelData('MODEL_1'));
    const [c1, c2] = await Promise.all([p1, p2]);
    assert.equal(c1, c2);
    assert.equal(c1.defaultModelId, 'MODEL_1');
    assert.equal(controls.catalogSnapshot(), c1);
    assert.equal(controls.version(), 1);

    // Within TTL: hits cache.
    now += 30_000;
    const c3 = await controls.catalog(client);
    assert.equal(c3, c1);
    assert.equal(modelCalls, 1);

    // Force bypasses TTL.
    const c4 = await controls.catalog(client, { force: true });
    assert.equal(modelCalls, 2);
    assert.equal(c4.defaultModelId, 'MODEL_2');
    assert.equal(controls.version(), 2);

    // Expired TTL refreshes automatically.
    now += 60_000;
    const c5 = await controls.catalog(client);
    assert.equal(modelCalls, 3);
    assert.equal(c5.defaultModelId, 'MODEL_3');
  });

  it('tracks per-conversation selections with LRU eviction and pending newSelection transfer', () => {
    const controls = new HubControls({ maxSelections: 2 });
    const v0 = controls.version();

    controls.setSelection(null, { id: 'M1', label: 'Model 1' });
    assert.deepEqual(controls.newSelection(), { id: 'M1', label: 'Model 1' });
    assert.equal(controls.version(), v0 + 1);

    const taken = controls.takeNewSelection();
    assert.deepEqual(taken, { id: 'M1', label: 'Model 1' });
    assert.equal(controls.newSelection(), undefined);
    assert.equal(controls.version(), v0 + 2);

    controls.setSelection('c1', { id: 'M1', label: 'Model 1' });
    controls.setSelection('c2', { id: 'M2', label: 'Model 2' });
    controls.setSelection('c3', { id: 'M3', label: 'Model 3' });
    assert.equal(controls.selectionFor('c1'), undefined);
    assert.deepEqual(controls.selectionFor('c2'), { id: 'M2', label: 'Model 2' });
    assert.deepEqual(controls.selectionFor('c3'), { id: 'M3', label: 'Model 3' });

    controls.clearSelection('c2');
    assert.equal(controls.selectionFor('c2'), undefined);
  });

  it('caches globalPermission within TTL, supports force refresh, and never throws on errors', async () => {
    let now = 5_000;
    let calls = 0;
    let nextResponse: HubPermissionSettings | Error = { globalPreset: 'AGENT_PERMISSION_PRESET_AUTO' };

    const client = {
      getPermissionSettings: async () => {
        calls++;
        if (nextResponse instanceof Error)
          throw nextResponse;
        return nextResponse;
      },
    } as unknown as HubClient;

    const controls = new HubControls({ now: () => now, globalPermissionTtlMs: 60_000 });
    assert.equal(controls.globalSnapshot(), undefined);
    assert.equal(controls.isGlobalStale(), true);

    const g1 = await controls.globalPermission(client);
    assert.equal(g1, 'AGENT_PERMISSION_PRESET_AUTO');
    assert.equal(controls.globalSnapshot(), 'AGENT_PERMISSION_PRESET_AUTO');
    assert.equal(controls.isGlobalStale(), false);
    assert.equal(calls, 1);

    // Cached within TTL.
    now += 10_000;
    assert.equal(controls.isGlobalStale(), false);
    const g2 = await controls.globalPermission(client);
    assert.equal(g2, 'AGENT_PERMISSION_PRESET_AUTO');
    assert.equal(calls, 1);

    // Stale once TTL elapses.
    now += 50_000;
    assert.equal(controls.isGlobalStale(), true);

    // Force refresh sees new value and bumps version.
    const vBefore = controls.version();
    nextResponse = { globalPreset: 'AGENT_PERMISSION_PRESET_TURBO' };
    const g3 = await controls.globalPermission(client, { force: true });
    assert.equal(g3, 'AGENT_PERMISSION_PRESET_TURBO');
    assert.equal(controls.globalSnapshot(), 'AGENT_PERMISSION_PRESET_TURBO');
    assert.equal(controls.version(), vBefore + 1);
    assert.equal(calls, 2);

    // Errors return undefined without throwing.
    nextResponse = new Error('network down');
    const g4 = await controls.globalPermission(client, { force: true });
    assert.equal(g4, undefined);
    assert.equal(calls, 3);
  });

  it('resets catalog and global caches on daemon switch while preserving per-conversation selections', async () => {
    const client = {
      getCascadeModelConfigData: async () => makeModelData('MODEL_1'),
      getPermissionSettings: async () => ({ globalPreset: 'AGENT_PERMISSION_PRESET_AUTO' }),
    } as unknown as HubClient;

    const controls = new HubControls();
    await controls.catalog(client);
    await controls.globalPermission(client);
    controls.setSelection('c1', { id: 'MODEL_1', label: 'Gemini 4 Neon High' });

    const vBefore = controls.version();
    controls.resetCaches();

    assert.equal(controls.catalogSnapshot(), null);
    assert.equal(controls.globalSnapshot(), undefined);
    assert.deepEqual(controls.selectionFor('c1'), { id: 'MODEL_1', label: 'Gemini 4 Neon High' });
    assert.ok(controls.version() > vBefore);
  });
});
