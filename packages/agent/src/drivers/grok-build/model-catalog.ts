import type { ModelGroup, ModelInfo, ModelOption, ModelOptionsData } from '@lifeline/protocol';
import type { ModelSelection } from '../local-api/model-selection.js';
import type {
  GrokBuildListModelsResponse,
  GrokBuildModel,
  GrokBuildModelParameter,
  GrokBuildModelParameterValue,
  GrokBuildModelVariant,
  GrokBuildRequestedModel,
  GrokBuildSessionSummary,
} from './client.js';

const PRIMARY_PARAM_PRIORITY = [
  'reasoning_effort',
  'effort',
  'thinking_effort',
  'thinking',
  'reasoning',
  'optimize_for',
] as const;

const KNOWN_VALUE_LABELS: Record<string, string> = {
  'xhigh': 'Extra High',
  'extra_high': 'Extra High',
  'extra-high': 'Extra High',
  'high': 'High',
  'medium': 'Medium',
  'low': 'Low',
  'minimal': 'Minimal',
  'none': 'None',
  'off': 'Off',
  'on': 'On',
  'fast': 'Fast',
  'standard': 'Standard',
  'max': 'Max',
};

export interface GrokBuildCatalogEntry {
  id: string;
  label: string;
  modelId: string;
  displayName: string;
  option: ModelOption;
  maxMode?: boolean;
  parameters: GrokBuildModelParameterValue[];
  isDefaultForModel: boolean;
  primaryParamId?: string;
  primaryParamValue?: string;
}

export interface GrokBuildModelCatalog extends ModelOptionsData {
  options: ModelOption[];
  groups: ModelGroup[];
  defaultOptionId?: string;
  byId: Map<string, GrokBuildCatalogEntry>;
  /** Maps raw `modelId` to the default selectable option ID for that model. */
  defaultByModelId: Map<string, string>;
  fetchedAt: number;
}

interface NormalizedChoice {
  value: string;
  label: string;
  description?: string;
}

interface NormalizedParameter {
  id: string;
  defaultValue?: string;
  choices: NormalizedChoice[];
}

