import type { ChatElement, CursorState, HubInteraction } from '@lifeline/protocol';
import type { CommandExecutorApi } from '../packages/agent/src/command-router.js';
import type { WindowBucket } from '../packages/agent/src/drivers/local-api/windows.js';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { emptyCursorState, IDE_LABELS } from '@lifeline/protocol';
import { handleCommand } from '../packages/agent/src/command-router.js';
import { antigravityDriver } from '../packages/agent/src/drivers/antigravity/driver.js';
import { handleHubSessionGet } from '../packages/agent/src/drivers/antigravity/session-get.js';
import { resolveHubInteraction as resolveAntigravityInteraction } from '../packages/agent/src/drivers/antigravity/slot.js';
import { buildSizes, stableHash } from '../packages/agent/src/drivers/local-api/hash.js';
import { hubActionOf, resolveHubInteraction } from '../packages/agent/src/drivers/local-api/interaction.js';
import { ModelSelectionStore } from '../packages/agent/src/drivers/local-api/model-selection.js';
import { handleLocalApiSessionGet } from '../packages/agent/src/drivers/local-api/session-get.js';
import {
  HUB_UNGROUPED_TITLE,
  HUB_WINDOW_ID,
  HUB_WORKSPACE_PREFIX,
  resolveBucketTitles,
} from '../packages/agent/src/drivers/local-api/windows.js';

describe('local-api/session-get', () => {
  it('formats too_large and unavailable messages with IDE_LABELS[ide]', async () => {
    const sentAntigravity: Array<[string, unknown]> = [];
    await handleLocalApiSessionGet({
      ide: 'antigravity',
      sessionId: 's-big',
      ensureSessionSteps: async () => 'too-large',
      hasCachedTail: () => false,
      requestSession: () => true,
      send: (event, payload) => sentAntigravity.push([event, payload]),
    });
    assert.deepEqual(sentAntigravity, [
      [
        'session:missing',
        {
          sessionId: 's-big',
          ide: 'antigravity',
          reason: 'too_large',
          message: `该 ${IDE_LABELS.antigravity} 会话体积超过 64 MiB 上限，暂时无法加载完整历史。`,
        },
      ],
    ]);

    const sentOther: Array<[string, unknown]> = [];
    await handleLocalApiSessionGet({
      ide: 'grok-build',
      sessionId: 's-big-2',
      ensureSessionSteps: async () => 'too-large',
      hasCachedTail: () => false,
      requestSession: () => true,
      send: (event, payload) => sentOther.push([event, payload]),
    });
    assert.deepEqual(sentOther, [
      [
        'session:missing',
        {
          sessionId: 's-big-2',
          ide: 'grok-build',
          reason: 'too_large',
          message: `该 ${IDE_LABELS['grok-build']} 会话体积超过 64 MiB 上限，暂时无法加载完整历史。`,
        },
      ],
    ]);

    const sentTransient: Array<[string, unknown]> = [];
    await handleLocalApiSessionGet({
      ide: 'antigravity',
      sessionId: 's-down',
      ensureSessionSteps: async () => 'transient',
      hasCachedTail: () => false,
      requestSession: () => true,
      send: (event, payload) => sentTransient.push([event, payload]),
    });
    assert.deepEqual(sentTransient, [
      [
        'session:missing',
        {
          sessionId: 's-down',
          ide: 'antigravity',
          reason: 'unavailable',
          message: `${IDE_LABELS.antigravity} 暂时无法读取该会话，请稍后重试。`,
        },
      ],
    ]);

    const sentThrow: Array<[string, unknown]> = [];
    const warnings: string[] = [];
    await handleLocalApiSessionGet({
      ide: 'codebuddy',
      sessionId: 's-unready',
      ensureSessionSteps: async () => 'ok',
      hasCachedTail: () => false,
      requestSession: () => {
        throw new Error('snapshot missing');
      },
      send: (event, payload) => sentThrow.push([event, payload]),
      warn: msg => warnings.push(msg),
    });
    assert.deepEqual(sentThrow, [
      [
        'session:missing',
        {
          sessionId: 's-unready',
          ide: 'codebuddy',
          reason: 'unavailable',
          message: `${IDE_LABELS.codebuddy} 会话快照暂未就绪，请稍后重试。`,
        },
      ],
    ]);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /codebuddy\/s-unready: snapshot missing/);
  });

  it('handles before backfill too-large and transient without emitting session:missing', async () => {
    const sentTransient: Array<[string, unknown]> = [];
    await handleLocalApiSessionGet({
      ide: 'antigravity',
      sessionId: 's-bf-1',
      before: 10,
      ensureSessionSteps: async () => 'transient',
      hasCachedTail: () => false,
      requestSession: () => true,
      send: (event, payload) => sentTransient.push([event, payload]),
    });
    assert.deepEqual(sentTransient, [
      ['session:earlier-failed', { sessionId: 's-bf-1', ide: 'antigravity', before: 10, reason: 'transient' }],
    ]);

    const sentTooLargeRecovered: Array<[string, unknown]> = [];
    const requested: Array<[string, number | undefined]> = [];
    let tailCached = false;
    await handleLocalApiSessionGet({
      ide: 'antigravity',
      sessionId: 's-bf-2',
      before: 0,
      ensureSessionSteps: async (_id, opts) => {
        if (opts?.full)
          return 'too-large';
        tailCached = true;
        return 'ok';
      },
      hasCachedTail: () => tailCached,
      requestSession: (id, seq) => {
        requested.push([id, seq]);
        return true;
      },
      send: (event, payload) => sentTooLargeRecovered.push([event, payload]),
    });
    assert.deepEqual(sentTooLargeRecovered, []);
    assert.deepEqual(requested, [['s-bf-2', undefined]]);

    const sentTooLargeCold: Array<[string, unknown]> = [];
    await handleLocalApiSessionGet({
      ide: 'antigravity',
      sessionId: 's-bf-3',
      before: 5,
      ensureSessionSteps: async () => 'too-large',
      hasCachedTail: () => false,
      requestSession: () => false,
      send: (event, payload) => sentTooLargeCold.push([event, payload]),
    });
    assert.deepEqual(sentTooLargeCold, [
      ['session:earlier-failed', { sessionId: 's-bf-3', ide: 'antigravity', before: 5, reason: 'transient' }],
    ]);
  });

  it('re-exports handleLocalApiSessionGet as handleHubSessionGet from antigravity/session-get', () => {
    assert.equal(handleHubSessionGet, handleLocalApiSessionGet);
  });
});

