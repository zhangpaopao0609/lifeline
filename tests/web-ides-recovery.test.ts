import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { emptyCursorState, IDE_KINDS } from '../packages/protocol/src/index.js';
import { recoverSelectedIde, unwrapIdes, useIdesStore } from '../packages/web/src/store/ides.js';
import { useUiStore } from '../packages/web/src/store/ui.js';

describe('recoverSelectedIde', () => {
  it('prefers codebuddy when selectedIde was codebuddy-insiders and codebuddy exists', () => {
    assert.equal(
      recoverSelectedIde('codebuddy-insiders', {
        'grok-build': emptyCursorState(),
        'codebuddy': emptyCursorState(),
      }),
      'codebuddy',
    );
  });

  it('falls back to the first visibleSlots entry when selectedIde and codebuddy are absent', () => {
    assert.equal(
      recoverSelectedIde('codebuddy-insiders', {
        vscode: emptyCursorState(),
        antigravity: emptyCursorState(),
      }),
      'vscode',
    );
  });

  it('keeps selectedIde unchanged when it is still present in ides', () => {
    assert.equal(
      recoverSelectedIde('codebuddy', {
        'grok-build': emptyCursorState(),
        'codebuddy': emptyCursorState(),
      }),
      'codebuddy',
    );
  });

  it('keeps selectedIde unchanged when ides is empty', () => {
    assert.equal(recoverSelectedIde('codebuddy-insiders', {}), 'codebuddy-insiders');
  });

  it('recovers from retired cursor selection to IDE_KINDS[0] when available', () => {
    assert.equal(
      recoverSelectedIde('cursor' as never, {
        'grok-build': emptyCursorState(),
        'codebuddy': emptyCursorState(),
      }),
      IDE_KINDS[0],
    );
  });

  it('keeps explicitly selected read-only codebuddy unchanged when it exists alongside live grok-build', () => {
    assert.equal(
      recoverSelectedIde(
        'codebuddy',
        {
          'grok-build': emptyCursorState(),
          'codebuddy': emptyCursorState(),
        },
        ['codebuddy'],
      ),
      'codebuddy',
    );
  });

  it('prefers live slots over earlier read-only slots when recovering a missing selectedIde', () => {
    assert.equal(
      recoverSelectedIde(
        'grok-build',
        {
          codebuddy: emptyCursorState(),
          antigravity: emptyCursorState(),
        },
        ['codebuddy'],
      ),
      'antigravity',
    );
    assert.equal(
      recoverSelectedIde(
        'codebuddy-insiders',
        {
          codebuddy: emptyCursorState(),
          antigravity: emptyCursorState(),
        },
        ['codebuddy'],
      ),
      'antigravity',
    );
  });

  it('falls back to the first present slot when all slots in ides are read-only', () => {
    assert.equal(
      recoverSelectedIde(
        'grok-build',
        {
          codebuddy: emptyCursorState(),
          vscode: emptyCursorState(),
        },
        ['codebuddy', 'vscode'],
      ),
      'codebuddy',
    );
  });
});

describe('unwrapIdes', () => {
  it('extracts the ides map when present', () => {
    const codebuddy = emptyCursorState();
    assert.deepEqual(unwrapIdes({ ides: { codebuddy } }), { codebuddy });
  });

  it('returns an empty object for a bare legacy payload without ides', () => {
    assert.deepEqual(unwrapIdes(emptyCursorState()), {});
    assert.deepEqual(unwrapIdes({ agentStatus: 'generating' } as never), {});
    assert.deepEqual(unwrapIdes({ ides: [] } as never), {});
    assert.deepEqual(unwrapIdes(null as never), {});
  });
});

describe('useIdesStore defaults and strict inbound guards', () => {
  afterEach(() => {
    useIdesStore.setState({ ides: {}, selectedIde: IDE_KINDS[0] });
  });

  it('defaults initial selectedIde and UI activeTarget to IDE_KINDS[0]', () => {
    assert.equal(useIdesStore.getInitialState().selectedIde, IDE_KINDS[0]);
    assert.deepEqual(useUiStore.getInitialState().activeTarget, { kind: 'ide', ide: IDE_KINDS[0] });
  });

  it('recovers selectedIde from codebuddy-insiders to codebuddy on applyStateFull', () => {
    useIdesStore.getState().setSelectedIde('codebuddy-insiders');
    useIdesStore.getState().applyStateFull({
      ides: {
        'grok-build': emptyCursorState(),
        'codebuddy': emptyCursorState(),
      },
    });
    assert.equal(useIdesStore.getState().selectedIde, 'codebuddy');
  });

  it('forwards readOnlyIdes from applyStateFull to recoverSelectedIde', () => {
    useIdesStore.getState().setSelectedIde('grok-build');
    useIdesStore.getState().applyStateFull(
      {
        ides: {
          codebuddy: emptyCursorState(),
          antigravity: emptyCursorState(),
        },
      },
      ['codebuddy'],
    );
    assert.equal(useIdesStore.getState().selectedIde, 'antigravity');
  });

  it('ignores applyStatePatch payloads with missing or unknown/retired ide without mutating grok-build or codebuddy', () => {
    const initialGrok = { ...emptyCursorState(), agentStatus: 'idle' as const };
    const initialCodebuddy = { ...emptyCursorState(), agentStatus: 'idle' as const };
    useIdesStore.setState({
      ides: { 'grok-build': initialGrok, 'codebuddy': initialCodebuddy },
      selectedIde: 'codebuddy',
    });

    // Bare legacy patch (missing ide)
    useIdesStore.getState().applyStatePatch({ agentStatus: 'generating' });
    // Unknown / retired ide patch
    useIdesStore.getState().applyStatePatch({
      ide: 'retired-ide' as never,
      patch: { agentStatus: 'generating' },
    });
    // Valid ide but missing patch object
    useIdesStore.getState().applyStatePatch({ ide: 'codebuddy' } as never);

    assert.deepEqual(Object.keys(useIdesStore.getState().ides).sort(), ['codebuddy', 'grok-build']);
    assert.equal(useIdesStore.getState().ides['grok-build']?.agentStatus, 'idle');
    assert.equal(useIdesStore.getState().ides.codebuddy?.agentStatus, 'idle');

    // applyStateFull strips unknown/retired key while keeping grok-build and codebuddy intact
    useIdesStore.getState().applyStateFull({
      ides: {
        'retired-ide': { ...emptyCursorState(), connected: true, agentStatus: 'generating' },
        'grok-build': { ...emptyCursorState(), connected: true, agentStatus: 'idle' },
        'codebuddy': { ...emptyCursorState(), connected: true, agentStatus: 'idle' },
      } as never,
    });
    assert.deepEqual(Object.keys(useIdesStore.getState().ides).sort(), ['codebuddy', 'grok-build']);
    assert.equal(useIdesStore.getState().ides['grok-build']?.agentStatus, 'idle');
    assert.equal(useIdesStore.getState().ides.codebuddy?.agentStatus, 'idle');

    // Valid patch still applies cleanly
    useIdesStore.getState().applyStatePatch({
      ide: 'codebuddy',
      patch: { agentStatus: 'generating' },
    });
    assert.equal(useIdesStore.getState().ides.codebuddy?.agentStatus, 'generating');
    assert.equal(useIdesStore.getState().ides['grok-build']?.agentStatus, 'idle');
  });
});