function nonEmptyTrimmed(value: unknown): string | undefined {
  if (typeof value !== 'string')
    return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function humanizeValue(raw: string): string {
  const lower = raw.toLowerCase();
  if (lower in KNOWN_VALUE_LABELS)
    return KNOWN_VALUE_LABELS[lower];
  if (/^\d+[km]$/i.test(raw))
    return raw.toUpperCase();
  return raw
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map(word => word[0].toUpperCase() + word.slice(1))
    .join(' ');
}

function formatVariantFullLabel(displayName: string, variantLabel: string): string {
  const suffix = variantLabel.trim();
  if (suffix.length === 0)
    return displayName;
  if (suffix.toLowerCase().startsWith(displayName.toLowerCase()))
    return suffix;
  return `${displayName} ${suffix}`;
}

function stripDisplayNamePrefix(displayName: string, rawLabel: string): string {
  const trimmed = rawLabel.trim();
  if (trimmed.length === 0)
    return '';
  const lowerDisplay = displayName.toLowerCase();
  const lowerRaw = trimmed.toLowerCase();
  if (lowerRaw.startsWith(lowerDisplay)) {
    const rest = trimmed.slice(displayName.length).replace(/^[\s:(-]+/, '').replace(/\)$/, '').trim();
    if (rest.length > 0)
      return rest;
  }
  return trimmed;
}

function normalizeParameterChoices(param: GrokBuildModelParameter): NormalizedChoice[] {
  const rawList: readonly unknown[] = Array.isArray(param.options)
    ? param.options
    : Array.isArray(param.values)
      ? param.values
      : [];

  const choices: NormalizedChoice[] = [];
  const seen = new Set<string>();
  for (const raw of rawList) {
    if (typeof raw === 'string') {
      const value = raw.trim();
      if (value.length === 0 || seen.has(value))
        continue;
      seen.add(value);
      choices.push({ value, label: humanizeValue(value) });
      continue;
    }
    if (typeof raw !== 'object' || raw === null)
      continue;
    const opt = raw as Record<string, unknown>;
    const value = nonEmptyTrimmed(opt.value);
    if (!value || seen.has(value))
      continue;
    seen.add(value);
    const label = nonEmptyTrimmed(opt.displayName)
      ?? nonEmptyTrimmed(opt.label)
      ?? humanizeValue(value);
    const description = nonEmptyTrimmed(opt.description);
    choices.push({
      value,
      label,
      ...(description ? { description } : {}),
    });
  }
  return choices;
}

function normalizeParameters(rawParams: readonly GrokBuildModelParameter[] | undefined): NormalizedParameter[] {
  if (!Array.isArray(rawParams))
    return [];
  const out: NormalizedParameter[] = [];
  const seen = new Set<string>();
  for (const param of rawParams) {
    const id = nonEmptyTrimmed(param?.id);
    if (!id || seen.has(id))
      continue;
    seen.add(id);
    const defaultValue = nonEmptyTrimmed(param.defaultValue);
    const choices = normalizeParameterChoices(param);
    out.push({
      id,
      ...(defaultValue ? { defaultValue } : {}),
      choices,
    });
  }
  return out;
}

function normalizeVariantParams(raw: readonly GrokBuildModelParameterValue[] | undefined): GrokBuildModelParameterValue[] {
  if (!Array.isArray(raw))
    return [];
  const out: GrokBuildModelParameterValue[] = [];
  const seen = new Set<string>();
  for (const p of raw) {
    const id = nonEmptyTrimmed(p?.id);
    const value = nonEmptyTrimmed(p?.value);
    if (!id || !value || seen.has(id))
      continue;
    seen.add(id);
    out.push({ id, value });
  }
  return out;
}

function variantMaxMode(v: GrokBuildModelVariant | undefined): boolean | undefined {
  if (!v)
    return undefined;
  if (typeof v.maxMode === 'boolean')
    return v.maxMode;
  if (typeof v.isMaxMode === 'boolean')
    return v.isMaxMode;
  return undefined;
}

function isVariantDefaultNonMax(v: GrokBuildModelVariant): boolean {
  if (v.isDefaultNonMax === true)
    return true;
  return v.isDefault === true && variantMaxMode(v) !== true;
}

function isVariantDefaultAny(v: GrokBuildModelVariant): boolean {
  return v.isDefaultNonMax === true || v.isDefaultMax === true || v.isDefault === true;
}

function pickBaselineVariant(variants: readonly GrokBuildModelVariant[]): GrokBuildModelVariant | undefined {
  if (variants.length === 0)
    return undefined;
  return variants.find(v => isVariantDefaultNonMax(v))
    ?? variants.find(v => isVariantDefaultAny(v))
    ?? variants.find(v => variantMaxMode(v) !== true)
    ?? variants[0];
}

function primaryParamRank(paramId: string): number {
  const lower = paramId.toLowerCase();
  const idx = (PRIMARY_PARAM_PRIORITY as readonly string[]).indexOf(lower);
  return idx >= 0 ? idx : PRIMARY_PARAM_PRIORITY.length;
}

function pickPrimaryParameter(params: readonly NormalizedParameter[]): NormalizedParameter | undefined {
  const multi = params.filter(p => p.choices.length > 1);
  if (multi.length === 0)
    return undefined;
  let best = multi[0];
  let bestRank = primaryParamRank(best.id);
  for (let i = 1; i < multi.length; i++) {
    const rank = primaryParamRank(multi[i].id);
    if (rank < bestRank) {
      best = multi[i];
      bestRank = rank;
    }
  }
  return best;
}

function resolveBaseMaxMode(
  model: GrokBuildModel,
  baselineVariant: GrokBuildModelVariant | undefined,
): boolean | undefined {
  const baselineMax = variantMaxMode(baselineVariant);
  if (baselineMax !== undefined)
    return baselineMax;
  if (typeof model.defaultMaxMode === 'boolean')
    return model.defaultMaxMode;
  if (model.supportsMaxMode === true)
    return false;
  return undefined;
}

function buildOptionId(modelId: string, paramId: string, value: string): string {
  return `${modelId}::${paramId}=${encodeURIComponent(value)}`;
}

function paramMapOf(params: readonly GrokBuildModelParameterValue[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const p of params)
    map.set(p.id, p.value);
  return map;
}

function buildSingleVariantEntries(
  modelId: string,
  displayName: string,
  modelDescription: string | undefined,
  maxMode: boolean | undefined,
  parameters: GrokBuildModelParameterValue[],
): { group: ModelGroup; entries: GrokBuildCatalogEntry[]; defaultOptionId: string } {
  const option: ModelOption = {
    id: modelId,
    label: displayName,
    groupId: modelId,
    groupLabel: displayName,
    ...(modelDescription ? { description: modelDescription } : {}),
  };
  const entry: GrokBuildCatalogEntry = {
    id: option.id,
    label: option.label,
    modelId,
    displayName,
    option,
    ...(maxMode !== undefined ? { maxMode } : {}),
    parameters,
    isDefaultForModel: true,
  };
  return {
    group: { id: modelId, label: displayName, options: [option] },
    entries: [entry],
    defaultOptionId: option.id,
  };
}

function buildEntriesFromVariantsOnly(
  model: GrokBuildModel,
  modelId: string,
  displayName: string,
  modelDescription: string | undefined,
  variants: readonly GrokBuildModelVariant[],
): { group: ModelGroup; entries: GrokBuildCatalogEntry[]; defaultOptionId: string } {
  const baseline = pickBaselineVariant(variants);
  const baselineMaxMode = resolveBaseMaxMode(model, baseline);
  const baselineParams = normalizeVariantParams(baseline?.parameters);

  if (variants.length <= 1) {
    return buildSingleVariantEntries(modelId, displayName, modelDescription, baselineMaxMode, baselineParams);
  }

  // Collect all distinct parameter values across variants.
  const distinctByParam = new Map<string, Set<string>>();
  for (const v of variants) {
    for (const p of normalizeVariantParams(v.parameters)) {
      let set = distinctByParam.get(p.id);
      if (!set) {
        set = new Set<string>();
        distinctByParam.set(p.id, set);
      }
      set.add(p.value);
    }
  }

  const multiParamIds = [...distinctByParam.entries()]
    .filter(([, values]) => values.size > 1)
    .map(([id]) => id);

  if (multiParamIds.length > 0) {
    let primaryId = multiParamIds[0];
    let bestRank = primaryParamRank(primaryId);
    for (let i = 1; i < multiParamIds.length; i++) {
      const rank = primaryParamRank(multiParamIds[i]);
      if (rank < bestRank) {
        primaryId = multiParamIds[i];
        bestRank = rank;
      }
    }

    const baseMap = paramMapOf(baselineParams);
    const basePrimaryVal = baseMap.get(primaryId);
    const filtered: Array<{ variant: GrokBuildModelVariant; params: GrokBuildModelParameterValue[]; primaryVal: string }> = [];
    const seenPrimaryVals = new Set<string>();

    for (const v of variants) {
      if (Boolean(variantMaxMode(v)) !== Boolean(baselineMaxMode))
        continue;
      const params = normalizeVariantParams(v.parameters);
      const map = paramMapOf(params);
      const primaryVal = map.get(primaryId);
      if (!primaryVal)
        continue;

      let matchesOtherAxes = true;
      for (const k of distinctByParam.keys()) {
        if (k === primaryId)
          continue;
        if (map.get(k) !== baseMap.get(k)) {
          matchesOtherAxes = false;
          break;
        }
      }
      if (!matchesOtherAxes)
        continue;

      if (seenPrimaryVals.has(primaryVal)) {
        // Prefer an explicitly default variant if duplicate primary values exist.
        if (isVariantDefaultAny(v)) {
          const idx = filtered.findIndex(item => item.primaryVal === primaryVal);
          if (idx >= 0)
            filtered[idx] = { variant: v, params, primaryVal };
        }
        continue;
      }
      seenPrimaryVals.add(primaryVal);
      filtered.push({ variant: v, params, primaryVal });
    }

    if (filtered.length <= 1) {
      const only = filtered[0];
      const onlyMax = only ? variantMaxMode(only.variant) : undefined;
      return buildSingleVariantEntries(
        modelId,
        displayName,
        modelDescription,
        onlyMax !== undefined ? onlyMax : baselineMaxMode,
        only ? only.params : baselineParams,
      );
    }

    const entries: GrokBuildCatalogEntry[] = [];
    let defaultOptionId = '';
    for (const item of filtered) {
      const rawVariantLabel = nonEmptyTrimmed(item.variant.displayName) ?? nonEmptyTrimmed(item.variant.label);
      const thinking = rawVariantLabel
        ? stripDisplayNamePrefix(displayName, rawVariantLabel)
        : humanizeValue(item.primaryVal);
      const optionId = buildOptionId(modelId, primaryId, item.primaryVal);
      const fullLabel = formatVariantFullLabel(displayName, thinking);
      const itemMax = variantMaxMode(item.variant);
      const maxMode = itemMax !== undefined ? itemMax : baselineMaxMode;
      const option: ModelOption = {
        id: optionId,
        label: fullLabel,
        groupId: modelId,
        groupLabel: displayName,
        thinking,
        ...(modelDescription ? { description: modelDescription } : {}),
      };
      const isDefaultForModel = item.variant === baseline || item.primaryVal === basePrimaryVal;
      if (isDefaultForModel && defaultOptionId.length === 0)
        defaultOptionId = optionId;
      entries.push({
        id: optionId,
        label: fullLabel,
        modelId,
        displayName,
        option,
        ...(maxMode !== undefined ? { maxMode } : {}),
        parameters: item.params,
        isDefaultForModel,
        primaryParamId: primaryId,
        primaryParamValue: item.primaryVal,
      });
    }

    if (defaultOptionId.length === 0) {
      defaultOptionId = entries[0].id;
      entries[0].isDefaultForModel = true;
    }

    return {
      group: { id: modelId, label: displayName, options: entries.map(e => e.option) },
      entries,
      defaultOptionId,
    };
  }

  // Variants differ without parameter axes (e.g., distinct variant labels or maxMode alone).
  const entries: GrokBuildCatalogEntry[] = [];
  const seenKeys = new Set<string>();
  let defaultOptionId = '';
  for (let i = 0; i < variants.length; i++) {
    const v = variants[i];
    const params = normalizeVariantParams(v.parameters);
    const vMax = variantMaxMode(v);
    const key = nonEmptyTrimmed(v.variantId)
      ?? nonEmptyTrimmed(v.id)
      ?? (vMax === true ? 'max' : vMax === false ? 'standard' : `v${i + 1}`);
    if (seenKeys.has(key))
      continue;
    seenKeys.add(key);

    const rawVariantLabel = nonEmptyTrimmed(v.displayName) ?? nonEmptyTrimmed(v.label);
    const thinking = rawVariantLabel
      ? stripDisplayNamePrefix(displayName, rawVariantLabel)
      : humanizeValue(key);
    const optionId = `${modelId}::variant=${encodeURIComponent(key)}`;
    const fullLabel = formatVariantFullLabel(displayName, thinking);
    const maxMode = vMax !== undefined ? vMax : baselineMaxMode;
    const option: ModelOption = {
      id: optionId,
      label: fullLabel,
      groupId: modelId,
      groupLabel: displayName,
      thinking,
      ...(modelDescription ? { description: modelDescription } : {}),
    };
    const isDefaultForModel = v === baseline;
    if (isDefaultForModel && defaultOptionId.length === 0)
      defaultOptionId = optionId;
    entries.push({
      id: optionId,
      label: fullLabel,
      modelId,
      displayName,
      option,
      ...(maxMode !== undefined ? { maxMode } : {}),
      parameters: params,
      isDefaultForModel,
    });
  }

  if (entries.length <= 1) {
    return buildSingleVariantEntries(
      modelId,
      displayName,
      modelDescription,
      entries[0]?.maxMode ?? baselineMaxMode,
      entries[0]?.parameters ?? baselineParams,
    );
  }

  if (defaultOptionId.length === 0) {
    defaultOptionId = entries[0].id;
    entries[0].isDefaultForModel = true;
  }

  return {
    group: { id: modelId, label: displayName, options: entries.map(e => e.option) },
    entries,
    defaultOptionId,
  };
}

function buildModelEntries(model: GrokBuildModel): {
  group: ModelGroup;
  entries: GrokBuildCatalogEntry[];
  defaultOptionId: string;
} | null {
  const modelId = nonEmptyTrimmed(model?.modelId);
  if (!modelId)
    return null;

  const displayName = nonEmptyTrimmed(model.displayName) ?? nonEmptyTrimmed(model.name) ?? modelId;
  const modelDescription = nonEmptyTrimmed(model.description);
  const params = normalizeParameters(model.parameters);
  const variants = Array.isArray(model.variants) ? model.variants.filter(v => typeof v === 'object' && v !== null) : [];
  const primaryParam = pickPrimaryParameter(params);

  if (!primaryParam) {
    if (variants.length > 0)
      return buildEntriesFromVariantsOnly(model, modelId, displayName, modelDescription, variants);

    // Single-variant model (possibly carrying single-value fixed parameters).
    const fixedParams: GrokBuildModelParameterValue[] = [];
    for (const p of params) {
      const value = p.defaultValue ?? p.choices[0]?.value;
      if (value)
        fixedParams.push({ id: p.id, value });
    }
    const maxMode = resolveBaseMaxMode(model, undefined);
    return buildSingleVariantEntries(modelId, displayName, modelDescription, maxMode, fixedParams);
  }

  // Multi-variant model driven by `parameters[]`: expand ONLY along `primaryParam`,
  // preserving default non-max `maxMode` and default values for all secondary parameters.
  const baseline = pickBaselineVariant(variants);
  const baseMaxMode = resolveBaseMaxMode(model, baseline);
  const explicitDefaultParams = baseline && isVariantDefaultAny(baseline)
    ? paramMapOf(normalizeVariantParams(baseline.parameters))
    : new Map<string, string>();
  const fallbackVariantParams = baseline ? paramMapOf(normalizeVariantParams(baseline.parameters)) : new Map<string, string>();

  const defaultParamsOrdered: GrokBuildModelParameterValue[] = [];
  const seenParamIds = new Set<string>();
  for (const p of params) {
    const val = explicitDefaultParams.get(p.id)
      ?? p.defaultValue
      ?? fallbackVariantParams.get(p.id)
      ?? p.choices[0]?.value;
    if (val) {
      defaultParamsOrdered.push({ id: p.id, value: val });
      seenParamIds.add(p.id);
    }
  }
  if (baseline) {
    for (const extra of normalizeVariantParams(baseline.parameters)) {
      if (!seenParamIds.has(extra.id)) {
        defaultParamsOrdered.push(extra);
        seenParamIds.add(extra.id);
      }
    }
  }

  const defaultPrimaryVal = defaultParamsOrdered.find(p => p.id === primaryParam.id)?.value
    ?? primaryParam.choices[0].value;

  const entries: GrokBuildCatalogEntry[] = [];
  let defaultOptionId = '';

  for (const choice of primaryParam.choices) {
    const optionId = buildOptionId(modelId, primaryParam.id, choice.value);
    const thinking = choice.label;
    const fullLabel = formatVariantFullLabel(displayName, thinking);
    const description = choice.description ?? modelDescription;

    const entryParams = defaultParamsOrdered.map(p =>
      p.id === primaryParam.id ? { id: p.id, value: choice.value } : { id: p.id, value: p.value },
    );
    if (!entryParams.some(p => p.id === primaryParam.id))
      entryParams.unshift({ id: primaryParam.id, value: choice.value });

    const option: ModelOption = {
      id: optionId,
      label: fullLabel,
      groupId: modelId,
      groupLabel: displayName,
      thinking,
      ...(description ? { description } : {}),
    };

    const isDefaultForModel = choice.value === defaultPrimaryVal;
    if (isDefaultForModel && defaultOptionId.length === 0)
      defaultOptionId = optionId;

    entries.push({
      id: optionId,
      label: fullLabel,
      modelId,
      displayName,
      option,
      ...(baseMaxMode !== undefined ? { maxMode: baseMaxMode } : {}),
      parameters: entryParams,
      isDefaultForModel,
      primaryParamId: primaryParam.id,
      primaryParamValue: choice.value,
    });
  }

  if (defaultOptionId.length === 0) {
    defaultOptionId = entries[0].id;
    entries[0].isDefaultForModel = true;
  }

  return {
    group: { id: modelId, label: displayName, options: entries.map(e => e.option) },
    entries,
    defaultOptionId,
  };
}

/**
 * Build a grouped two-level model catalog from `ListModels`.
 *
 * - Single-variant models map to a flat option (`id = modelId`, `label = displayName`)
 *   and a single-option `ModelGroup`.
 * - Multi-variant models expand along their primary tunable axis (preferring
 *   `reasoning_effort` / `effort`) while holding secondary parameters (`fast`,
 *   `context`, etc.) and `maxMode` at the default non-max baseline to prevent
 *   option explosion.
 * - Flat `opt.label` always includes the model name (for `CommandPalette`), and
 *   grouped options always set `opt.thinking` (for `ModeModelPicker` headers).
 */
export function buildGrokBuildModelCatalog(
  res: GrokBuildListModelsResponse,
  nowMs = 0,
): GrokBuildModelCatalog {
  const rawModels = Array.isArray(res?.models) ? res.models : [];
  if (rawModels.length === 0) {
    return {
      options: [],
      groups: [],
      byId: new Map(),
      defaultByModelId: new Map(),
      fetchedAt: nowMs,
    };
  }

  const groups: ModelGroup[] = [];
  const options: ModelOption[] = [];
  const byId = new Map<string, GrokBuildCatalogEntry>();
  const defaultByModelId = new Map<string, string>();
  const seenModelIds = new Set<string>();

  for (const model of rawModels) {
    const modelId = nonEmptyTrimmed(model?.modelId);
    if (!modelId || seenModelIds.has(modelId))
      continue;
    seenModelIds.add(modelId);

    const built = buildModelEntries(model);
    if (!built)
      continue;

    groups.push(built.group);
    defaultByModelId.set(modelId, built.defaultOptionId);
    for (const entry of built.entries) {
      if (byId.has(entry.id))
        continue;
      byId.set(entry.id, entry);
      options.push(entry.option);
    }
  }

  const rawDefault = nonEmptyTrimmed(res.defaultModelId);
  const defaultOptionId = (rawDefault
    ? (defaultByModelId.get(rawDefault) ?? (byId.has(rawDefault) ? rawDefault : undefined))
    : undefined) ?? options[0]?.id;

  return {
    options,
    groups,
    ...(defaultOptionId !== undefined ? { defaultOptionId } : {}),
    byId,
    defaultByModelId,
    fetchedAt: nowMs,
  };
}

/**
 * Reversibly convert a catalog entry back to `{ modelId, requestedModel }` for
 * `SendMessage` / `SendAction`. Returns a fresh parameter array copy.
 */
export function toRequestedModel(entry: GrokBuildCatalogEntry): {
  modelId: string;
  requestedModel: GrokBuildRequestedModel;
} {
  const parameters = entry.parameters.map(p => ({ id: p.id, value: p.value }));
  const requestedModel: GrokBuildRequestedModel = {
    modelId: entry.modelId,
    ...(entry.maxMode !== undefined ? { maxMode: entry.maxMode } : {}),
    ...(parameters.length > 0 ? { parameters } : {}),
  };
  return {
    modelId: entry.modelId,
    requestedModel,
  };
}

function pickCandidate(
  matches: readonly GrokBuildCatalogEntry[],
  requestedMaxMode: boolean | undefined,
): GrokBuildCatalogEntry {
  if (typeof requestedMaxMode === 'boolean') {
    const maxMatches = matches.filter(c => Boolean(c.maxMode) === requestedMaxMode);
    if (maxMatches.length > 0)
      return maxMatches.find(c => c.isDefaultForModel) ?? maxMatches[0];
  }
  return matches.find(c => c.isDefaultForModel) ?? matches[0];
}

function matchRequestedModelEntry(
  catalog: GrokBuildModelCatalog,
  requested: GrokBuildRequestedModel,
): GrokBuildCatalogEntry | undefined {
  const modelId = nonEmptyTrimmed(requested.modelId);
  if (!modelId)
    return undefined;

  const candidates: GrokBuildCatalogEntry[] = [];
  for (const entry of catalog.byId.values()) {
    if (entry.modelId === modelId)
      candidates.push(entry);
  }
  if (candidates.length === 0)
    return undefined;
  if (candidates.length === 1)
    return candidates[0];

  const reqParams = paramMapOf(normalizeVariantParams(requested.parameters));
  const primaryId = candidates.find(c => c.primaryParamId !== undefined)?.primaryParamId;
  const reqPrimaryVal = primaryId ? reqParams.get(primaryId) : undefined;

  if (primaryId && reqPrimaryVal !== undefined) {
    const primaryMatches = candidates.filter(
      c => c.primaryParamId === primaryId && c.primaryParamValue === reqPrimaryVal,
    );
    if (primaryMatches.length > 0)
      return pickCandidate(primaryMatches, requested.maxMode);
  }

  if (reqParams.size > 0) {
    const exactParams = candidates.filter((c) => {
      const entryMap = paramMapOf(c.parameters);
      for (const [k, v] of reqParams) {
        if (entryMap.get(k) !== v)
          return false;
      }
      return true;
    });
    if (exactParams.length > 0)
      return pickCandidate(exactParams, requested.maxMode);
  }

  if (typeof requested.maxMode === 'boolean') {
    const maxMatches = candidates.filter(c => Boolean(c.maxMode) === requested.maxMode);
    if (maxMatches.length > 0)
      return maxMatches.find(c => c.isDefaultForModel) ?? maxMatches[0];
  }

  const defaultId = catalog.defaultByModelId.get(modelId);
  return (defaultId ? catalog.byId.get(defaultId) : undefined)
    ?? candidates.find(c => c.isDefaultForModel)
    ?? candidates[0];
}

function matchByModelId(catalog: GrokBuildModelCatalog, rawModelId: string): GrokBuildCatalogEntry | undefined {
  const direct = catalog.byId.get(rawModelId);
  if (direct)
    return direct;
  const defaultId = catalog.defaultByModelId.get(rawModelId);
  return defaultId ? catalog.byId.get(defaultId) : undefined;
}

function matchByDisplayName(catalog: GrokBuildModelCatalog, rawName: string): GrokBuildCatalogEntry | undefined {
  const target = rawName.toLowerCase();
  for (const entry of catalog.byId.values()) {
    if (entry.label.toLowerCase() === target)
      return entry;
  }
  for (const entry of catalog.byId.values()) {
    if (entry.displayName.toLowerCase() === target || entry.modelId.toLowerCase() === target) {
      const defaultId = catalog.defaultByModelId.get(entry.modelId);
      return (defaultId ? catalog.byId.get(defaultId) : undefined) ?? entry;
    }
  }
  return undefined;
}

/**
 * Parse Grok Build Desktop's persisted composer default model from the
 * `applicationUser` JSON blob in `state.vscdb`. Reads ONLY
 * `aiSettings.modelConfig.composer` and ignores all credential/auth fields.
 */
export function parseDesktopComposerDefaultModel(rawJson: string): GrokBuildRequestedModel | null {
  if (!rawJson)
    return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  }
  catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object')
    return null;

  const aiSettings = (parsed as Record<string, unknown>).aiSettings;
  if (!aiSettings || typeof aiSettings !== 'object')
    return null;
  const modelConfig = (aiSettings as Record<string, unknown>).modelConfig;
  if (!modelConfig || typeof modelConfig !== 'object')
    return null;
  const composer = (modelConfig as Record<string, unknown>).composer;
  if (!composer || typeof composer !== 'object')
    return null;

  const composerRec = composer as Record<string, unknown>;
  const composerMaxMode = typeof composerRec.maxMode === 'boolean' ? composerRec.maxMode : undefined;

  const selectedModels = composerRec.selectedModels;
  if (Array.isArray(selectedModels) && selectedModels.length > 0) {
    const first = selectedModels[0];
    if (first && typeof first === 'object') {
      const firstRec = first as Record<string, unknown>;
      const modelId = nonEmptyTrimmed(firstRec.modelId);
      if (modelId) {
        const parameters = normalizeVariantParams(
          Array.isArray(firstRec.parameters) ? (firstRec.parameters as GrokBuildModelParameterValue[]) : undefined,
        );
        const maxMode = typeof firstRec.maxMode === 'boolean' ? firstRec.maxMode : composerMaxMode;
        return {
          modelId,
          ...(maxMode !== undefined ? { maxMode } : {}),
          ...(parameters.length > 0 ? { parameters } : {}),
        };
      }
    }
  }

  const modelName = nonEmptyTrimmed(composerRec.modelName);
  if (modelName && modelName.toLowerCase() !== 'default') {
    return {
      modelId: modelName,
      ...(composerMaxMode !== undefined ? { maxMode: composerMaxMode } : {}),
    };
  }
  return null;
}

