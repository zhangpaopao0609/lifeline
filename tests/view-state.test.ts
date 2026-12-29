import type { ChatTab, CursorState } from '../packages/web/src/net/protocol.ts';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { IDE_KINDS } from '../packages/protocol/src/index.js';
import {
  findTabByComposerId,
  formatViewQuery,
  parseIdeParam,
  parseViewQuery,
  readStoredView,
  resolveInitialView,
  VIEW_STORAGE_KEY,
  writeStoredView,
} from '../packages/web/src/lib/view-state.ts';

function memoryStorage(seed: Record<string, string> = {}) {
  const bag = { ...seed };
  return {
    getItem: (k: string) => bag[k] ?? null,
    setItem: (k: string, v: string) => {
      bag[k] = v;
    },
    raw: bag,
  };
}

function state(partial: Partial<CursorState>): CursorState {
  return partial as CursorState;
}

function tab(composerId: string, title: string, extra?: Partial<ChatTab>): ChatTab {
  return { composerId, title, isActive: false, status: 'idle', selectorPath: '', ...extra };
}

describe('view query', () => {
  it('round-trips machine + ide + session', () => {
    const query = formatViewQuery({ agentId: 'mac-1', ide: 'codebuddy', sessionId: 'composer-9' });
    assert.equal(query, '?m=mac-1&ide=codebuddy&s=composer-9');
    assert.deepEqual(parseViewQuery(query), { agentId: 'mac-1', ide: 'codebuddy', sessionId: 'composer-9' });
  });

  it('escapes ids that would break the query', () => {
    const query = formatViewQuery({ agentId: 'a b&c', ide: 'grok-build', sessionId: 'x=y' });
    assert.deepEqual(parseViewQuery(query), { agentId: 'a b&c', ide: 'grok-build', sessionId: 'x=y' });
  });

  it('drops unknown fields and unknown/retired ides', () => {
    assert.equal(parseIdeParam('cursor'), 'cursor');
    assert.equal(parseIdeParam('retired-ide'), null);
    assert.equal(parseIdeParam(''), null);
    assert.equal(parseIdeParam(null), null);
    assert.equal(parseIdeParam('grok-build'), 'grok-build');
    assert.equal(parseIdeParam('codebuddy'), 'codebuddy');
    assert.equal(parseIdeParam('codebuddy-vscode'), 'vscode');
    assert.deepEqual(parseViewQuery('?m=mac-1&ide=nope&zzz=1'), { agentId: 'mac-1' });
    assert.deepEqual(parseViewQuery('?m=mac-1&ide=cursor&s=c1'), { agentId: 'mac-1', ide: 'cursor', sessionId: 'c1' });
    assert.deepEqual(parseViewQuery('?m=mac-1&ide=retired-ide&s=c1'), { agentId: 'mac-1', sessionId: 'c1' });
    assert.deepEqual(parseViewQuery('?m=mac-1&ide=vscode'), { agentId: 'mac-1', ide: 'vscode' });
  });

  it('maps the never-shipped codebuddy-vscode deep link onto the vscode slot', () => {
    // Only dev machines that ran the MR !4 branch can hold this value; the strict
    // parser is the one place that may translate it (parseIde would fold to cursor).
    assert.deepEqual(parseViewQuery('?m=mac-1&ide=codebuddy-vscode'), { agentId: 'mac-1', ide: 'vscode' });
  });

  it('replaces the IDE query when the pane is Agent CLI', () => {
    assert.equal(
      formatViewQuery({ agentId: 'mac-1', cli: 'home' }),
      '?m=mac-1&cli=home',
    );
    assert.equal(
      formatViewQuery({ agentId: 'mac-1', cli: 'codebuddy-cli', sessionId: 'sess-1' }),
      '?m=mac-1&cli=codebuddy-cli&cs=sess-1',
    );
    assert.deepEqual(parseViewQuery('?m=mac-1&cli=cursor-cli&cs=sess-2&ide=codebuddy&s=composer-9'), {
      agentId: 'mac-1',
      cli: 'cursor-cli',
      sessionId: 'sess-2',
    });
    assert.deepEqual(parseViewQuery('?m=mac-1&cli=home&cs=leftover'), {
      agentId: 'mac-1',
      cli: 'home',
    });
  });

  it('returns nothing for an empty query', () => {
    assert.deepEqual(parseViewQuery(''), {});
    assert.deepEqual(parseViewQuery('?'), {});
    assert.equal(formatViewQuery({}), '');
  });
});

