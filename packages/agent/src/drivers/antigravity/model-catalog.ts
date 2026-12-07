import type { ModelGroup, ModelOption } from '@lifeline/protocol';
import type { HubModelConfig, HubModelConfigData, HubStep } from './client.js';

export interface HubModelCatalog {
  options: ModelOption[];
  groups: ModelGroup[];
  defaultModelId?: string;
  byId: Map<string, ModelOption>;
  fetchedAt: number;
}

const PLANNER_STEP = 'CORTEX_STEP_TYPE_PLANNER_RESPONSE';
const ORCHESTRATOR_LABEL_RE = /^Orchestrator \((.+)\)$/;

interface ValidModelEntry {
  config: HubModelConfig;
  label: string;
  modelId: string;
  originalIndex: number;
}

function toOption(
  entry: ValidModelEntry,
  fields: {
    label: string;
    groupId: string;
    groupLabel: string;
    thinking?: string;
  },
): ModelOption {
  const description = typeof entry.config.tagDescription === 'string' && entry.config.tagDescription.trim().length > 0
    ? entry.config.tagDescription.trim()
    : undefined;
  const tag = typeof entry.config.tagTitle === 'string' && entry.config.tagTitle.trim().length > 0
    ? entry.config.tagTitle.trim()
    : undefined;
  return {
    id: entry.modelId,
    label: fields.label,
    groupId: fields.groupId,
    groupLabel: fields.groupLabel,
    ...(fields.thinking ? { thinking: fields.thinking } : {}),
    ...(description ? { description } : {}),
    ...(tag ? { tag } : {}),
  };
}

function matchThinkingEntry(
  groupLabel: string,
  thinkingSuffix: string,
  thinkingDisplayName: string,
  byLabel: Map<string, ValidModelEntry>,
): ValidModelEntry | undefined {
  const primarySuffix = thinkingSuffix.toLowerCase() === 'xhigh' ? 'XHigh' : thinkingDisplayName;
  const candidates = [
    `${groupLabel} (${primarySuffix})`,
    `${groupLabel} (${thinkingDisplayName})`,
    ...(thinkingSuffix ? [`${groupLabel} (${thinkingSuffix})`] : []),
  ];
  for (const candidate of candidates) {
    const found = byLabel.get(candidate);
    if (found !== undefined)
      return found;
  }
  return undefined;
}

/**
 * Build a grouped two-level model catalog from `GetCascadeModelConfigData`.
 *
 * Pure function with zero hardcoded model enums: everything is derived from
 * `clientModelConfigs`, `clientModelSorts`, `groupedModels`, and `defaultOverrideModelConfig`.
 */
