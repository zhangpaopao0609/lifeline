import type { CursorState, HubInteraction } from '@lifeline/protocol';

export type HubAction = 'allow' | 'deny' | 'skip' | 'submit';

export function hubActionOf(selectorPath: string): HubAction | null {
  switch (selectorPath) {
    case 'hub:allow':
      return 'allow';
    case 'hub:deny':
      return 'deny';
    case 'hub:skip':
      return 'skip';
    case 'hub:submit':
      return 'submit';
    default:
      return null;
  }
}

/**
 * The interaction a command names: a pending approval by its exact id. Action
 * tokens (`hub:allow` / `hub:deny` / `hub:skip` / `hub:submit`) are shared by
 * every approval and are not ids, so matching them here would answer whichever
 * approval happens to be first.
 */
export function resolveHubInteraction(state: CursorState, id: string): HubInteraction | undefined {
  if (id.length === 0 || hubActionOf(id) !== null)
    return undefined;
  return state.pendingApprovals.find(entry => entry.id === id)?.interaction;
}
