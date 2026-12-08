import type { HubConversation, HubTrajectorySummary } from '../packages/agent/src/drivers/antigravity/client.ts';
import type { HubHeads } from '../packages/agent/src/drivers/antigravity/context.ts';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  activeSubagentConversationIds,
  formatBackgroundSubagentText,
  isHubRunningStatus,
  runningSubagentsByRoot,
} from '../packages/agent/src/drivers/antigravity/meta.ts';

function conv(id: string, overrides: Partial<HubConversation> = {}): HubConversation {
  return {
    id,
    state: { runState: 'RUN_STATE_IDLE', ...overrides.state },
    metadata: { ...overrides.metadata },
    ...(overrides.annotations ? { annotations: overrides.annotations } : {}),
  };
}

function heads(
  conversations: HubConversation[] = [],
  summaries: Record<string, HubTrajectorySummary> = {},
): HubHeads {
  return { conversations, summaries };
}

describe('antigravity subagent helpers', () => {
  it('recognizes running Hub statuses only', () => {
    assert.equal(isHubRunningStatus('RUN_STATE_RUNNING'), true);
    assert.equal(isHubRunningStatus('CASCADE_RUN_STATUS_RUNNING'), true);
    assert.equal(isHubRunningStatus('RUN_STATE_IDLE'), false);
    assert.equal(isHubRunningStatus('CASCADE_RUN_STATUS_IDLE'), false);
    assert.equal(isHubRunningStatus('RUN_STATE_DONE'), false);
    assert.equal(isHubRunningStatus(undefined), false);
  });

  it('aggregates running subagent trajectories onto their root conversation', () => {
    const h = heads(
      [conv('root-1', { metadata: { rootConversationId: 'root-1' } })],
      {
        'root-1': { status: 'CASCADE_RUN_STATUS_IDLE' },
        'sub-running': {
          status: 'CASCADE_RUN_STATUS_RUNNING',
          trajectoryMetadata: {
            parentConversationId: 'root-1',
            rootConversationId: 'root-1',
            nestingDepth: 1,
            subagentSpec: {
              typeName: 'research',
              role: 'Subagent Status Researcher',
            },
          },
        },
        'sub-idle': {
          status: 'CASCADE_RUN_STATUS_IDLE',
          trajectoryMetadata: {
            parentConversationId: 'root-1',
            rootConversationId: 'root-1',
            nestingDepth: 1,
            subagentSpec: { typeName: 'research', role: 'Done Researcher' },
          },
        },
      },
    );

    const byRoot = runningSubagentsByRoot(h);
    assert.deepEqual([...byRoot.keys()], ['root-1']);
    assert.deepEqual(byRoot.get('root-1'), [{
      id: 'sub-running',
      role: 'Subagent Status Researcher',
      typeName: 'research',
      label: 'Subagent Status Researcher',
    }]);
  });

  it('resolves nested subagents via parentConversationId chains and guards against cycles', () => {
    const h = heads(
      [conv('root-1')],
      {
        'root-1': { status: 'CASCADE_RUN_STATUS_IDLE' },
        'sub-1': {
          status: 'CASCADE_RUN_STATUS_IDLE',
          trajectoryMetadata: { parentConversationId: 'root-1', nestingDepth: 1 },
        },
        'sub-2': {
          status: 'CASCADE_RUN_STATUS_RUNNING',
          trajectoryMetadata: {
            parentConversationId: 'sub-1',
            nestingDepth: 2,
            subagentSpec: { typeName: 'research' },
          },
        },
        'cycle-a': {
          status: 'CASCADE_RUN_STATUS_RUNNING',
          trajectoryMetadata: { parentConversationId: 'cycle-b', nestingDepth: 1 },
        },
        'cycle-b': {
          status: 'CASCADE_RUN_STATUS_RUNNING',
          trajectoryMetadata: { parentConversationId: 'cycle-a', nestingDepth: 1 },
        },
      },
    );

    const byRoot = runningSubagentsByRoot(h);
    assert.deepEqual([...byRoot.keys()], ['root-1']);
    assert.deepEqual(byRoot.get('root-1'), [{
      id: 'sub-2',
      typeName: 'research',
      label: 'research',
    }]);

    // Active subagent ids include both the running depth-2 child and its idle depth-1 ancestor, never the root.
    const activeIds = activeSubagentConversationIds(h);
    assert.equal(activeIds.has('sub-2'), true);
    assert.equal(activeIds.has('sub-1'), true);
    assert.equal(activeIds.has('root-1'), false);
  });

  it('also picks up running subagents present only in heads.conversations and deduplicates', () => {
    const h = heads(
      [
        conv('root-1', { metadata: { rootConversationId: 'root-1' } }),
        conv('sub-page', {
          state: { runState: 'RUN_STATE_RUNNING' },
          metadata: { rootConversationId: 'root-1' },
        }),
        conv('sub-both', {
          state: { runState: 'RUN_STATE_RUNNING' },
          metadata: { parentConversationId: 'root-1', rootConversationId: 'root-1' },
        }),
      ],
      {
        'sub-both': {
          status: 'CASCADE_RUN_STATUS_RUNNING',
          trajectoryMetadata: {
            parentConversationId: 'root-1',
            rootConversationId: 'root-1',
            subagentSpec: { role: 'Reviewer' },
          },
        },
      },
    );

    const byRoot = runningSubagentsByRoot(h);
    assert.deepEqual(
      byRoot.get('root-1')?.map(item => ({ id: item.id, label: item.label })),
      [
        { id: 'sub-both', label: 'Reviewer' },
        { id: 'sub-page', label: undefined },
      ],
    );
  });

  it('formats background subagent status text cleanly for 0, 1, and multiple running subagents', () => {
    assert.equal(formatBackgroundSubagentText([]), undefined);
    assert.equal(formatBackgroundSubagentText([{ id: 's1' }]), '子 Agent 运行中');
    assert.equal(
      formatBackgroundSubagentText([{ id: 's1', role: 'Code Reviewer', label: 'Code Reviewer' }]),
      '子 Agent 运行中 · Code Reviewer',
    );
    assert.equal(
      formatBackgroundSubagentText([
        { id: 's1', label: 'A' },
        { id: 's2', label: 'B' },
      ]),
      '2 个子 Agent 运行中',
    );

    // Long label is capped without splitting surrogate pairs.
    const longLabel = `${'a'.repeat(31)}😀tail`;
    const formatted = formatBackgroundSubagentText([{ id: 's1', label: longLabel }]);
    assert.equal(formatted, `子 Agent 运行中 · ${'a'.repeat(31)}…`);
  });
});
