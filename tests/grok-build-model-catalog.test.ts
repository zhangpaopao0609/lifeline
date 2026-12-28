import type {
  GrokBuildListModelsResponse,
  GrokBuildSessionSummary,
} from '../packages/agent/src/drivers/grok-build/client.js';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildGrokBuildModelCatalog,
  canonicalSessionModelKey,
  doesSessionModelMatchSelection,
  parseDesktopComposerDefaultModel,
  parseMoltenPrefsDefaultModel,
  parseMoltenPrefsLocalModel,
  resolveSessionModelDisplay,
  toRequestedModel,
} from '../packages/agent/src/drivers/grok-build/model-catalog.js';

function realisticListModelsResponse(): GrokBuildListModelsResponse {
  return {
    defaultModelId: 'auto-smart',
    models: [
      {
        modelId: 'auto-smart',
        displayName: 'Auto',
        description: 'Automatically picks the best model',
      },
      {
        modelId: 'grok-4.7',
        displayName: 'Grok 4.7',
        description: 'Flagship coding model',
        supportsMaxMode: true,
        defaultMaxMode: false,
        parameters: [
          {
            id: 'reasoning_effort',
            label: 'Reasoning Effort',
            defaultValue: 'medium',
            options: [
              { value: 'low', label: 'Low', description: 'Fastest responses' },
              { value: 'medium', label: 'Medium', description: 'Balanced reasoning' },
              { value: 'high', label: 'High', description: 'Deep reasoning' },
              { value: 'xhigh', displayName: 'Extra High', description: 'Maximum depth' },
            ],
          },
          {
            id: 'fast',
            label: 'Fast Mode',
            defaultValue: 'off',
            options: [
              { value: 'off', label: 'Standard' },
              { value: 'on', label: 'Fast' },
            ],
          },
          {
            id: 'context',
            label: 'Context Window',
            defaultValue: '200k',
            options: [
              { value: '200k', label: '200K' },
              { value: '1m', label: '1M' },
            ],
          },
        ],
        variants: [
          {
            id: 'grok-4.7-default',
            isDefault: true,
            maxMode: false,
            parameters: [
              { id: 'reasoning_effort', value: 'medium' },
              { id: 'fast', value: 'off' },
              { id: 'context', value: '200k' },
            ],
          },
          {
            id: 'grok-4.7-max',
            isDefault: false,
            maxMode: true,
            parameters: [
              { id: 'reasoning_effort', value: 'xhigh' },
              { id: 'fast', value: 'on' },
              { id: 'context', value: '1m' },
            ],
          },
        ],
      },
      {
        modelId: 'claude-sonnet-4.6',
        displayName: 'Claude 4.6 Sonnet',
        parameters: [
          {
            id: 'effort',
            defaultValue: 'medium',
            values: [
              { value: 'low', label: 'Low' },
              { value: 'medium', label: 'Medium' },
              { value: 'high', label: 'High' },
            ],
          },
        ],
      },
    ],
  };
}

