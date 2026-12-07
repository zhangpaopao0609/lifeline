import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { IDE_KINDS, IDE_LABELS } from '../packages/protocol/src/index.js';
import { commandPayloadSchema } from '../packages/protocol/src/schema.js';
import {
  applyIdePatch,
  parseIde,
  wrapIncomingFull,
} from '../packages/server/src/ide.js';
import { emptyCursorState } from '../packages/server/src/pages/empty-state.js';

describe('ide wire', () => {
  it('parseIde defaults unknown to cursor', () => {
    assert.equal(parseIde('codebuddy'), 'codebuddy');
    assert.equal(parseIde('cursor'), 'cursor');
    assert.equal(parseIde(undefined), 'cursor');
    assert.equal(parseIde('vscode'), 'vscode');
    // A value this build does not know still folds to cursor (old-agent compat).
    assert.equal(parseIde('codebuddy-vscode'), 'cursor');
  });

  it('wraps a legacy CursorState as the cursor slot', () => {
    const raw = emptyCursorState();
    raw.agentStatus = 'generating';
    const wrapped = wrapIncomingFull(raw);
    assert.equal(wrapped.ides.cursor?.agentStatus, 'generating');
    assert.equal(wrapped.ides.codebuddy, undefined);
  });

  it('passes through { ides }', () => {
    const wrapped = wrapIncomingFull({
      ides: { codebuddy: emptyCursorState() },
    });
    assert.equal(wrapped.ides.cursor, undefined);
    assert.ok(wrapped.ides.codebuddy);
  });

  it('applyIdePatch does not copy fields onto the other ide', () => {
    const prev = wrapIncomingFull({
      ides: { cursor: emptyCursorState(), codebuddy: emptyCursorState() },
    });
    const next = applyIdePatch(prev, 'codebuddy', { agentStatus: 'generating' });
    assert.equal(next.ides.codebuddy?.agentStatus, 'generating');
    assert.equal(next.ides.cursor?.agentStatus, 'idle');
  });
});

describe('antigravity slot kind', () => {
  it('is registered exactly once with a label', () => {
    assert.ok(IDE_KINDS.includes('antigravity'));
    assert.equal(IDE_KINDS.filter(k => k === 'antigravity').length, 1);
    assert.equal(IDE_LABELS.antigravity, 'Antigravity Hub');
  });
});

describe('hub interaction payload', () => {
  it('accepts a hub interaction on approve', () => {
    const parsed = commandPayloadSchema.safeParse({
      commandId: 'c1',
      interaction: {
        transport: 'hub',
        conversationId: 'c',
        trajectoryId: 't',
        stepIndex: 3,
        kind: 'permission',
      },
    });
    assert.equal(parsed.success, true);
  });

  it('rejects a non-hub transport', () => {
    const parsed = commandPayloadSchema.safeParse({
      commandId: 'c1',
      interaction: { transport: 'cdp', conversationId: 'c', trajectoryId: 't', stepIndex: 3, kind: 'permission' },
    });
    assert.equal(parsed.success, false);
  });

  it('accepts full multi-question answers', () => {
    const parsed = commandPayloadSchema.safeParse({
      commandId: 'c1',
      answers: [
        { question: 'A or B?', selectedOptionIds: ['1'] },
        { question: 'zh or en?', selectedOptionIds: ['1', '2'], isMultiSelect: true },
      ],
    });
    assert.equal(parsed.success, true);
  });

  it('accepts empty trajectoryId and empty question text when Hub omits them', () => {
    const parsed = commandPayloadSchema.safeParse({
      commandId: 'c2',
      interaction: {
        transport: 'hub',
        conversationId: 'c',
        trajectoryId: '',
        stepIndex: 0,
        kind: 'ask_question',
      },
      answers: [{ question: '', selectedOptionIds: ['1'] }],
    });
    assert.equal(parsed.success, true);
  });
});
