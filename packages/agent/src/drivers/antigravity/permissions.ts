import type { HubPermissionModeId, ModeInfo, ModeOption } from '@lifeline/protocol';

export const HUB_PERMISSION_PRESET_UNSPECIFIED = 'AGENT_PERMISSION_PRESET_UNSPECIFIED';
const HUB_PERMISSION_PRESET_VETTED = 'AGENT_PERMISSION_PRESET_VETTED';

const PRESET_BY_ID: Record<HubPermissionModeId, string> = {
  'request-review': 'AGENT_PERMISSION_PRESET_REQUEST_REVIEW',
  'default': 'AGENT_PERMISSION_PRESET_DEFAULT',
  'auto': 'AGENT_PERMISSION_PRESET_AUTO',
  'turbo': 'AGENT_PERMISSION_PRESET_TURBO',
};

const ID_BY_PRESET: Record<string, HubPermissionModeId> = {
  AGENT_PERMISSION_PRESET_REQUEST_REVIEW: 'request-review',
  AGENT_PERMISSION_PRESET_DEFAULT: 'default',
  AGENT_PERMISSION_PRESET_AUTO: 'auto',
  AGENT_PERMISSION_PRESET_TURBO: 'turbo',
  [HUB_PERMISSION_PRESET_VETTED]: 'auto',
};

export const HUB_PERMISSION_OPTIONS: readonly ModeOption[] = [
  {
    id: 'request-review',
    label: 'Request Review',
    icon: 'eye',
    description: 'Every command requires approval.',
  },
  {
    id: 'default',
    label: 'Default',
    icon: 'lock',
    description: 'Ask before sensitive operations.',
  },
  {
    id: 'auto',
    label: 'Auto',
    icon: 'shield',
    description: 'Automatically decide if commands run.',
  },
  {
    id: 'turbo',
    label: 'Turbo',
    icon: 'shield-warning',
    description: 'Run all commands without restrictions.',
    danger: true,
  },
] as const;

const OPTION_BY_ID: Record<HubPermissionModeId, ModeOption> = {
  'request-review': HUB_PERMISSION_OPTIONS[0],
  'default': HUB_PERMISSION_OPTIONS[1],
  'auto': HUB_PERMISSION_OPTIONS[2],
  'turbo': HUB_PERMISSION_OPTIONS[3],
};

/** Map a canonical Hub permission id to its Hub `AGENT_PERMISSION_PRESET_*` enum. */
export function presetOfPermissionId(id: HubPermissionModeId): string {
  return PRESET_BY_ID[id];
}

/** Normalize raw Hub permission preset strings: empty or `UNSPECIFIED` means "no override". */
export function normalizePreset(raw: unknown): string | undefined {
  if (typeof raw !== 'string')
    return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed === HUB_PERMISSION_PRESET_UNSPECIFIED)
    return undefined;
  return trimmed;
}

/** Map a Hub preset enum to its canonical UI id; `VETTED` displays as `auto`, unknown returns `undefined`. */
export function permissionIdOfPreset(preset: string | undefined): HubPermissionModeId | undefined {
  const normalized = normalizePreset(preset);
  if (normalized === undefined)
    return undefined;
  return ID_BY_PRESET[normalized];
}

/**
 * Build `CursorState.permission` from a conversation's annotation override and the global preset.
 * Returns `null` when neither resolves to a recognized preset (keeps the picker hidden instead of guessing).
 */
export function buildPermissionInfo(
  overridePreset: string | undefined,
  globalPreset: string | undefined,
): ModeInfo | null {
  const normOverride = normalizePreset(overridePreset);
  const normGlobal = normalizePreset(globalPreset);
  const effectivePreset = normOverride ?? normGlobal;
  const effectiveId = permissionIdOfPreset(effectivePreset);
  if (effectiveId === undefined)
    return null;

  const globalId = permissionIdOfPreset(normGlobal);
  const inherited = normOverride === undefined && normGlobal !== undefined;
  return {
    current: OPTION_BY_ID[effectiveId].label,
    currentId: effectiveId,
    available: HUB_PERMISSION_OPTIONS.map(opt => ({ ...opt })),
    inherited,
    ...(globalId !== undefined ? { globalId } : {}),
  };
}