export interface MoltenPrefsLocalModelResult {
  /** Whether Molten has an explicit local model entry configured in `prefs.json`. */
  configured: boolean;
  /** Resolved `RequestedModel`, or `null` when unconfigured or explicitly set to `'default'`. */
  model: GrokBuildRequestedModel | null;
}

function normalizeParamRecordOrArray(raw: unknown): GrokBuildModelParameterValue[] {
  if (Array.isArray(raw))
    return normalizeVariantParams(raw as GrokBuildModelParameterValue[]);
  if (!raw || typeof raw !== 'object')
    return [];
  const out: GrokBuildModelParameterValue[] = [];
  const seen = new Set<string>();
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const id = nonEmptyTrimmed(k);
    const value = nonEmptyTrimmed(v);
    if (!id || !value || seen.has(id))
      continue;
    seen.add(id);
    out.push({ id, value });
  }
  return out;
}

function asMoltenModelEntry(raw: unknown): {
  id: string;
  params: GrokBuildModelParameterValue[];
  maxMode?: boolean;
} | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    return null;
  const rec = raw as Record<string, unknown>;
  const id = nonEmptyTrimmed(rec.id) ?? nonEmptyTrimmed(rec.modelId);
  if (!id)
    return null;
  const params = normalizeParamRecordOrArray(rec.params ?? rec.parameters);
  const maxMode = typeof rec.maxMode === 'boolean' ? rec.maxMode : undefined;
  return {
    id,
    params,
    ...(maxMode !== undefined ? { maxMode } : {}),
  };
}

