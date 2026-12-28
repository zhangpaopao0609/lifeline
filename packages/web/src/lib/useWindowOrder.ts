import type { IdeKind } from '../net/protocol';
import type { TabGroup } from './window-order';
import { useEffect, useMemo, useState } from 'react';
import { isLocalApiIde } from '../net/protocol';
import {
  loadSavedOrder,
  mergeIncoming,
  orderGroups,
  reorderIds,
  saveOrder,
  storageKey,

} from './window-order';

const HUB_AUTO_ORDER_OPTS = { trailingIds: ['hub'] as const };

/**
 * Never dragged: the first incoming order is pinned in memory.
 * After a drag: localStorage wins, and it survives refresh.
 * Incoming reshuffles caused by clicks do not change the UI order.
 */
export function useWindowOrder(agentId: string | undefined, ide: IdeKind, groups: TabGroup[]): {
  groups: TabGroup[];
  reorder: (fromId: string, toId: string) => void;
} {
  const key = storageKey(agentId ?? '', ide);
  const incomingIds = useMemo(() => groups.map(g => g.windowId), [groups]);
  const incomingSig = incomingIds.join('\0');

  const [epoch, setEpoch] = useState(key);
  const [dragged, setDragged] = useState<string[] | null>(null);
  const [sessionPin, setSessionPin] = useState<string[]>([]);

  if (epoch !== key) {
    setEpoch(key);
    setDragged(null);
    setSessionPin([]);
  }

  let stored: string[] | null = dragged;
  if (stored === null) {
    try {
      stored = loadSavedOrder(window.localStorage, key);
    }
    catch {
      stored = null;
    }
  }

  // Unless the user manually dragged, keep local-API IDEs' ungrouped bucket (`hub`) after
  // all project windows so the cold-start placeholder or early poll never pins
  // `未归属项目` above arriving project groups.
  const isLocalApi = isLocalApiIde(ide);
  const autoOpts = stored === null && isLocalApi ? HUB_AUTO_ORDER_OPTS : undefined;

  useEffect(() => {
    if (stored)
      return;
    const incoming = incomingSig ? incomingSig.split('\0').filter(Boolean) : [];
    const mergeOpts = isLocalApi ? HUB_AUTO_ORDER_OPTS : undefined;
    setSessionPin(prev => (prev.length === 0 ? mergeIncoming([], incoming, mergeOpts) : mergeIncoming(prev, incoming, mergeOpts)));
  }, [incomingSig, stored, key, isLocalApi]);

  const order = stored ?? sessionPin;
  const orderedGroups = useMemo(() => orderGroups(groups, order, autoOpts), [groups, order, autoOpts]);

  const reorder = (fromId: string, toId: string) => {
    const ids = orderedGroups.map(g => g.windowId);
    const next = reorderIds(ids, fromId, toId);
    setDragged(next);
    try {
      saveOrder(window.localStorage, key, next);
    }
    catch {
      /* Private mode: the in-memory order is still there. */
    }
  };

  return { groups: orderedGroups, reorder };
}