describe('local-api/interaction', () => {
  const interactionA: HubInteraction = {
    transport: 'hub',
    conversationId: 'c1',
    trajectoryId: 't1',
    stepIndex: 2,
    kind: 'run_command',
  };
  const interactionB: HubInteraction = {
    transport: 'hub',
    conversationId: 'c1',
    trajectoryId: 't1',
    stepIndex: 5,
    kind: 'permission',
  };

  function stateWithApprovals(): CursorState {
    return {
      ...emptyCursorState(),
      pendingApprovals: [
        {
          id: 'hub:c1:t1:2',
          description: 'Run ls',
          actions: [
            { label: 'Allow', type: 'approve', selectorPath: 'hub:allow' },
            { label: 'Deny', type: 'reject', selectorPath: 'hub:deny' },
          ],
          interaction: interactionA,
        },
        {
          id: 'hub:c1:t1:5',
          description: 'Read file',
          actions: [
            { label: 'Allow', type: 'approve', selectorPath: 'hub:allow' },
            { label: 'Deny', type: 'reject', selectorPath: 'hub:deny' },
          ],
          interaction: interactionB,
        },
      ],
    };
  }

  it('resolves approvals by exact approval.id and never matches action tokens', () => {
    const state = stateWithApprovals();
    assert.deepEqual(resolveHubInteraction(state, 'hub:c1:t1:2'), interactionA);
    assert.deepEqual(resolveHubInteraction(state, 'hub:c1:t1:5'), interactionB);
    assert.equal(resolveHubInteraction(state, 'hub:allow'), undefined);
    assert.equal(resolveHubInteraction(state, 'hub:deny'), undefined);
    assert.equal(resolveHubInteraction(state, 'hub:skip'), undefined);
    assert.equal(resolveHubInteraction(state, 'hub:submit'), undefined);
    assert.equal(resolveHubInteraction(state, ''), undefined);
    assert.equal(resolveHubInteraction(state, 'hub:c1:t1:999'), undefined);

    // Even if an approval entry somehow carried an action token as id, never resolve by token.
    const forgedState: CursorState = {
      ...emptyCursorState(),
      pendingApprovals: [{
        id: 'hub:allow',
        description: 'Forged',
        actions: [],
        interaction: interactionA,
      }],
    };
    assert.equal(resolveHubInteraction(forgedState, 'hub:allow'), undefined);
    assert.equal(resolveAntigravityInteraction, resolveHubInteraction);
  });

  it('maps hub action tokens and returns null otherwise', () => {
    assert.equal(hubActionOf('hub:allow'), 'allow');
    assert.equal(hubActionOf('hub:deny'), 'deny');
    assert.equal(hubActionOf('hub:skip'), 'skip');
    assert.equal(hubActionOf('hub:submit'), 'submit');
    assert.equal(hubActionOf('hub:other'), null);
    assert.equal(hubActionOf('.action-accept'), null);
    assert.equal(hubActionOf(''), null);
  });
});