/**
 * Parse Grok Build Desktop's live Molten preferences (`molten/prefs.json`),
 * mirroring Molten's own `US('local', prefs)` + `KS()` local model resolution:
 * - Reads ONLY `defaultModel`, `lastUsedModels.local`, `newChatModels.local`,
 *   `modelParameterPreferences`, and `modelToggles` (ignoring all unrelated keys).
 * - Returns `{ configured: true, model: null }` when Molten explicitly selects
 *   `'default'` so callers do not fall back to stale legacy `state.vscdb`.
 */
export function parseMoltenPrefsLocalModel(rawJson: string): MoltenPrefsLocalModelResult {
  if (!rawJson)
    return { configured: false, model: null };
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  }
  catch {
    return { configured: false, model: null };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    return { configured: false, model: null };

  const root = parsed as Record<string, unknown>;
  const lastUsedObj = root.lastUsedModels && typeof root.lastUsedModels === 'object' && !Array.isArray(root.lastUsedModels)
    ? (root.lastUsedModels as Record<string, unknown>)
    : null;
  const newChatObj = root.newChatModels && typeof root.newChatModels === 'object' && !Array.isArray(root.newChatModels)
    ? (root.newChatModels as Record<string, unknown>)
    : null;
  const togglesObj = root.modelToggles && typeof root.modelToggles === 'object' && !Array.isArray(root.modelToggles)
    ? (root.modelToggles as Record<string, unknown>)
    : null;
  const paramPrefsObj = root.modelParameterPreferences
    && typeof root.modelParameterPreferences === 'object'
    && !Array.isArray(root.modelParameterPreferences)
    ? (root.modelParameterPreferences as Record<string, unknown>)
    : null;

  const lastLocal = asMoltenModelEntry(lastUsedObj?.local);
  const rawNewChat = asMoltenModelEntry(newChatObj?.local);
  const newChatDisabled = rawNewChat !== null && togglesObj !== null && togglesObj[rawNewChat.id] === false;
  const newChatLocal = newChatDisabled ? null : rawNewChat;

  const useLastUsed = root.defaultModel !== 'cursor-default';
  const chosen = useLastUsed
    ? (lastLocal ?? newChatLocal)
    : (newChatLocal ?? lastLocal);

  if (chosen === null)
    return { configured: false, model: null };

  if (chosen.id.toLowerCase() === 'default')
    return { configured: true, model: null };

  let parameters = chosen.params;
  if (parameters.length === 0 && paramPrefsObj && Object.hasOwn(paramPrefsObj, chosen.id))
    parameters = normalizeParamRecordOrArray(paramPrefsObj[chosen.id]);

  return {
    configured: true,
    model: {
      modelId: chosen.id,
      ...(chosen.maxMode !== undefined ? { maxMode: chosen.maxMode } : {}),
      ...(parameters.length > 0 ? { parameters } : {}),
    },
  };
}

