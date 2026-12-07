import type { HubModelConfigData, HubStep } from '../packages/agent/src/drivers/antigravity/client.js';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildModelCatalog,
  lastModelIdFromSteps,
} from '../packages/agent/src/drivers/antigravity/model-catalog.js';

function realisticHubModelData(): HubModelConfigData {
  return {
    clientModelConfigs: [
      { label: 'Gemini 4 Carbon (Low)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M601' }, tagTitle: 'New', tagDescription: 'Fast carbon' },
      { label: 'Gemini 4 Carbon (Medium)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M602' }, tagTitle: 'New', tagDescription: 'Balanced carbon' },
      { label: 'Gemini 4 Carbon (High)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M603' }, tagTitle: 'New', tagDescription: 'Deep carbon' },
      { label: 'Gemini 4 Neon (Low)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M530' }, tagTitle: 'New', tagDescription: 'Quick neon' },
      { label: 'Gemini 4 Neon (Medium)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M531' }, tagTitle: 'New', tagDescription: 'Standard neon' },
      { label: 'Gemini 4 Neon (High)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M532' }, tagTitle: 'New', tagDescription: 'For most deep reasoning and complex problems' },
      { label: 'Gemini 4 Neon (XHigh)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M535' }, tagTitle: 'New', tagDescription: 'Maximum reasoning depth' },
      { label: 'Gemini 4 Hydrogen (Low)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M701' } },
      { label: 'Gemini 4 Hydrogen (Medium)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M702' } },
      { label: 'Gemini 4 Hydrogen (High)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M703' } },
      { label: 'Orchestrator (Neon)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M537' }, tagTitle: 'New', tagDescription: 'Multi-step orchestrator' },
      { label: 'Orchestrator (Carbon)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M667' }, tagTitle: 'New' },
      { label: 'Orchestrator (Argon)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M681' }, tagTitle: 'New' },
      { label: 'Claude Opus 5.5 (Low)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M801' }, tagTitle: 'New' },
      { label: 'Claude Opus 5.5 (Medium)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M802' }, tagTitle: 'New' },
      { label: 'Claude Opus 5.5 (High)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M803' }, tagTitle: 'New' },
      { label: 'Claude Sonnet 5.5 (Low)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M901' }, tagTitle: 'New' },
      { label: 'Claude Sonnet 5.5 (Medium)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M902' }, tagTitle: 'New' },
      { label: 'Claude Sonnet 5.5 (High)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M903' }, tagTitle: 'New' },
      { label: 'Future Standalone Model', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M999' }, tagDescription: 'Ungrouped model' },
      // Custom alias-only entry should be skipped.
      { label: 'Custom Alias Only', modelOrAlias: { alias: 'my-byom-alias' } },
    ],
    clientModelSorts: [
      {
        name: 'Recommended',
        groups: [
          {
            modelLabels: [
              'Gemini 4 Neon (High)',
              'Gemini 4 Neon (XHigh)',
              'Gemini 4 Neon (Medium)',
              'Gemini 4 Neon (Low)',
              'Gemini 4 Carbon (Medium)',
              'Gemini 4 Hydrogen (Medium)',
              'Orchestrator (Neon)',
              'Orchestrator (Carbon)',
              'Orchestrator (Argon)',
              'Claude Opus 5.5 (Medium)',
              'Claude Sonnet 5.5 (Medium)',
              'Future Standalone Model',
            ],
          },
        ],
      },
    ],
    defaultOverrideModelConfig: {
      modelOrAlias: { model: 'MODEL_PLACEHOLDER_M532' },
    },
    groupedModels: {
      'gemini-4-neon': {
        displayName: 'Gemini 4 Neon',
        supportedThinkingLevels: [
          { thinkingSuffix: 'low', thinkingDisplayName: 'Low' },
          { thinkingSuffix: 'medium', thinkingDisplayName: 'Medium' },
          { thinkingSuffix: 'high', thinkingDisplayName: 'High' },
          { thinkingSuffix: 'xhigh', thinkingDisplayName: 'Extra High' },
        ],
      },
      'gemini-4-carbon': {
        displayName: 'Gemini 4 Carbon',
        supportedThinkingLevels: [
          { thinkingSuffix: 'low', thinkingDisplayName: 'Low' },
          { thinkingSuffix: 'medium', thinkingDisplayName: 'Medium' },
          { thinkingSuffix: 'high', thinkingDisplayName: 'High' },
        ],
      },
      'gemini-4-hydrogen': {
        displayName: 'Gemini 4 Hydrogen',
        supportedThinkingLevels: [
          { thinkingSuffix: 'low', thinkingDisplayName: 'Low' },
          { thinkingSuffix: 'medium', thinkingDisplayName: 'Medium' },
          { thinkingSuffix: 'high', thinkingDisplayName: 'High' },
        ],
      },
      'claude-opus-5-5': {
        displayName: 'Claude Opus 5.5',
        supportedThinkingLevels: [
          { thinkingSuffix: 'low', thinkingDisplayName: 'Low' },
          { thinkingSuffix: 'medium', thinkingDisplayName: 'Medium' },
          { thinkingSuffix: 'high', thinkingDisplayName: 'High' },
        ],
      },
      'claude-sonnet-5-5': {
        displayName: 'Claude Sonnet 5.5',
        supportedThinkingLevels: [
          { thinkingSuffix: 'low', thinkingDisplayName: 'Low' },
          { thinkingSuffix: 'medium', thinkingDisplayName: 'Medium' },
          { thinkingSuffix: 'high', thinkingDisplayName: 'High' },
        ],
      },
    },
  };
}

