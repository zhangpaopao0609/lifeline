export type LiveBodyAction = 'none' | 'fetch' | 'verify';

export interface LiveBodySync {
  /** Machine selection changed: suppress stale-machine IDE-change fetches until `state:full` arrives, and reset the last seen key. */
  onMachineChange: (nextAgentId: string) => void;
  /** `state:full` arrived: lift suppression before `applyStateFull` runs. */
  onStateFullStart: () => void;
  /**
   * Called from `useIdesStore.subscribe` whenever `ides` or `selectedIde` changes.
   * Returns `'fetch'` for an uncached key, `'verify'` for a cached key, or `'none'` when
   * suppressed (`awaitingStateFull`), empty, unchanged, or known unavailable.
   */
  onLiveKeyChange: (key: string, hasBody: boolean, unavailable: boolean) => LiveBodyAction;
  /**
   * Called after `applyStateFull` in `state:full`: sync `lastVerifiedKey` to the settled key
   * and return `'fetch'` only if `onLiveKeyChange` did not already handle it (e.g. same-key
   * reconnect / `agent:sync` while the body is still missing).
   */
  onStateFullSettled: (key: string, hasBody: boolean, unavailable: boolean) => LiveBodyAction;
  /** Whether a machine switch is waiting on the new machine's `state:full`. */
  isAwaitingStateFull: () => boolean;
}

/**
 * Pure state machine coordinating live-session body fetches across same-machine IDE switches
 * (live <-> read-only slots where no `machine:select` / `state:full` fires) and cross-machine
 * switches (suppressing stale-machine `session:get` until the new machine's `state:full` lands).
 */
export function createLiveBodySync(): LiveBodySync {
  let awaitingStateFull = false;
  let inStateFull = false;
  let handledInStateFull = false;
  let lastVerifiedKey = '';

  return {
    onMachineChange(nextAgentId) {
      awaitingStateFull = Boolean(nextAgentId);
      inStateFull = false;
      handledInStateFull = false;
      lastVerifiedKey = '';
    },
    onStateFullStart() {
      awaitingStateFull = false;
      inStateFull = true;
      handledInStateFull = false;
    },
    onLiveKeyChange(key, hasBody, unavailable) {
      if (awaitingStateFull || !key || key === lastVerifiedKey)
        return 'none';
      lastVerifiedKey = key;
      if (unavailable)
        return 'none';
      if (inStateFull)
        handledInStateFull = true;
      return hasBody ? 'verify' : 'fetch';
    },
    onStateFullSettled(key, hasBody, unavailable) {
      const alreadyHandled = handledInStateFull;
      inStateFull = false;
      handledInStateFull = false;
      lastVerifiedKey = key;
      if (!key || alreadyHandled || hasBody || unavailable)
        return 'none';
      return 'fetch';
    },
    isAwaitingStateFull() {
      return awaitingStateFull;
    },
  };
}