describe('buildGrokBuildModelCatalog', () => {
  it('maps a single-variant model to a flat option with id=modelId and label=displayName', () => {
    const catalog = buildGrokBuildModelCatalog({
      defaultModelId: 'auto-smart',
      models: [
        {
          modelId: 'auto-smart',
          displayName: 'Auto',
          description: 'Smart routing',
        },
      ],
    }, 1000);

    assert.equal(catalog.fetchedAt, 1000);
    assert.equal(catalog.defaultOptionId, 'auto-smart');
    assert.equal(catalog.options.length, 1);
    assert.deepEqual(catalog.options[0], {
      id: 'auto-smart',
      label: 'Auto',
      groupId: 'auto-smart',
      groupLabel: 'Auto',
      description: 'Smart routing',
    });
    assert.equal(catalog.options[0].thinking, undefined);
    assert.equal(catalog.groups.length, 1);
    assert.deepEqual(catalog.groups[0], {
      id: 'auto-smart',
      label: 'Auto',
      options: [catalog.options[0]],
    });

    const entry = catalog.byId.get('auto-smart');
    assert.ok(entry);
    assert.deepEqual(toRequestedModel(entry), {
      modelId: 'auto-smart',
      requestedModel: {
        modelId: 'auto-smart',
      },
    });
  });

  it('builds a ModelGroup for a multi-effort model without option explosion and preserves default fast/context in toRequestedModel', () => {
    const catalog = buildGrokBuildModelCatalog(realisticListModelsResponse(), 5000);

    assert.equal(catalog.fetchedAt, 5000);
    assert.equal(catalog.defaultOptionId, 'auto-smart');
    assert.deepEqual(catalog.groups.map(g => g.id), ['auto-smart', 'grok-4.7', 'claude-sonnet-4.6']);

    const grokGroup = catalog.groups[1];
    assert.equal(grokGroup.label, 'Grok 4.7');
    assert.equal(grokGroup.options.length, 4);
    assert.deepEqual(
      grokGroup.options.map(o => ({ label: o.label, thinking: o.thinking, groupId: o.groupId, groupLabel: o.groupLabel })),
      [
        { label: 'Grok 4.7 Low', thinking: 'Low', groupId: 'grok-4.7', groupLabel: 'Grok 4.7' },
        { label: 'Grok 4.7 Medium', thinking: 'Medium', groupId: 'grok-4.7', groupLabel: 'Grok 4.7' },
        { label: 'Grok 4.7 High', thinking: 'High', groupId: 'grok-4.7', groupLabel: 'Grok 4.7' },
        { label: 'Grok 4.7 Extra High', thinking: 'Extra High', groupId: 'grok-4.7', groupLabel: 'Grok 4.7' },
      ],
    );

    // Flat options list includes every option with full model name for CommandPalette.
    const flatHigh = catalog.options.find(o => o.label === 'Grok 4.7 High');
    assert.ok(flatHigh);
    assert.equal(flatHigh.thinking, 'High');
    assert.equal(flatHigh.description, 'Deep reasoning');

    const highEntry = catalog.byId.get(flatHigh.id);
    assert.ok(highEntry);
    const req = toRequestedModel(highEntry);
    assert.deepEqual(req, {
      modelId: 'grok-4.7',
      requestedModel: {
        modelId: 'grok-4.7',
        maxMode: false,
        parameters: [
          { id: 'reasoning_effort', value: 'high' },
          { id: 'fast', value: 'off' },
          { id: 'context', value: '200k' },
        ],
      },
    });

    // Mutating returned parameters must not corrupt the cached catalog entry.
    req.requestedModel.parameters?.[0] && (req.requestedModel.parameters[0].value = 'mutated');
    assert.equal(toRequestedModel(highEntry).requestedModel.parameters?.[0].value, 'high');

    // Also verifies `values` alias on parameter options (`claude-sonnet-4.6`).
    const claudeGroup = catalog.groups[2];
    assert.equal(claudeGroup.options.length, 3);
    assert.deepEqual(claudeGroup.options.map(o => o.label), [
      'Claude 4.6 Sonnet Low',
      'Claude 4.6 Sonnet Medium',
      'Claude 4.6 Sonnet High',
    ]);
  });

  it('resolves defaultOptionId to the default variant option when defaultModelId is a multi-effort model', () => {
    const res = realisticListModelsResponse();
    res.defaultModelId = 'grok-4.7';
    const catalog = buildGrokBuildModelCatalog(res, 2000);

    assert.ok(catalog.defaultOptionId);
    const defaultEntry = catalog.byId.get(catalog.defaultOptionId);
    assert.ok(defaultEntry);
    assert.equal(defaultEntry.modelId, 'grok-4.7');
    assert.equal(defaultEntry.option.label, 'Grok 4.7 Medium');
    assert.equal(defaultEntry.option.thinking, 'Medium');
  });

  it('collapses variants-only models onto the primary axis of the default non-max baseline', () => {
    const catalog = buildGrokBuildModelCatalog({
      defaultModelId: 'grok-variants',
      models: [
        {
          modelId: 'grok-variants',
          displayName: 'Grok Variants',
          variants: [
            {
              variantId: 'std-low',
              maxMode: false,
              parameters: [
                { id: 'reasoning_effort', value: 'low' },
                { id: 'fast', value: 'off' },
              ],
            },
            {
              variantId: 'std-high',
              isDefault: true,
              maxMode: false,
              parameters: [
                { id: 'reasoning_effort', value: 'high' },
                { id: 'fast', value: 'off' },
              ],
            },
            {
              variantId: 'fast-high',
              maxMode: false,
              parameters: [
                { id: 'reasoning_effort', value: 'high' },
                { id: 'fast', value: 'on' },
              ],
            },
            {
              variantId: 'max-high',
              maxMode: true,
              parameters: [
                { id: 'reasoning_effort', value: 'high' },
                { id: 'fast', value: 'off' },
              ],
            },
          ],
        },
      ],
    }, 3000);

    assert.equal(catalog.groups.length, 1);
    assert.equal(catalog.groups[0].options.length, 2);
    assert.deepEqual(
      catalog.groups[0].options.map(o => ({ label: o.label, thinking: o.thinking })),
      [
        { label: 'Grok Variants Low', thinking: 'Low' },
        { label: 'Grok Variants High', thinking: 'High' },
      ],
    );

    const lowEntry = catalog.byId.get(catalog.groups[0].options[0].id);
    assert.ok(lowEntry);
    assert.deepEqual(toRequestedModel(lowEntry), {
      modelId: 'grok-variants',
      requestedModel: {
        modelId: 'grok-variants',
        maxMode: false,
        parameters: [
          { id: 'reasoning_effort', value: 'low' },
          { id: 'fast', value: 'off' },
        ],
      },
    });
    assert.equal(catalog.defaultOptionId, catalog.groups[0].options[1].id);
  });

  it('filters out maxMode:true variants even when proto3 omits maxMode:false on baseline non-max variants', () => {
    const catalog = buildGrokBuildModelCatalog({
      defaultModelId: 'grok-proto3-omitted',
      models: [
        {
          modelId: 'grok-proto3-omitted',
          displayName: 'Grok Proto3',
          variants: [
            {
              variantId: 'std-low',
              // maxMode omitted (proto3 default false)
              parameters: [{ id: 'reasoning_effort', value: 'low' }],
            },
            {
              variantId: 'std-high',
              isDefault: true,
              // maxMode omitted (proto3 default false)
              parameters: [{ id: 'reasoning_effort', value: 'high' }],
            },
            {
              variantId: 'max-xhigh',
              maxMode: true,
              parameters: [{ id: 'reasoning_effort', value: 'xhigh' }],
            },
          ],
        },
      ],
    }, 3100);

    assert.equal(catalog.groups.length, 1);
    assert.deepEqual(
      catalog.groups[0].options.map(o => ({ label: o.label, thinking: o.thinking })),
      [
        { label: 'Grok Proto3 Low', thinking: 'Low' },
        { label: 'Grok Proto3 High', thinking: 'High' },
      ],
    );
    assert.equal(catalog.options.some(o => o.label.includes('Extra High')), false);
  });

  it('returns an empty catalog when models is empty or entries are invalid', () => {
    const empty = buildGrokBuildModelCatalog({ models: [] }, 42);
    assert.deepEqual(empty.options, []);
    assert.deepEqual(empty.groups, []);
    assert.equal(empty.byId.size, 0);
    assert.equal(empty.defaultOptionId, undefined);
    assert.equal(empty.fetchedAt, 42);
  });
});

