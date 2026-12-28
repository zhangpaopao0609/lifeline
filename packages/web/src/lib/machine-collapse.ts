import type { CursorState, IdeKind, MachineInfo } from '../net/protocol';
import { visibleSlots } from './visible-slots';

/**
 * Optimistically toggle `collapsed` on one machine in the rail list.
 * Returns the original array reference when the id is missing or already in the target state.
 */
export function applyMachineCollapsed(
  machines: readonly MachineInfo[],
  agentId: string,
  collapsed: boolean,
): MachineInfo[] {
  const index = machines.findIndex(m => m.agentId === agentId);
  if (index === -1)
    return machines as MachineInfo[];
  const current = machines[index];
  if (Boolean(current.collapsed) === collapsed)
    return machines as MachineInfo[];
  const next = machines.slice();
  if (collapsed) {
    next[index] = { ...current, collapsed: true };
  }
  else {
    const { collapsed: _dropped, ...rest } = current;
    next[index] = rest;
  }
  return next;
}

interface CollapseEntry {
  token: number;
  baseline?: boolean;
  lastConfirmedToken: number;
}

export interface CollapseTracker {
  begin: (agentId: string, currentCollapsed: boolean) => number;
  confirm: (agentId: string, token: number, confirmedCollapsed: boolean) => void;
  reject: (agentId: string, token: number) => { revertTo: boolean } | null;
  invalidateAll: (agentIds: Iterable<string>) => void;
}

/**
 * Per-machine optimistic fold tracker. Records the pre-burst confirmed `baseline` so a rapid
 * double-refusal rolls back to the server's last confirmed state (instead of inverting `!collapsed`),
 * and ignores stale refusals superseded by a newer toggle or a fresh `machines:list` broadcast.
 */
export function createCollapseTracker(): CollapseTracker {
  const entries = new Map<string, CollapseEntry>();
  return {
    begin: (agentId, currentCollapsed) => {
      const prev = entries.get(agentId);
      const token = (prev?.token ?? 0) + 1;
      entries.set(agentId, {
        token,
        baseline: prev?.baseline !== undefined ? prev.baseline : currentCollapsed,
        lastConfirmedToken: prev?.lastConfirmedToken ?? 0,
      });
      return token;
    },
    confirm: (agentId, token, confirmedCollapsed) => {
      const entry = entries.get(agentId);
      if (!entry)
        return;
      if (entry.token === token) {
        entry.baseline = undefined;
        entry.lastConfirmedToken = token;
      }
      else if (token > entry.lastConfirmedToken) {
        // An earlier toggle in an active burst succeeded: move the rollback target forward.
        entry.baseline = confirmedCollapsed;
        entry.lastConfirmedToken = token;
      }
    },
    reject: (agentId, token) => {
      const entry = entries.get(agentId);
      if (!entry || entry.token !== token || entry.baseline === undefined)
        return null;
      const revertTo = entry.baseline;
      entry.baseline = undefined;
      return { revertTo };
    },
    invalidateAll: (agentIds) => {
      for (const agentId of agentIds) {
        const entry = entries.get(agentId);
        if (!entry)
          continue;
        entry.token += 1;
        entry.baseline = undefined;
        entry.lastConfirmedToken = entry.token;
      }
    },
  };
}

export interface CollapseControllerDeps {
  getMachines: () => MachineInfo[];
  setMachines: (updater: (machines: MachineInfo[]) => MachineInfo[]) => void;
  emitCollapse: (payload: { agentId: string; collapsed: boolean }, ack: (r?: { ok?: boolean }) => void) => void;
}

export interface CollapseController {
  setMachineCollapsed: (agentId: string, collapsed: boolean) => void;
  onMachinesList: (list: readonly MachineInfo[]) => void;
}

/** Store-agnostic optimistic collapse controller (shared by `useMachinesStore` and unit tests). */
export function createCollapseController(deps: CollapseControllerDeps): CollapseController {
  const tracker = createCollapseTracker();
  return {
    onMachinesList: (list) => {
      tracker.invalidateAll(list.map(m => m.agentId));
    },
    setMachineCollapsed: (agentId, collapsed) => {
      const prev = deps.getMachines();
      const target = prev.find(m => m.agentId === agentId);
      if (!target || Boolean(target.collapsed) === collapsed)
        return;
      const token = tracker.begin(agentId, Boolean(target.collapsed));
      deps.setMachines(machines => applyMachineCollapsed(machines, agentId, collapsed));
      deps.emitCollapse({ agentId, collapsed }, (r?: { ok?: boolean }) => {
        if (r?.ok) {
          tracker.confirm(agentId, token, collapsed);
          return;
        }
        const rollback = tracker.reject(agentId, token);
        if (!rollback)
          return;
        deps.setMachines(machines => applyMachineCollapsed(machines, agentId, rollback.revertTo));
      });
    },
  };
}

/**
 * Aggregate pending approvals across the machine's visible IDE slots while the machine row is collapsed.
 * Offline and read-only content-source machines always return 0 (no actionable approvals).
 */
export function collapsedPendingApprovals(
  machine: MachineInfo,
  selected: boolean,
  liveIdes: Partial<Record<IdeKind, CursorState>>,
): number {
  if (!machine.connected || machine.contentOnly)
    return 0;
  const useLive = selected && Object.keys(liveIdes).length > 0;
  const slots = visibleSlots(Object.keys(useLive ? liveIdes : (machine.ides ?? {})));
  let total = 0;
  for (const ide of slots) {
    total += useLive
      ? (liveIdes[ide]?.pendingApprovals?.length ?? 0)
      : (machine.ides?.[ide]?.pendingApprovals ?? 0);
  }
  return total;
}