export function buildModelCatalog(data: HubModelConfigData, fetchedAt = 0): HubModelCatalog {
  const rawConfigs = Array.isArray(data.clientModelConfigs) ? data.clientModelConfigs : [];
  if (rawConfigs.length === 0)
    return { options: [], groups: [], byId: new Map(), fetchedAt };

  const validEntries: ValidModelEntry[] = [];
  for (let i = 0; i < rawConfigs.length; i++) {
    const config = rawConfigs[i];
    const label = typeof config?.label === 'string' ? config.label.trim() : '';
    const modelId = typeof config?.modelOrAlias?.model === 'string' ? config.modelOrAlias.model.trim() : '';
    if (label.length === 0 || modelId.length === 0)
      continue;
    validEntries.push({ config, label, modelId, originalIndex: i });
  }

  if (validEntries.length === 0)
    return { options: [], groups: [], byId: new Map(), fetchedAt };

  const sortOrder = new Map<string, number>();
  const sortGroups = data.clientModelSorts?.[0]?.groups ?? [];
  for (const group of sortGroups) {
    for (const rawLabel of group?.modelLabels ?? []) {
      const label = typeof rawLabel === 'string' ? rawLabel.trim() : '';
      if (label.length > 0 && !sortOrder.has(label))
        sortOrder.set(label, sortOrder.size);
    }
  }

  const orderedEntries = validEntries.slice().sort((a, b) => {
    const rankA = sortOrder.get(a.label) ?? Number.POSITIVE_INFINITY;
    const rankB = sortOrder.get(b.label) ?? Number.POSITIVE_INFINITY;
    if (rankA !== rankB)
      return rankA - rankB;
    return a.originalIndex - b.originalIndex;
  });

  const byLabel = new Map<string, ValidModelEntry>();
  for (const entry of orderedEntries) {
    if (!byLabel.has(entry.label))
      byLabel.set(entry.label, entry);
  }

  // 1. Pre-build base groups from `groupedModels` and map every matched config label to its groupId.
  const builtGroups = new Map<string, ModelGroup>();
  const labelToGroupId = new Map<string, string>();
  const groupedModels = data.groupedModels ?? {};
  for (const [groupId, groupConfig] of Object.entries(groupedModels)) {
    const groupLabel = typeof groupConfig?.displayName === 'string' && groupConfig.displayName.trim().length > 0
      ? groupConfig.displayName.trim()
      : groupId;
    const levels = Array.isArray(groupConfig?.supportedThinkingLevels) ? groupConfig.supportedThinkingLevels : [];
    const groupOptions: ModelOption[] = [];
    const seenIds = new Set<string>();
    for (const level of levels) {
      const suffix = typeof level?.thinkingSuffix === 'string' ? level.thinkingSuffix.trim() : '';
      const displayName = typeof level?.thinkingDisplayName === 'string' && level.thinkingDisplayName.trim().length > 0
        ? level.thinkingDisplayName.trim()
        : suffix;
      if (displayName.length === 0)
        continue;
      const entry = matchThinkingEntry(groupLabel, suffix, displayName, byLabel);
      if (entry === undefined || labelToGroupId.has(entry.label) || seenIds.has(entry.modelId))
        continue;
      seenIds.add(entry.modelId);
      labelToGroupId.set(entry.label, groupId);
      groupOptions.push(toOption(entry, {
        label: `${groupLabel} ${displayName}`,
        groupId,
        groupLabel,
        thinking: displayName,
      }));
    }
    if (groupOptions.length > 0)
      builtGroups.set(groupId, { id: groupId, label: groupLabel, options: groupOptions });
  }

  // 2. Group `Orchestrator (...)` configs not already claimed by `groupedModels`.
  const orchestratorOptions: ModelOption[] = [];
  const seenOrchIds = new Set<string>();
  for (const entry of orderedEntries) {
    if (labelToGroupId.has(entry.label))
      continue;
    const match = ORCHESTRATOR_LABEL_RE.exec(entry.label);
    if (!match)
      continue;
    const variant = match[1].trim();
    if (variant.length === 0 || seenOrchIds.has(entry.modelId))
      continue;
    seenOrchIds.add(entry.modelId);
    labelToGroupId.set(entry.label, 'orchestrator');
    orchestratorOptions.push(toOption(entry, {
      label: `Orchestrator ${variant}`,
      groupId: 'orchestrator',
      groupLabel: 'Orchestrator',
      thinking: variant,
    }));
  }
  if (orchestratorOptions.length > 0)
    builtGroups.set('orchestrator', { id: 'orchestrator', label: 'Orchestrator', options: orchestratorOptions });

  // 3. Emit groups in first-appearance order according to `orderedEntries`.
  const groups: ModelGroup[] = [];
  const emittedGroups = new Set<string>();
  const emittedStandaloneIds = new Set<string>();
  for (const entry of orderedEntries) {
    const groupId = labelToGroupId.get(entry.label);
    if (groupId !== undefined) {
      if (emittedGroups.has(groupId))
        continue;
      const group = builtGroups.get(groupId);
      if (group !== undefined) {
        emittedGroups.add(groupId);
        groups.push(group);
      }
      continue;
    }
    if (emittedStandaloneIds.has(entry.modelId))
      continue;
    emittedStandaloneIds.add(entry.modelId);
    groups.push({
      id: entry.label,
      label: entry.label,
      options: [
        toOption(entry, {
          label: entry.label,
          groupId: entry.label,
          groupLabel: entry.label,
        }),
      ],
    });
  }

  const options = groups.flatMap(group => group.options);
  const byId = new Map<string, ModelOption>();
  for (const option of options) {
    if (!byId.has(option.id))
      byId.set(option.id, option);
  }

  const rawDefault = data.defaultOverrideModelConfig?.modelOrAlias?.model;
  const defaultModelId = typeof rawDefault === 'string' && rawDefault.trim().length > 0
    ? rawDefault.trim()
    : undefined;

  return {
    options,
    groups,
    ...(defaultModelId !== undefined ? { defaultModelId } : {}),
    byId,
    fetchedAt,
  };
}

/**
 * Extract the most recently used model enum from trajectory steps.
 * Only inspects `CORTEX_STEP_TYPE_PLANNER_RESPONSE` steps' `metadata.modelUsage.model`.
 */
export function lastModelIdFromSteps(steps: readonly HubStep[]): string | undefined {
  for (let i = steps.length - 1; i >= 0; i--) {
    const step = steps[i];
    if (step?.type !== PLANNER_STEP)
      continue;
    const model = step.metadata?.modelUsage?.model;
    if (typeof model === 'string' && model.trim().length > 0)
      return model.trim();
  }
  return undefined;
}
