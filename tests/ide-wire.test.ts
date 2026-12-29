import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { IDE_KINDS, IDE_LABELS, isIdeKind } from '../packages/protocol/src/index.js';
import { commandPayloadSchema } from '../packages/protocol/src/schema.js';
import {
  applyIdePatch,
  parseIde,
  wrapIncomingFull,
} from '../packages/server/src/ide.js';
import { emptyCursorState } from '../packages/server/src/pages/empty-state.js';

describe('ide wire', () => {
  it('exposes the 6 active IDE_KINDS and IDE_LABELS in canonical order', () => {
    assert.deepEqual(IDE_KINDS, ['grok-build', 'cursor', 'codebuddy', 'codebuddy-insiders', 'vscode', 'antigravity']);
    assert.deepEqual(IDE_LABELS, {
      'grok-build': 'Grok Build',
      'cursor': 'Cursor',
      'codebuddy': 'CodeBuddy',
      'codebuddy-insiders': 'CodeBuddy Insiders',
      'vscode': 'VS Code',
      'antigravity': 'Antigravity Hub',
    });
    assert.equal(isIdeKind('cursor'), true);
    assert.equal(isIdeKind('retired-ide'), false);
    assert.equal(isIdeKind('grok-build'), true);
  });

  it('parseIde recognizes cursor and defaults unknown or retired values to grok-build', () => {
    assert.equal(parseIde('codebuddy'), 'codebuddy');
    assert.equal(parseIde('grok-build'), 'grok-build');
    assert.equal(parseIde('cursor'), 'cursor');
    assert.equal(parseIde('retired-ide'), 'grok-build');
    assert.equal(parseIde(undefined), 'grok-build');
    assert.equal(parseIde('vscode'), 'vscode');
    assert.equal(parseIde('codebuddy-vscode'), 'grok-build');
  });

  it('returns empty { ides: {} } for bare legacy CursorState payloads', () => {
    const raw = emptyCursorState();
    raw.agentStatus = 'generating';
    const wrapped = wrapIncomingFull(raw);
    assert.deepEqual(wrapped, { ides: {} });
  });

  it('passes through { ides }', () => {
    const wrapped = wrapIncomingFull({
      ides: { codebuddy: emptyCursorState() },
    });
    assert.equal(wrapped.ides['grok-build'], undefined);
    assert.ok(wrapped.ides.codebuddy);
  });

  it('applyIdePatch does not copy fields onto the other ide', () => {
    const prev = wrapIncomingFull({
      ides: { 'grok-build': emptyCursorState(), 'codebuddy': emptyCursorState() },
    });
    const next = applyIdePatch(prev, 'codebuddy', { agentStatus: 'generating' });
    assert.equal(next.ides.codebuddy?.agentStatus, 'generating');
    assert.equal(next.ides['grok-build']?.agentStatus, 'idle');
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
