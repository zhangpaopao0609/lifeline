import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { handleHubSessionGet } from '../packages/agent/src/drivers/antigravity/session-get.js';

describe('handleHubSessionGet backfill resilience', () => {
  it('emits session:earlier-failed (never session:missing) on transient backfill error even without cached tail', async () => {
    const sent: Array<[string, unknown]> = [];
    const requested: Array<[string, number | undefined]> = [];

    await handleHubSessionGet({
      ide: 'antigravity',
      sessionId: 's-cold',
      before: 0,
      ensureSessionSteps: async () => 'transient',
      hasCachedTail: () => false,
      requestSession: (id, sinceSeq) => {
        requested.push([id, sinceSeq]);
        return true;
      },
      send: (event, payload) => sent.push([event, payload]),
    });

    assert.deepEqual(sent, [
      ['session:earlier-failed', { sessionId: 's-cold', ide: 'antigravity', before: 0, reason: 'transient' }],
    ]);
    assert.deepEqual(requested, []);
  });

  it('recovers cold too-large backfill by fetching tail mode and emitting tail with cap metadata instead of session:missing', async () => {
    const sent: Array<[string, unknown]> = [];
    const requested: Array<[string, number | undefined]> = [];
    const ensureCalls: Array<{ sessionId: string; full?: boolean }> = [];
    let cached = false;

    await handleHubSessionGet({
      ide: 'antigravity',
      sessionId: 's-evicted',
      before: 0,
      ensureSessionSteps: async (sessionId, opts) => {
        ensureCalls.push({ sessionId, full: opts?.full });
        if (opts?.full)
          return 'too-large';
        cached = true;
        return 'ok';
      },
      hasCachedTail: () => cached,
      requestSession: (id, sinceSeq) => {
        requested.push([id, sinceSeq]);
        return true;
      },
      send: (event, payload) => sent.push([event, payload]),
    });

    assert.deepEqual(ensureCalls, [
      { sessionId: 's-evicted', full: true },
      { sessionId: 's-evicted', full: undefined },
    ]);
    assert.deepEqual(requested, [['s-evicted', undefined]]);
    assert.deepEqual(sent, []);
  });

  it('emits session:earlier-failed (never session:missing) when cold too-large backfill tail recovery also fails', async () => {
    const sent: Array<[string, unknown]> = [];

    await handleHubSessionGet({
      ide: 'antigravity',
      sessionId: 's-huge',
      before: 0,
      ensureSessionSteps: async () => 'too-large',
      hasCachedTail: () => false,
      requestSession: () => false,
      send: (event, payload) => sent.push([event, payload]),
    });

    assert.deepEqual(sent, [
      ['session:earlier-failed', { sessionId: 's-huge', ide: 'antigravity', before: 0, reason: 'transient' }],
    ]);
  });
});