describe('resolveSessionModelDisplay', () => {
  const catalog = buildGrokBuildModelCatalog(realisticListModelsResponse(), 1000);
  const grokHighOpt = catalog.options.find(o => o.label === 'Grok 4.7 High')!;
  const grokMediumOpt = catalog.options.find(o => o.label === 'Grok 4.7 Medium')!;
  const claudeLowOpt = catalog.options.find(o => o.label === 'Claude 4.6 Sonnet Low')!;

  it('prioritizes sticky override > session.requestedModel > session.modelId > routedDisplayName > catalog.defaultOptionId', () => {
    const fullSession: GrokBuildSessionSummary = {
      sessionId: 's1',
      modelId: 'grok-4.7',
      requestedModel: {
        modelId: 'grok-4.7',
        maxMode: false,
        parameters: [
          { id: 'reasoning_effort', value: 'high' },
          { id: 'fast', value: 'off' },
          { id: 'context', value: '200k' },
        ],
      },
    };

    // 1. Sticky override wins over everything else.
    assert.deepEqual(
      resolveSessionModelDisplay(
        fullSession,
        catalog,
        { id: claudeLowOpt.id, label: claudeLowOpt.label },
        'Grok 4.7 Low',
      ),
      { current: 'Claude 4.6 Sonnet Low', currentId: claudeLowOpt.id },
    );

    // 2. session.requestedModel wins over session.modelId, routedDisplayName, and default.
    assert.deepEqual(
      resolveSessionModelDisplay(fullSession, catalog, undefined, 'Grok 4.7 Low'),
      { current: 'Grok 4.7 High', currentId: grokHighOpt.id },
    );

    // 3. session.modelId wins over routedDisplayName and default (resolves to model's default option).
    assert.deepEqual(
      resolveSessionModelDisplay({ sessionId: 's1', modelId: 'grok-4.7' }, catalog, undefined, 'Claude 4.6 Sonnet Low'),
      { current: 'Grok 4.7 Medium', currentId: grokMediumOpt.id },
    );

    // 4. routedDisplayName wins over catalog.defaultOptionId (matches catalog entry when known).
    assert.deepEqual(
      resolveSessionModelDisplay({ sessionId: 's1' }, catalog, undefined, 'Grok 4.7 High'),
      { current: 'Grok 4.7 High', currentId: grokHighOpt.id },
    );

    // 4b. Unmatched routedDisplayName still surfaces as display label with non-empty currentId.
    assert.deepEqual(
      resolveSessionModelDisplay({ sessionId: 's1' }, catalog, undefined, 'Grok Experimental'),
      { current: 'Grok Experimental', currentId: 'Grok Experimental' },
    );

    // 5. catalog.defaultOptionId when no override/session/routed model exists.
    assert.deepEqual(
      resolveSessionModelDisplay({ sessionId: 's1' }, catalog),
      { current: 'Auto', currentId: 'auto-smart' },
    );

    // 6. Ultimate fallback when catalog is absent and session has no model info.
    assert.deepEqual(
      resolveSessionModelDisplay(null, null),
      { current: 'Auto', currentId: '' },
    );

    // 7. Partial requestedModel (effort only) still matches catalog entry; bare model display name matches model default.
    assert.deepEqual(
      resolveSessionModelDisplay(
        { sessionId: 's1', requestedModel: { modelId: 'grok-4.7', parameters: [{ id: 'reasoning_effort', value: 'high' }] } },
        catalog,
      ),
      { current: 'Grok 4.7 High', currentId: grokHighOpt.id },
    );
    assert.deepEqual(
      resolveSessionModelDisplay({ sessionId: 's1' }, catalog, undefined, 'Grok 4.7'),
      { current: 'Grok 4.7 Medium', currentId: grokMediumOpt.id },
    );
    assert.deepEqual(
      resolveSessionModelDisplay({ sessionId: 's1', modelId: 'grok-4.7' }, null),
      { current: 'grok-4.7', currentId: 'grok-4.7' },
    );
  });

  it('round-trips maxMode-only variants and honors requested.maxMode when breaking parameter ties', () => {
    const maxOnlyCatalog = buildGrokBuildModelCatalog({
      defaultModelId: 'grok-dual',
      models: [
        {
          modelId: 'grok-dual',
          displayName: 'Grok Dual',
          variants: [
            { id: 'standard', label: 'Standard', isDefault: true, maxMode: false },
            { id: 'max', label: 'Max', isDefault: false, maxMode: true },
          ],
        },
        {
          modelId: 'grok-param-max',
          displayName: 'Grok Param Max',
          variants: [
            {
              id: 'std',
              label: 'Standard',
              isDefault: true,
              parameters: [{ id: 'context', value: '200k' }],
            },
            {
              id: 'max',
              label: 'Max',
              maxMode: true,
              parameters: [{ id: 'context', value: '200k' }],
            },
          ],
        },
      ],
    }, 4000);

    const stdOpt = maxOnlyCatalog.options.find(o => o.label === 'Grok Dual Standard')!;
    const maxOpt = maxOnlyCatalog.options.find(o => o.label === 'Grok Dual Max')!;
    assert.ok(stdOpt);
    assert.ok(maxOpt);

    const maxEntry = maxOnlyCatalog.byId.get(maxOpt.id)!;
    const stdEntry = maxOnlyCatalog.byId.get(stdOpt.id)!;
    assert.deepEqual(
      resolveSessionModelDisplay(
        { sessionId: 's-max', requestedModel: toRequestedModel(maxEntry).requestedModel },
        maxOnlyCatalog,
      ),
      { current: 'Grok Dual Max', currentId: maxOpt.id },
    );
    assert.deepEqual(
      resolveSessionModelDisplay(
        { sessionId: 's-std', requestedModel: toRequestedModel(stdEntry).requestedModel },
        maxOnlyCatalog,
      ),
      { current: 'Grok Dual Standard', currentId: stdOpt.id },
    );

    // Parameter tie-break must also honor requested.maxMode (including proto3 omitted false vs true).
    const paramStdOpt = maxOnlyCatalog.options.find(o => o.label === 'Grok Param Max Standard')!;
    const paramMaxOpt = maxOnlyCatalog.options.find(o => o.label === 'Grok Param Max Max')!;
    assert.deepEqual(
      resolveSessionModelDisplay(
        {
          sessionId: 's-tie-max',
          requestedModel: {
            modelId: 'grok-param-max',
            maxMode: true,
            parameters: [{ id: 'context', value: '200k' }],
          },
        },
        maxOnlyCatalog,
      ),
      { current: 'Grok Param Max Max', currentId: paramMaxOpt.id },
    );
    assert.deepEqual(
      resolveSessionModelDisplay(
        {
          sessionId: 's-tie-std',
          requestedModel: {
            modelId: 'grok-param-max',
            maxMode: false,
            parameters: [{ id: 'context', value: '200k' }],
          },
        },
        maxOnlyCatalog,
      ),
      { current: 'Grok Param Max Standard', currentId: paramStdOpt.id },
    );
  });

  it('recognizes real daemon ListModels variant fields isDefaultNonMax, isDefaultMax, and isMaxMode', () => {
    const liveLikeCatalog = buildGrokBuildModelCatalog({
      defaultModelId: 'auto-smart',
      models: [
        {
          modelId: 'auto-smart',
          displayName: 'Auto',
          parameters: [
            {
              id: 'optimize_for',
              displayName: 'Optimize For',
              options: [
                { value: 'intelligence', displayName: 'Intelligence' },
                { value: 'balanced', displayName: 'Balance' },
                { value: 'cost', displayName: 'Cost' },
              ],
            },
          ],
          variants: [
            { parameters: [{ id: 'optimize_for', value: 'intelligence' }] },
            {
              parameters: [{ id: 'optimize_for', value: 'balanced' }],
              isDefaultNonMax: true,
              isDefaultMax: true,
            },
            { parameters: [{ id: 'optimize_for', value: 'cost' }] },
          ],
        },
        {
          modelId: 'grok-4.7',
          displayName: 'Grok 4.7',
          parameters: [
            {
              id: 'context',
              options: [
                { value: '256k', displayName: '256K' },
                { value: '500k', displayName: '500K' },
              ],
            },
            {
              id: 'reasoning_effort',
              options: [
                { value: 'low', displayName: 'Low' },
                { value: 'high', displayName: 'High' },
                { value: 'xhigh', displayName: 'Extra High' },
              ],
            },
            {
              id: 'fast',
              options: [
                { value: 'false', displayName: 'false' },
                { value: 'true', displayName: 'Fast' },
              ],
            },
          ],
          variants: [
            {
              parameters: [
                { id: 'context', value: '256k' },
                { id: 'reasoning_effort', value: 'low' },
                { id: 'fast', value: 'false' },
              ],
            },
            {
              parameters: [
                { id: 'context', value: '256k' },
                { id: 'reasoning_effort', value: 'high' },
                { id: 'fast', value: 'true' },
              ],
              isDefaultNonMax: true,
              isDefaultMax: true,
            },
            {
              parameters: [
                { id: 'context', value: '500k' },
                { id: 'reasoning_effort', value: 'xhigh' },
                { id: 'fast', value: 'false' },
              ],
              isMaxMode: true,
            },
          ],
        },
      ],
    }, 5000);

    // auto-smart picks isDefaultNonMax=true ("balanced" -> "Auto Balance"), NOT variants[0] ("Auto Intelligence").
    assert.equal(liveLikeCatalog.defaultOptionId, 'auto-smart::optimize_for=balanced');
    assert.deepEqual(
      resolveSessionModelDisplay({ sessionId: 's-unset' }, liveLikeCatalog),
      { current: 'Auto Balance', currentId: 'auto-smart::optimize_for=balanced' },
    );

    // grok-4.7 picks isDefaultNonMax=true ("high", 256k, fast=true) as default non-max baseline.
    assert.equal(liveLikeCatalog.defaultByModelId.get('grok-4.7'), 'grok-4.7::reasoning_effort=high');
    const grokXhigh = liveLikeCatalog.byId.get('grok-4.7::reasoning_effort=xhigh');
    assert.ok(grokXhigh);
    assert.equal(grokXhigh.maxMode, undefined);
    assert.deepEqual(grokXhigh.parameters, [
      { id: 'context', value: '256k' },
      { id: 'reasoning_effort', value: 'xhigh' },
      { id: 'fast', value: 'true' },
    ]);

    // 5th arg defaultModel overrides catalog fallback for unset sessions, while explicit session/override still win.
    const desktopDefault = {
      modelId: 'grok-4.7',
      maxMode: true,
      parameters: [
        { id: 'context', value: '500k' },
        { id: 'reasoning_effort', value: 'xhigh' },
        { id: 'fast', value: 'false' },
      ],
    };
    assert.deepEqual(
      resolveSessionModelDisplay({ sessionId: 's-new' }, liveLikeCatalog, null, undefined, desktopDefault),
      { current: 'Grok 4.7 Extra High', currentId: 'grok-4.7::reasoning_effort=xhigh' },
    );
    assert.deepEqual(
      resolveSessionModelDisplay(
        {
          sessionId: 's-has-model',
          requestedModel: { modelId: 'auto-smart', parameters: [{ id: 'optimize_for', value: 'cost' }] },
        },
        liveLikeCatalog,
        null,
        undefined,
        desktopDefault,
      ),
      { current: 'Auto Cost', currentId: 'auto-smart::optimize_for=cost' },
    );
    assert.deepEqual(
      resolveSessionModelDisplay(
        { sessionId: 's-override' },
        liveLikeCatalog,
        { id: 'grok-4.7::reasoning_effort=low', label: 'Grok 4.7 Low' },
        undefined,
        desktopDefault,
      ),
      { current: 'Grok 4.7 Low', currentId: 'grok-4.7::reasoning_effort=low' },
    );
  });

  it('parseDesktopComposerDefaultModel reads aiSettings.modelConfig.composer cleanly and safely', () => {
    assert.deepEqual(
      parseDesktopComposerDefaultModel(JSON.stringify({
        aiSettings: {
          modelConfig: {
            composer: {
              modelName: 'grok-4.7',
              maxMode: true,
              selectedModels: [
                {
                  modelId: 'grok-4.7',
                  parameters: [
                    { id: 'context', value: '500k' },
                    { id: 'reasoning_effort', value: 'xhigh' },
                    { id: 'fast', value: 'false' },
                  ],
                },
              ],
            },
          },
        },
      })),
      {
        modelId: 'grok-4.7',
        maxMode: true,
        parameters: [
          { id: 'context', value: '500k' },
          { id: 'reasoning_effort', value: 'xhigh' },
          { id: 'fast', value: 'false' },
        ],
      },
    );

    assert.deepEqual(
      parseDesktopComposerDefaultModel(JSON.stringify({
        aiSettings: { modelConfig: { composer: { modelName: 'grok-4.7', maxMode: false } } },
      })),
      { modelId: 'grok-4.7', maxMode: false },
    );

    assert.equal(
      parseDesktopComposerDefaultModel(JSON.stringify({
        aiSettings: { modelConfig: { composer: { modelName: 'default' } } },
      })),
      null,
    );
    assert.equal(parseDesktopComposerDefaultModel('not json'), null);
    assert.equal(parseDesktopComposerDefaultModel('{}'), null);
  });

  it('parseMoltenPrefsLocalModel / parseMoltenPrefsDefaultModel mirrors Molten local default model resolution', () => {
    // 1. defaultModel === 'last-model-used': prefers lastUsedModels.local (with object params + maxMode).
    const livePrefs = JSON.stringify({
      defaultModel: 'last-model-used',
      lastUsedModels: {
        local: {
          id: 'grok-4.7',
          params: { context: '500k', reasoning_effort: 'xhigh', fast: 'false' },
          maxMode: true,
        },
        cloud: { id: 'grok-4.6', params: { effort: 'high' } },
      },
      newChatModels: {
        local: { id: 'composer-2.5', params: {} },
      },
    });
    assert.deepEqual(parseMoltenPrefsLocalModel(livePrefs), {
      configured: true,
      model: {
        modelId: 'grok-4.7',
        maxMode: true,
        parameters: [
          { id: 'context', value: '500k' },
          { id: 'reasoning_effort', value: 'xhigh' },
          { id: 'fast', value: 'false' },
        ],
      },
    });
    assert.deepEqual(parseMoltenPrefsDefaultModel(livePrefs), parseMoltenPrefsLocalModel(livePrefs).model);

    // 2. defaultModel === 'cursor-default': prefers newChatModels.local unless disabled in modelToggles.
    assert.deepEqual(
      parseMoltenPrefsLocalModel(JSON.stringify({
        defaultModel: 'cursor-default',
        lastUsedModels: { local: { id: 'grok-4.7', params: { reasoning_effort: 'xhigh' } } },
        newChatModels: { local: { id: 'auto-smart', params: { optimize_for: 'balanced' } } },
      })),
      {
        configured: true,
        model: {
          modelId: 'auto-smart',
          parameters: [{ id: 'optimize_for', value: 'balanced' }],
        },
      },
    );
    assert.deepEqual(
      parseMoltenPrefsLocalModel(JSON.stringify({
        defaultModel: 'cursor-default',
        modelToggles: { 'composer-2.5': false },
        lastUsedModels: { local: { id: 'grok-4.7', params: { reasoning_effort: 'low' } } },
        newChatModels: { local: { id: 'composer-2.5', params: {} } },
      })),
      {
        configured: true,
        model: {
          modelId: 'grok-4.7',
          parameters: [{ id: 'reasoning_effort', value: 'low' }],
        },
      },
    );

    // 3. Empty params hydrates from modelParameterPreferences[id].
    assert.deepEqual(
      parseMoltenPrefsLocalModel(JSON.stringify({
        defaultModel: 'last-model-used',
        lastUsedModels: { local: { id: 'grok-4.7', params: {} } },
        modelParameterPreferences: {
          'grok-4.7': { context: '500k', reasoning_effort: 'xhigh', fast: 'false' },
        },
      })),
      {
        configured: true,
        model: {
          modelId: 'grok-4.7',
          parameters: [
            { id: 'context', value: '500k' },
            { id: 'reasoning_effort', value: 'xhigh' },
            { id: 'fast', value: 'false' },
          ],
        },
      },
    );

    // 4. Explicit id === 'default' marks configured=true with model=null so caller does not fall back to stale vscdb.
    assert.deepEqual(
      parseMoltenPrefsLocalModel(JSON.stringify({
        defaultModel: 'last-model-used',
        lastUsedModels: { local: { id: 'default', params: {} } },
      })),
      { configured: true, model: null },
    );

    // 5. Unconfigured / null local entry / invalid JSON -> configured=false, model=null.
    assert.deepEqual(
      parseMoltenPrefsLocalModel(JSON.stringify({ lastUsedModels: { local: null }, newChatModels: { local: null } })),
      { configured: false, model: null },
    );
    assert.deepEqual(parseMoltenPrefsLocalModel('not json'), { configured: false, model: null });
    assert.deepEqual(parseMoltenPrefsLocalModel('{}'), { configured: false, model: null });
  });

  it('canonicalSessionModelKey and doesSessionModelMatchSelection handle parameter order, proto3 maxMode, and catalog/fallback matching', () => {
    // Parameter order and proto3 omitted maxMode vs false produce identical canonical keys.
    const k1 = canonicalSessionModelKey({
      requestedModel: {
        modelId: 'grok-4.7',
        maxMode: false,
        parameters: [
          { id: 'reasoning_effort', value: 'low' },
          { id: 'context', value: '256k' },
        ],
      },
    });
    const k2 = canonicalSessionModelKey({
      requestedModel: {
        modelId: 'grok-4.7',
        parameters: [
          { id: 'context', value: '256k' },
          { id: 'reasoning_effort', value: 'low' },
        ],
      },
    });
    const k3 = canonicalSessionModelKey({
      requestedModel: {
        modelId: 'grok-4.7',
        maxMode: true,
        parameters: [
          { id: 'context', value: '256k' },
          { id: 'reasoning_effort', value: 'low' },
        ],
      },
    });
    assert.ok(k1);
    assert.equal(k1, k2);
    assert.notEqual(k1, k3);
    assert.equal(canonicalSessionModelKey({ modelId: 'composer-2.5' }), 'id:composer-2.5');
    assert.equal(canonicalSessionModelKey({}), undefined);

    // Matching with catalog loaded.
    const grokHighSession: GrokBuildSessionSummary = {
      sessionId: 's-1',
      requestedModel: {
        modelId: 'grok-4.7',
        parameters: [
          { id: 'reasoning_effort', value: 'high' },
          { id: 'fast', value: 'off' },
        ],
      },
    };
    assert.equal(
      doesSessionModelMatchSelection(grokHighSession, { id: grokHighOpt.id, label: grokHighOpt.label }, catalog),
      true,
    );
    assert.equal(
      doesSessionModelMatchSelection(grokHighSession, { id: grokMediumOpt.id, label: grokMediumOpt.label }, catalog),
      false,
    );
    assert.equal(
      doesSessionModelMatchSelection({ sessionId: 's-auto', requestedModel: { modelId: 'auto-smart' } }, { id: 'auto-smart', label: 'Auto' }, catalog),
      true,
    );

    // Matching without catalog loaded (fallback parser for modelId::param=val and bare ids).
    assert.equal(
      doesSessionModelMatchSelection(grokHighSession, { id: 'grok-4.7::reasoning_effort=high', label: 'Grok 4.7 High' }, null),
      true,
    );
    assert.equal(
      doesSessionModelMatchSelection(grokHighSession, { id: 'grok-4.7::reasoning_effort=low', label: 'Grok 4.7 Low' }, null),
      false,
    );
    assert.equal(
      doesSessionModelMatchSelection({ sessionId: 's-2', modelId: 'auto-smart' }, { id: 'auto-smart', label: 'Auto' }, null),
      true,
    );
    assert.equal(
      doesSessionModelMatchSelection({ sessionId: 's-empty' }, { id: grokHighOpt.id, label: grokHighOpt.label }, catalog),
      false,
    );
  });
});