/** Convenience wrapper returning only the parsed `GrokBuildRequestedModel` from `molten/prefs.json`. */
export function parseMoltenPrefsDefaultModel(rawJson: string): GrokBuildRequestedModel | null {
  return parseMoltenPrefsLocalModel(rawJson).model;
}

/**
 * Order-insensitive, proto3-normalized identity key for a session summary's
 * persisted model (`requestedModel` or bare `modelId`). Returns `undefined` when
 * the session carries no persisted model yet.
 */
export function canonicalSessionModelKey(
  session: Pick<GrokBuildSessionSummary, 'modelId' | 'requestedModel'> | null | undefined,
): string | undefined {
  const req = session?.requestedModel;
  const reqModelId = nonEmptyTrimmed(req?.modelId);
  if (req && reqModelId) {
    const params = normalizeVariantParams(req.parameters)
      .sort((a, b) => a.id.localeCompare(b.id))
      .map(p => `${encodeURIComponent(p.id)}=${encodeURIComponent(p.value)}`)
      .join('&');
    const maxBit = req.maxMode === true ? '1' : '0';
    return `req:${reqModelId}|max:${maxBit}|${params}`;
  }
  const bareId = nonEmptyTrimmed(session?.modelId);
  return bareId ? `id:${bareId}` : undefined;
}