describe('buildModelCatalog', () => {
  it('groups 20 Hub configs into 5 base groups, Orchestrator, and ungrouped items in clientModelSorts order', () => {
    const catalog = buildModelCatalog(realisticHubModelData(), 1234);

    assert.equal(catalog.fetchedAt, 1234);
    assert.equal(catalog.defaultModelId, 'MODEL_PLACEHOLDER_M532');
    assert.equal(catalog.options.length, 20);
    assert.deepEqual(catalog.groups.map(g => g.id), [
      'gemini-4-neon',
      'gemini-4-carbon',
      'gemini-4-hydrogen',
      'orchestrator',
      'claude-opus-5-5',
      'claude-sonnet-5-5',
      'Future Standalone Model',
    ]);

    const neon = catalog.groups[0];
    assert.equal(neon.label, 'Gemini 4 Neon');
    assert.deepEqual(
      neon.options.map(o => ({ id: o.id, label: o.label, thinking: o.thinking })),
      [
        { id: 'MODEL_PLACEHOLDER_M530', label: 'Gemini 4 Neon Low', thinking: 'Low' },
        { id: 'MODEL_PLACEHOLDER_M531', label: 'Gemini 4 Neon Medium', thinking: 'Medium' },
        { id: 'MODEL_PLACEHOLDER_M532', label: 'Gemini 4 Neon High', thinking: 'High' },
        { id: 'MODEL_PLACEHOLDER_M535', label: 'Gemini 4 Neon Extra High', thinking: 'Extra High' },
      ],
    );

    const xhigh = catalog.byId.get('MODEL_PLACEHOLDER_M535');
    assert.deepEqual(xhigh, {
      id: 'MODEL_PLACEHOLDER_M535',
      label: 'Gemini 4 Neon Extra High',
      groupId: 'gemini-4-neon',
      groupLabel: 'Gemini 4 Neon',
      thinking: 'Extra High',
      description: 'Maximum reasoning depth',
      tag: 'New',
    });

    const orch = catalog.groups[3];
    assert.equal(orch.label, 'Orchestrator');
    assert.deepEqual(
      orch.options.map(o => ({ id: o.id, label: o.label, thinking: o.thinking })),
      [
        { id: 'MODEL_PLACEHOLDER_M537', label: 'Orchestrator Neon', thinking: 'Neon' },
        { id: 'MODEL_PLACEHOLDER_M667', label: 'Orchestrator Carbon', thinking: 'Carbon' },
        { id: 'MODEL_PLACEHOLDER_M681', label: 'Orchestrator Argon', thinking: 'Argon' },
      ],
    );

    const standalone = catalog.groups[6];
    assert.deepEqual(standalone, {
      id: 'Future Standalone Model',
      label: 'Future Standalone Model',
      options: [
        {
          id: 'MODEL_PLACEHOLDER_M999',
          label: 'Future Standalone Model',
          groupId: 'Future Standalone Model',
          groupLabel: 'Future Standalone Model',
          description: 'Ungrouped model',
        },
      ],
    });
  });

  it('returns an empty catalog when clientModelConfigs is missing or empty', () => {
    const empty1 = buildModelCatalog({});
    const empty2 = buildModelCatalog({ clientModelConfigs: [] });

    assert.deepEqual(empty1.options, []);
    assert.deepEqual(empty1.groups, []);
    assert.equal(empty1.byId.size, 0);
    assert.equal(empty1.defaultModelId, undefined);
    assert.deepEqual(empty2.options, []);
  });

  it('falls back to clientModelConfigs order when clientModelSorts is absent', () => {
    const data = realisticHubModelData();
    delete data.clientModelSorts;
    const catalog = buildModelCatalog(data);

    // Carbon appears before Neon in clientModelConfigs.
    assert.deepEqual(catalog.groups.slice(0, 2).map(g => g.id), ['gemini-4-carbon', 'gemini-4-neon']);
  });
});

describe('lastModelIdFromSteps', () => {
  it('returns the last PLANNER_RESPONSE metadata.modelUsage.model and skips other steps', () => {
    const steps: HubStep[] = [
      {
        type: 'CORTEX_STEP_TYPE_USER_INPUT',
        status: 'CORTEX_STEP_STATUS_DONE',
        metadata: { modelUsage: { model: 'MODEL_SHOULD_IGNORE' } },
      },
      {
        type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
        status: 'CORTEX_STEP_STATUS_DONE',
        metadata: { modelUsage: { model: 'MODEL_PLACEHOLDER_M535' } },
      },
      {
        type: 'CORTEX_STEP_TYPE_RUN_COMMAND',
        status: 'CORTEX_STEP_STATUS_DONE',
        metadata: { modelUsage: { model: 'MODEL_TOOL_IGNORE' } },
      },
      {
        type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
        status: 'CORTEX_STEP_STATUS_DONE',
        metadata: { modelUsage: { model: 'MODEL_PLACEHOLDER_M532' } },
      },
      {
        type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
        status: 'CORTEX_STEP_STATUS_RUNNING',
        metadata: {},
      },
    ];

    assert.equal(lastModelIdFromSteps(steps), 'MODEL_PLACEHOLDER_M532');
  });

  it('returns undefined when no planner step carries modelUsage.model', () => {
    assert.equal(lastModelIdFromSteps([]), undefined);
    assert.equal(
      lastModelIdFromSteps([
        { type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE' },
        { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', metadata: { modelUsage: {} } },
      ]),
      undefined,
    );
  });
});