describe('local-api/hash', () => {
  it('produces deterministic non-negative 32-bit integers', () => {
    const samples = [
      '',
      'hello',
      'hello world this is a longer string that overflows signed int32 easily!',
      'zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz',
      '{"id":"m1","kind":"assistant","text":"status=running"}',
      '{"id":"m1","kind":"assistant","text":"status=errored"}',
    ];
    for (const s of samples) {
      const h1 = stableHash(s);
      const h2 = stableHash(s);
      assert.equal(h1, h2);
      assert.equal(Number.isInteger(h1), true);
      assert.ok(h1 >= 0 && h1 <= 0xFFFF_FFFF, `expected uint32 for ${JSON.stringify(s)}, got ${h1}`);
    }
    assert.notEqual(stableHash('status=running'), stableHash('status=errored'));
  });

  it('hashes serialized ChatElement JSON in buildSizes so equal-length edits differ', () => {
    const msgA: ChatElement = {
      id: 't1',
      kind: 'tool_call',
      toolName: 'shell',
      title: 'Run',
      status: 'running',
      params: { cmd: 'echo aaaa' },
    };
    const msgB: ChatElement = {
      id: 't1',
      kind: 'tool_call',
      toolName: 'shell',
      title: 'Run',
      status: 'running',
      params: { cmd: 'echo aaab' },
    };
    assert.equal(JSON.stringify(msgA).length, JSON.stringify(msgB).length);

    const sizesA = buildSizes([msgA]);
    const sizesB = buildSizes([msgB]);
    assert.equal(sizesA.size, 1);
    assert.notEqual(sizesA.get('t1'), sizesB.get('t1'));
    assert.ok((sizesA.get('t1') ?? -1) >= 0);
    assert.ok((sizesB.get('t1') ?? -1) >= 0);
  });
});

