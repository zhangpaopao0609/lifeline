import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { emptyCursorState } from '../packages/protocol/src/index.js';
import { recoverSelectedIde, useIdesStore } from '../packages/web/src/store/ides.js';

describe('recoverSelectedIde', () => {
  it('prefers codebuddy when selectedIde was codebuddy-insiders and codebuddy exists', () => {
    assert.equal(
      recoverSelectedIde('codebuddy-insiders', {
        cursor: emptyCursorState(),
        codebuddy: emptyCursorState(),
      }),
      'codebuddy',
    );
  });

  it('falls back to the first visibleSlots entry when selectedIde and codebuddy are absent', () => {
    assert.equal(
      recoverSelectedIde('codebuddy-insiders', {
        cursor: emptyCursorState(),
        vscode: emptyCursorState(),
      }),
      'cursor',
    );
  });

  it('keeps selectedIde unchanged when it is still present in ides', () => {
    assert.equal(
      recoverSelectedIde('codebuddy', {
        cursor: emptyCursorState(),
        codebuddy: emptyCursorState(),
      }),
      'codebuddy',
    );
  });

  it('keeps selectedIde unchanged when ides is empty', () => {
    assert.equal(recoverSelectedIde('codebuddy-insiders', {}), 'codebuddy-insiders');
  });
});

describe('useIdesStore.applyStateFull selectedIde recovery', () => {
  afterEach(() => {
    useIdesStore.setState({ ides: {}, selectedIde: 'cursor' });
  });

  it('recovers selectedIde from codebuddy-insiders to codebuddy on applyStateFull', () => {
    useIdesStore.getState().setSelectedIde('codebuddy-insiders');
    useIdesStore.getState().applyStateFull({
      ides: {
        cursor: emptyCursorState(),
        codebuddy: emptyCursorState(),
      },
    });
    assert.equal(useIdesStore.getState().selectedIde, 'codebuddy');
  });
});