/**
 * Whether a daemon session summary's persisted model matches a Lifeline-local
 * sticky `ModelSelection`. Used to clear pending overrides once our send lands
 * in `grok-agents`.
 */
export function doesSessionModelMatchSelection(
  session: Pick<GrokBuildSessionSummary, 'modelId' | 'requestedModel'> | null | undefined,
  selection: ModelSelection | null | undefined,
  catalog: GrokBuildModelCatalog | null | undefined,
): boolean {
  const selId = nonEmptyTrimmed(selection?.id);
  if (!selId)
    return false;

  const req = session?.requestedModel;
  const reqModelId = nonEmptyTrimmed(req?.modelId);
  const bareModelId = nonEmptyTrimmed(session?.modelId);
  if (!reqModelId && !bareModelId)
    return false;

  if (catalog && catalog.byId.size > 0) {
    if (req && reqModelId) {
      const matched = matchRequestedModelEntry(catalog, req);
      if (matched) {
        if (matched.id === selId)
          return true;
        if (!selId.includes('::') && matched.modelId === selId) {
          const defaultForModel = catalog.defaultByModelId.get(selId);
          return defaultForModel === undefined || defaultForModel === matched.id;
        }
        return false;
      }
    }
    else if (bareModelId) {
      const matched = matchByModelId(catalog, bareModelId);
      if (matched)
        return matched.id === selId || (!selId.includes('::') && matched.modelId === selId);
    }
  }

  // Fallback when catalog is unloaded or model is outside the current catalog.
  const sep = selId.indexOf('::');
  if (sep > 0) {
    const selModelId = selId.slice(0, sep);
    const rest = selId.slice(sep + 2);
    const eq = rest.indexOf('=');
    if (!req || reqModelId !== selModelId || eq <= 0)
      return false;
    const paramId = rest.slice(0, eq);
    const rawVal = rest.slice(eq + 1);
    let paramVal = rawVal;
    try {
      paramVal = decodeURIComponent(rawVal);
    }
    catch {
      /* keep raw value */
    }
    if (paramId === 'variant') {
      if (paramVal === 'max')
        return req.maxMode === true;
      if (paramVal === 'standard')
        return req.maxMode !== true;
      return false;
    }
    const reqParams = paramMapOf(normalizeVariantParams(req.parameters));
    return reqParams.get(paramId) === paramVal;
  }

  return (reqModelId ?? bareModelId) === selId;
}

