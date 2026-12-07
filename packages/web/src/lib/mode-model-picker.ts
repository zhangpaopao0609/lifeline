import type { CursorState, IdeKind } from '../net/protocol';

export interface PickerVisibility {
  showMode: boolean;
  showPermission: boolean;
  showModel: boolean;
}

/**
 * Antigravity Hub does not expose Cursor-style Mode or (yet) model/permission controls;
 * `emptyCursorState()` seeds `mode.current = 'agent'` and `model.current = 'Auto'` with
 * empty `mode.available` and `model.currentId`, so gate each pill on real capability data.
 */
export function pickerVisibility(
  selectedIde: IdeKind,
  state: Pick<CursorState, 'mode' | 'permission' | 'model'>,
): PickerVisibility {
  const showPermission = Boolean(state.permission);
  if (selectedIde !== 'antigravity') {
    return { showMode: true, showPermission, showModel: true };
  }
  return {
    showMode: (state.mode?.available?.length ?? 0) > 0,
    showPermission,
    showModel: Boolean(state.model?.currentId),
  };
}