describe('local-api/windows', () => {
  it('exports expected shared window constants', () => {
    assert.equal(HUB_WINDOW_ID, 'hub');
    assert.equal(HUB_WORKSPACE_PREFIX, 'hub:ws:');
    assert.equal(HUB_UNGROUPED_TITLE, '未归属项目');
  });

  it('disambiguates colliding basenames with parent/basename and names hub ungrouped when projects exist', () => {
    const buckets: WindowBucket[] = [
      { id: 'hub:ws:/work/alpha/app', workspacePath: '/work/alpha/app', tabs: [] },
      { id: 'hub:ws:/work/beta/app', workspacePath: '/work/beta/app', tabs: [] },
      { id: 'hub:ws:/work/gamma/unique', workspacePath: '/work/gamma/unique', tabs: [] },
      { id: HUB_WINDOW_ID, tabs: [] },
    ];
    const titles = resolveBucketTitles(buckets, true);
    assert.equal(titles.get('hub:ws:/work/alpha/app'), 'alpha/app');
    assert.equal(titles.get('hub:ws:/work/beta/app'), 'beta/app');
    assert.equal(titles.get('hub:ws:/work/gamma/unique'), 'unique');
    assert.equal(titles.get(HUB_WINDOW_ID), HUB_UNGROUPED_TITLE);
  });

  it('uses fallback default title for hub when no grouped projects exist and disambiguates identical parent/basename via projectId', () => {
    const ungroupedOnly: WindowBucket[] = [{ id: HUB_WINDOW_ID, tabs: [] }];
    assert.equal(resolveBucketTitles(ungroupedOnly, false).get(HUB_WINDOW_ID), 'Antigravity Hub');
    assert.equal(resolveBucketTitles(ungroupedOnly, false, 'Grok Build').get(HUB_WINDOW_ID), 'Grok Build');

    const sameParent: WindowBucket[] = [
      { id: 'hub:project:aaaa1111bbbb', projectId: 'aaaa1111bbbb', workspacePath: '/a/shared/repo', tabs: [] },
      { id: 'hub:project:cccc2222dddd', projectId: 'cccc2222dddd', workspacePath: '/b/shared/repo', tabs: [] },
    ];
    const titles = resolveBucketTitles(sameParent, true);
    assert.equal(titles.get('hub:project:aaaa1111bbbb'), 'shared/repo (aaaa1111)');
    assert.equal(titles.get('hub:project:cccc2222dddd'), 'shared/repo (cccc2222)');
  });
});

describe('local-api/model-selection', () => {
  it('enforces LRU eviction, moves pendingNewSelection via takeNewSelection, and bumps version on mutations', () => {
    const store = new ModelSelectionStore({ maxSelections: 2 });
    assert.equal(store.version(), 0);
    assert.equal(store.newSelection(), undefined);
    assert.equal(store.takeNewSelection(), undefined);
    assert.equal(store.version(), 0);

    const draft = { id: 'm-new', label: 'Model New' };
    store.setSelection(null, draft);
    draft.label = 'Mutated Outside';
    assert.deepEqual(store.newSelection(), { id: 'm-new', label: 'Model New' });
    assert.equal(store.version(), 1);

    const taken = store.takeNewSelection();
    assert.deepEqual(taken, { id: 'm-new', label: 'Model New' });
    assert.equal(store.newSelection(), undefined);
    assert.equal(store.version(), 2);

    store.setSelection('s1', { id: 'm1', label: 'Model 1' });
    store.setSelection('s2', { id: 'm2', label: 'Model 2' });
    // Touch s1 so s2 becomes the oldest entry.
    store.setSelection('s1', { id: 'm1b', label: 'Model 1B' });
    store.setSelection('s3', { id: 'm3', label: 'Model 3' });

    assert.equal(store.selectionFor('s2'), undefined);
    assert.deepEqual(store.selectionFor('s1'), { id: 'm1b', label: 'Model 1B' });
    assert.deepEqual(store.selectionFor('s3'), { id: 'm3', label: 'Model 3' });

    const vBeforeClear = store.version();
    store.clearSelection('missing');
    assert.equal(store.version(), vBeforeClear);
    store.clearSelection('s1');
    assert.equal(store.selectionFor('s1'), undefined);
    assert.equal(store.version(), vBeforeClear + 1);
  });
});

describe('HubApiIdeDriver.createSlot and hub set_mode refresh', () => {
  it('exposes createSlot on antigravityDriver', () => {
    assert.equal(typeof antigravityDriver.createSlot, 'function');
  });

  it('triggers refreshState after command:set_mode on hub-api slots (no cdpBridge)', async () => {
    let refreshed = 0;
    const results: unknown[] = [];
    const executor = {
      setMode: async (commandId: string, modeId: string) => ({ commandId, ok: true, data: { modeId } }),
    } as unknown as CommandExecutorApi;

    await handleCommand(
      'command:set_mode',
      { commandId: 'mode-1', ide: 'antigravity', modeId: 'plan' },
      {
        commandExecutor: executor,
        emitResult: r => results.push(r),
        refreshState: async () => {
          refreshed += 1;
        },
      },
    );

    assert.equal(results.length, 1);
    assert.equal(refreshed, 1);
  });
});