/**
 * Resolve the current `{ current, currentId }` model pill display for a session.
 *
 * Priority:
 * 1. Sticky user override (`override`)
 * 2. `session.requestedModel`
 * 3. `session.modelId`
 * 4. `routedDisplayName` (from most recent decoded turn)
 * 5. `defaultModel` (Desktop composer default or most recent session's model)
 * 6. `catalog.defaultOptionId`
 * 7. Fallback `{ current: 'Auto', currentId: '' }`
 */
export function resolveSessionModelDisplay(
  session: Pick<GrokBuildSessionSummary, 'modelId' | 'requestedModel'> | null | undefined,
  catalog: GrokBuildModelCatalog | null | undefined,
  override?: ModelSelection | null,
  routedDisplayName?: string,
  defaultModel?: GrokBuildRequestedModel | null,
): ModelInfo {
  // 1. Sticky override
  const overrideId = nonEmptyTrimmed(override?.id);
  if (overrideId) {
    const entry = catalog ? matchByModelId(catalog, overrideId) : undefined;
    const label = nonEmptyTrimmed(override?.label) ?? entry?.label ?? overrideId;
    return { current: label, currentId: entry?.id ?? overrideId };
  }

  // 2. session.requestedModel
  const reqModel = session?.requestedModel;
  const reqModelId = nonEmptyTrimmed(reqModel?.modelId);
  if (reqModel && reqModelId) {
    const matched = catalog ? matchRequestedModelEntry(catalog, reqModel) : undefined;
    if (matched)
      return { current: matched.label, currentId: matched.id };
    return { current: reqModelId, currentId: reqModelId };
  }

  // 3. session.modelId
  const sessionModelId = nonEmptyTrimmed(session?.modelId);
  if (sessionModelId) {
    const matched = catalog ? matchByModelId(catalog, sessionModelId) : undefined;
    if (matched)
      return { current: matched.label, currentId: matched.id };
    return { current: sessionModelId, currentId: sessionModelId };
  }

  // 4. routedDisplayName
  const routed = nonEmptyTrimmed(routedDisplayName);
  if (routed) {
    const matched = catalog ? matchByDisplayName(catalog, routed) : undefined;
    if (matched)
      return { current: matched.label, currentId: matched.id };
    return { current: routed, currentId: routed };
  }

  // 5. defaultModel (Desktop composer default / most recent session's requestedModel)
  const defModelId = nonEmptyTrimmed(defaultModel?.modelId);
  if (defaultModel && defModelId) {
    const matched = catalog ? matchRequestedModelEntry(catalog, defaultModel) : undefined;
    if (matched)
      return { current: matched.label, currentId: matched.id };
    return { current: defModelId, currentId: defModelId };
  }

  // 6. catalog.defaultOptionId
  if (catalog?.defaultOptionId) {
    const def = catalog.byId.get(catalog.defaultOptionId);
    if (def)
      return { current: def.label, currentId: def.id };
  }
  if (catalog && catalog.options.length > 0) {
    const first = catalog.options[0];
    return { current: first.label, currentId: first.id };
  }

  // 7. Fallback
  return { current: 'Auto', currentId: '' };
}
