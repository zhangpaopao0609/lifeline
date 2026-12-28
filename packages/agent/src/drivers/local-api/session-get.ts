import type { IdeKind } from '@lifeline/protocol';
import { IDE_LABELS } from '@lifeline/protocol';

export type HubStepLoadStatus = 'ok' | 'not-found' | 'too-large' | 'transient';

export interface HubSessionGetDeps {
  ide: IdeKind;
  sessionId: string;
  sinceSeq?: number;
  before?: number;
  ensureSessionSteps?: (sessionId: string, opts?: { full?: boolean }) => Promise<HubStepLoadStatus>;
  hasCachedTail: () => boolean;
  requestSession: (sessionId: string, sinceSeq?: number) => boolean;
  send: (event: string, payload: unknown) => void;
  warn?: (message: string) => void;
}

/**
 * Handle `session:get` for a local-API / Hub slot (initial open or on-demand `before` backfill).
 *
 * For backfills (`before !== undefined`), never emit `session:missing` on transient or `too-large`
 * failures even when the conversation was evicted from the agent's in-memory LRU: the server SQLite
 * mirror already holds a readable tail, so poisoning `missingSessionsAt` or hiding the timeline
 * would destroy a working session. Instead, recover the readable tail to emit `earlierUnavailable`
 * on `too-large`, or release the server's `pendingEarlier` lock via `session:earlier-failed`.
 */
export async function handleLocalApiSessionGet(deps: HubSessionGetDeps): Promise<void> {
  const { ide, sessionId, sinceSeq, before, ensureSessionSteps, hasCachedTail, requestSession, send } = deps;
  const label = IDE_LABELS[ide];
  const isBackfill = typeof before === 'number' && Number.isFinite(before);
  const stepStatus: HubStepLoadStatus = ensureSessionSteps
    ? await ensureSessionSteps(sessionId, isBackfill ? { full: true } : undefined)
    : 'ok';

  if (isBackfill) {
    if (stepStatus === 'too-large') {
      if (!hasCachedTail() && ensureSessionSteps)
        await ensureSessionSteps(sessionId);
      if (hasCachedTail()) {
        // Keep/restore the readable tail and inform server/web that earlier history hit the 64 MiB cap.
        requestSession(sessionId);
        return;
      }
      send('session:earlier-failed', {
        sessionId,
        ide,
        before,
        reason: 'transient',
      });
      return;
    }
    if (stepStatus === 'transient') {
      // Release server's pendingEarlier lock immediately without hiding the loaded SQLite tail.
      send('session:earlier-failed', {
        sessionId,
        ide,
        before,
        reason: 'transient',
      });
      return;
    }
  }

  if (stepStatus === 'too-large') {
    send('session:missing', {
      sessionId,
      ide,
      reason: 'too_large',
      message: `该 ${label} 会话体积超过 64 MiB 上限，暂时无法加载完整历史。`,
    });
    return;
  }
  if (stepStatus === 'transient') {
    send('session:missing', {
      sessionId,
      ide,
      reason: 'unavailable',
      message: `${label} 暂时无法读取该会话，请稍后重试。`,
    });
    return;
  }
  if (stepStatus === 'not-found') {
    send('session:missing', { sessionId, ide, reason: 'missing' });
    return;
  }

  try {
    if (requestSession(sessionId, isBackfill ? undefined : sinceSeq) === false)
      send('session:missing', { sessionId, ide, reason: 'missing' });
  }
  catch (err) {
    deps.warn?.(
      `[agent] session:get failed for ${ide}/${sessionId}: ${err instanceof Error ? err.message : String(err)}`,
    );
    if (isBackfill) {
      send('session:earlier-failed', {
        sessionId,
        ide,
        before,
        reason: 'transient',
      });
    }
    else {
      send('session:missing', {
        sessionId,
        ide,
        reason: 'unavailable',
        message: `${label} 会话快照暂未就绪，请稍后重试。`,
      });
    }
  }
}