describe('stored view', () => {
  it('returns nothing when the user has never opened the page', () => {
    assert.deepEqual(readStoredView(memoryStorage()), {});
  });

  it('round-trips a view', () => {
    const storage = memoryStorage();
    writeStoredView(storage, { agentId: 'mac-1', ide: 'grok-build', sessionId: 'c1' });
    assert.deepEqual(readStoredView(storage), { agentId: 'mac-1', ide: 'grok-build', sessionId: 'c1' });
    writeStoredView(storage, { agentId: 'mac-1', cli: 'codebuddy-cli', sessionId: 'sess-1' });
    assert.deepEqual(readStoredView(storage), { agentId: 'mac-1', cli: 'codebuddy-cli', sessionId: 'sess-1' });
  });

  it('survives garbage and retired ides in localStorage', () => {
    assert.deepEqual(readStoredView(memoryStorage({ [VIEW_STORAGE_KEY]: '{not json' })), {});
    assert.deepEqual(readStoredView(memoryStorage({ [VIEW_STORAGE_KEY]: '{"ide":"nope"}' })), {});
    assert.deepEqual(
      readStoredView(memoryStorage({ [VIEW_STORAGE_KEY]: '{"agentId":"mac-1","ide":"cursor","sessionId":"c1"}' })),
      { agentId: 'mac-1', ide: 'cursor', sessionId: 'c1' },
    );
    assert.deepEqual(
      readStoredView(memoryStorage({ [VIEW_STORAGE_KEY]: '{"agentId":"mac-1","ide":"retired-ide","sessionId":"c1"}' })),
      { agentId: 'mac-1', sessionId: 'c1' },
    );
  });
});

describe('resolveInitialView', () => {
  it('prefers the query so a shared /console link wins over this browser history', () => {
    const storage = memoryStorage();
    writeStoredView(storage, { agentId: 'mac-old', ide: 'grok-build', sessionId: 'c-old' });
    assert.deepEqual(resolveInitialView('?m=mac-2&ide=codebuddy&s=c2', storage), {
      agentId: 'mac-2',
      ide: 'codebuddy',
      sessionId: 'c2',
    });
  });

  it('falls back to localStorage when the URL carries no view', () => {
    const storage = memoryStorage();
    writeStoredView(storage, { agentId: 'mac-1', ide: 'codebuddy', sessionId: 'c1' });
    assert.deepEqual(resolveInitialView('', storage), { agentId: 'mac-1', ide: 'codebuddy', sessionId: 'c1' });
  });

  it('prefers a shared CLI link over this browser\'s IDE history', () => {
    const storage = memoryStorage();
    writeStoredView(storage, { agentId: 'mac-old', ide: 'codebuddy', sessionId: 'c-old' });
    assert.deepEqual(resolveInitialView('?m=mac-1&cli=cursor-cli&cs=sess-9', storage), {
      agentId: 'mac-1',
      cli: 'cursor-cli',
      sessionId: 'sess-9',
    });
  });

  it('does not mix a query machine with a stored session', () => {
    const storage = memoryStorage();
    writeStoredView(storage, { agentId: 'mac-old', ide: 'grok-build', sessionId: 'c-old' });
    assert.deepEqual(resolveInitialView('?m=mac-2', storage), { agentId: 'mac-2' });
  });

  it('drops retired-ide from query and localStorage so initial ide falls back to IDE_KINDS[0]', () => {
    const retiredStorage = memoryStorage({
      [VIEW_STORAGE_KEY]: '{"agentId":"mac-1","ide":"retired-ide","sessionId":"c1"}',
    });
    const fromStorage = resolveInitialView('', retiredStorage);
    assert.deepEqual(fromStorage, { agentId: 'mac-1', sessionId: 'c1' });
    assert.equal(fromStorage.ide ?? IDE_KINDS[0], IDE_KINDS[0]);

    const fromQuery = resolveInitialView('?m=mac-2&ide=retired-ide&s=c2', retiredStorage);
    assert.deepEqual(fromQuery, { agentId: 'mac-2', sessionId: 'c2' });
    assert.equal(fromQuery.ide ?? IDE_KINDS[0], IDE_KINDS[0]);
  });
});

describe('findTabByComposerId', () => {
  it('finds a tab in the global list', () => {
    const s = state({ activeWindowId: 'w1', chatTabs: [tab('c1', 'alpha', { windowId: 'w1' })] });
    assert.equal(findTabByComposerId(s, 'c1')?.title, 'alpha');
  });

  it('finds a tab in a non-home window and stamps its windowId', () => {
    const s = state({
      activeWindowId: 'w1',
      chatTabs: [],
      windows: [{ id: 'w2', title: 'beta', url: '', chatTabs: [tab('c2', 'gamma')] }],
    });
    assert.equal(findTabByComposerId(s, 'c2')?.windowId, 'w2');
  });

  it('returns null when the session is gone', () => {
    const s = state({ activeWindowId: 'w1', chatTabs: [tab('c1', 'alpha')], windows: [] });
    assert.equal(findTabByComposerId(s, 'nope'), null);
    assert.equal(findTabByComposerId(undefined, 'c1'), null);
  });
});
