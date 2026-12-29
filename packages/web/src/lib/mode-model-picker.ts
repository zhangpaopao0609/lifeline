import type {
  CursorState,
  IdeKind,
  ModeInfo,
  ModelGroup,
  ModelOption,
  ModelOptionsData,
  ModeOption,
  PermissionCommandId,
} from '../net/protocol';
import { isLocalApiIde, isPermissionCommandId, PERMISSION_INHERIT } from '../net/protocol';

export interface PickerVisibility {
  showMode: boolean;
  showPermission: boolean;
  showModel: boolean;
}

/** Per-target client cache TTL for `command:get_model_options` (matches HubControls 60s TTL). */
export const MODEL_OPTIONS_CACHE_TTL_MS = 60_000;

/**
 * Local-API IDEs (Antigravity Hub, Grok Build) vary in which controls they expose;
 * `emptyCursorState()` seeds `mode.current = 'agent'` and `model.current = 'Auto'` with
 * empty `mode.available` and `model.currentId`, so gate each pill on real capability data.
 */
export function pickerVisibility(
  selectedIde: IdeKind,
  state: Pick<CursorState, 'mode' | 'permission' | 'model'>,
  readOnlySlot = false,
): PickerVisibility {
  if (readOnlySlot)
    return { showMode: false, showPermission: false, showModel: false };
  const showPermission = Boolean(state.permission);
  if (!isLocalApiIde(selectedIde)) {
    return { showMode: true, showPermission, showModel: true };
  }
  return {
    showMode: (state.mode?.available?.length ?? 0) > 0,
    showPermission,
    showModel: Boolean(state.model?.currentId),
  };
}

/** Validate and normalize `command:get_model_options` response data; returns null when empty. */
export function normalizeModelOptionsData(raw: unknown): ModelOptionsData | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
    return null;
  const record = raw as { options?: unknown; groups?: unknown };
  if (!Array.isArray(record.options) || record.options.length === 0)
    return null;

  const options = record.options.filter(isModelOptionLike);
  if (options.length === 0)
    return null;

  const groups = Array.isArray(record.groups)
    ? record.groups
        .map(normalizeModelGroup)
        .filter((group): group is ModelGroup => group !== null)
    : undefined;

  return {
    options,
    ...(groups && groups.length > 0 ? { groups } : {}),
  };
}

function isModelOptionLike(raw: unknown): raw is ModelOption {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
    return false;
  const record = raw as { id?: unknown; label?: unknown };
  return typeof record.id === 'string' && record.id.length > 0 && typeof record.label === 'string';
}

function normalizeModelGroup(raw: unknown): ModelGroup | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
    return null;
  const record = raw as { id?: unknown; label?: unknown; options?: unknown };
  if (typeof record.id !== 'string' || typeof record.label !== 'string' || !Array.isArray(record.options))
    return null;
  const options = record.options.filter(isModelOptionLike);
  if (options.length === 0)
    return null;
  return { id: record.id, label: record.label, options };
}

/** Render two-level inline groups only when multiple groups exist; otherwise fall back to flat options. */
export function shouldUseGroupedModelMenu(data: ModelOptionsData | null): boolean {
  return Boolean(data?.groups && data.groups.length > 1);
}

/** Find the currently active option inside a model group by `currentId`. */
export function activeModelOptionInGroup(group: ModelGroup, currentId: string): ModelOption | undefined {
  if (currentId.length === 0)
    return undefined;
  return group.options.find(opt => opt.id === currentId);
}

/** Check whether a flat or grouped model option is the active selection. */
export function isModelOptionSelected(opt: ModelOption, currentId: string): boolean {
  if (currentId.length > 0)
    return opt.id === currentId;
  return Boolean(opt.selected);
}

/** Resolve the currently active permission option by canonical `currentId` first, then legacy label lookup. */
export function currentPermissionOption(permission: ModeInfo): ModeOption | undefined {
  if (permission.currentId) {
    const byId = permission.available.find(item => item.id === permission.currentId);
    if (byId)
      return byId;
  }
  return permission.available.find(item => item.label === permission.current);
}

/** High-risk permission choice: explicit `danger: true` or legacy CodeBuddy `full-access`. */
export function isDangerPermissionOption(option: Pick<ModeOption, 'id' | 'danger'> | undefined): boolean {
  return Boolean(option && (option.danger === true || option.id === 'full-access'));
}

/** Whether the trigger pill should be highlighted with danger styling. */
export function isCurrentPermissionDanger(permission: ModeInfo): boolean {
  return isDangerPermissionOption(currentPermissionOption(permission)) || permission.current === 'Full Access';
}

/** Badge "From settings" on the global preset row when the conversation inherits global settings. */
export function isFromSettingsOption(permission: ModeInfo, optionId: string): boolean {
  return permission.inherited === true && Boolean(permission.globalId) && optionId === permission.globalId;
}

/** Show the bottom "Use Global Settings" action whenever an explicit override differs from the global tier (or global is unknown). */
export function shouldShowUseGlobalSettings(permission: ModeInfo): boolean {
  if (permission.inherited !== false)
    return false;
  if (permission.globalId && permission.currentId === permission.globalId)
    return false;
  return true;
}

/** Copy shown in the danger confirmation popover before enabling Full Access / Turbo. */
export function dangerPermissionWarning(option: ModeOption): string {
  if (option.id === 'full-access')
    return 'Full Access 将跳过工具执行审批，允许 CodeBuddy 自动运行命令和修改文件。';
  return `${option.description ? `${option.description} ` : ''}开启后将跳过命令与敏感操作审批，请确认信任当前会话。`;
}

export type PermissionClickResolution
  = | { kind: 'noop' }
    | { kind: 'confirm'; option: ModeOption }
    | { kind: 'submit'; id: PermissionCommandId; label: string };

/** Pure click handler for `PermissionPicker`: guards active/unknown items and gates danger choices. */
export function resolvePermissionClick(permission: ModeInfo, id: string): PermissionClickResolution {
  if (id === PERMISSION_INHERIT) {
    if (!shouldShowUseGlobalSettings(permission))
      return { kind: 'noop' };
    return { kind: 'submit', id: PERMISSION_INHERIT, label: 'From settings' };
  }

  const option = permission.available.find(item => item.id === id);
  if (!option || !isPermissionCommandId(option.id))
    return { kind: 'noop' };

  const currentOpt = currentPermissionOption(permission);
  if (currentOpt?.id === option.id)
    return { kind: 'noop' };

  if (isDangerPermissionOption(option))
    return { kind: 'confirm', option };

  return { kind: 'submit', id: option.id, label: option.label };
}
