import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  emptyCursorState,
  IDE_KINDS,
  IDE_LABELS,
  isIdeKind,
  isLocalApiIde,
  parseIde,
} from '../packages/protocol/src/index.js';
import { ideSubject, ideTitle } from '../packages/web/src/lib/ide-label.ts';
import { pickerVisibility } from '../packages/web/src/lib/mode-model-picker.ts';
import { sendTargetOf } from '../packages/web/src/store/ides.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const readWeb = (rel: string): string => readFileSync(join(ROOT, 'packages/web/src', rel), 'utf-8');

describe('protocol local-API helpers and grok-build registration', () => {
  it('registers grok-build exactly once with label Grok Build', () => {
    assert.ok(IDE_KINDS.includes('grok-build'));
    assert.equal(IDE_KINDS.filter(k => k === 'grok-build').length, 1);
    assert.equal(IDE_LABELS['grok-build'], 'Grok Build');
    assert.equal(isIdeKind('grok-build'), true);
    assert.equal(parseIde('grok-build'), 'grok-build');
    assert.equal(ideTitle('grok-build', undefined), 'Grok Build');
    assert.equal(ideSubject('grok-build', undefined), 'Grok Build');
  });

  it('classifies local-API IDEs (antigravity, grok-build) vs CDP IDEs', () => {
    assert.equal(isLocalApiIde('antigravity'), true);
    assert.equal(isLocalApiIde('grok-build'), true);
    assert.equal(isIdeKind('cursor'), true);
    assert.equal(isIdeKind('retired-ide'), false);
    assert.equal(isLocalApiIde('cursor'), false);
    assert.equal(isLocalApiIde('codebuddy'), false);
    assert.equal(isLocalApiIde('codebuddy-insiders'), false);
    assert.equal(isLocalApiIde('vscode'), false);
  });
});

describe('pickerVisibility for grok-build', () => {
  it('hides all pickers on default emptyCursorState', () => {
    assert.deepEqual(pickerVisibility('grok-build', emptyCursorState()), {
      showMode: false,
      showPermission: false,
      showModel: false,
    });
  });

  it('shows mode and model while hiding null permission when real data is present', () => {
    const state = {
      ...emptyCursorState(),
      mode: {
        current: 'Agent',
        currentId: 'agent',
        available: [
          { id: 'agent', label: 'Agent', icon: 'infinity' },
          { id: 'plan', label: 'Plan', icon: 'map' },
          { id: 'ask', label: 'Ask', icon: 'chat' },
          { id: 'debug', label: 'Debug', icon: 'bug' },
        ],
      },
      permission: null,
      model: { current: 'Auto', currentId: 'auto-smart' },
    };
    assert.deepEqual(pickerVisibility('grok-build', state), {
      showMode: true,
      showPermission: false,
      showModel: true,
    });
  });
});

describe('sendTargetOf for empty connected local-API slots', () => {
  it('returns the virtual hub window title (Grok Build) when present', () => {
    const state = {
      ...emptyCursorState(),
      connected: true,
      activeWindowId: 'hub',
      chatTabs: [],
      windows: [{ id: 'hub', title: 'Grok Build', url: '', kind: 'project' as const, chatTabs: [] }],
    };
    assert.deepEqual(sendTargetOf(state), { windowId: 'hub', tabTitle: 'Grok Build' });
  });

  it('stays backward-compatible with Antigravity Hub when windows is empty', () => {
    const state = {
      ...emptyCursorState(),
      connected: true,
      activeWindowId: 'hub',
      chatTabs: [],
      windows: [],
    };
    assert.deepEqual(sendTargetOf(state), { windowId: 'hub', tabTitle: 'Antigravity Hub' });
  });

  it('returns null when disconnected', () => {
    const state = {
      ...emptyCursorState(),
      connected: false,
      activeWindowId: 'hub',
      chatTabs: [],
      windows: [{ id: 'hub', title: 'Grok Build', url: '', kind: 'project' as const, chatTabs: [] }],
    };
    assert.equal(sendTargetOf(state), null);
  });
});

describe('web local-API unification source guards', () => {
  it('Timeline.tsx parameterizes HubDisconnected and SessionMissingNotice by ideLabel without hardcoded Antigravity Hub copy', () => {
    const src = readWeb('components/Timeline.tsx');
    assert.match(src, /isLocalApiIde\(selectedIde\)/);
    assert.doesNotMatch(src, /Antigravity Hub/);
    assert.doesNotMatch(src, /打开 Antigravity/);
    assert.match(src, /function HubDisconnected\(\{\s*ideLabel/);
    assert.match(src, /function SessionMissingNotice\(\{[\s\S]*?ideLabel/);
    assert.match(src, /<SessionMissingNotice[\s\S]*?ideLabel=\{ideSubject\(selectedIde,\s*state\?\.host\)\}/);
  });

  it('SessionList.tsx hides + for antigravity hub:ws:* and grok-build hub while keeping + on grok-build hub:ws:*', () => {
    const src = readWeb('components/SessionList.tsx');
    assert.match(src, /!\(selectedIde === 'antigravity' && g\.windowId\.startsWith\('hub:ws:'\)\)/);
    assert.match(src, /!\(selectedIde === 'grok-build' && g\.windowId === 'hub'\)/);
    assert.doesNotMatch(src, /isLocalApiIde\(selectedIde\)\s*&&\s*g\.windowId\.startsWith\('hub:ws:'\)/);
  });

  it('Composer, TargetBar, ToolGroup, useWindowOrder, and CommandPalette route via isLocalApiIde', () => {
    const composer = readWeb('components/Composer.tsx');
    assert.match(composer, /const isHub = isLocalApiIde\(selectedIde\);/);
    assert.doesNotMatch(composer, /selectedIde === 'antigravity'/);

    const targetBar = readWeb('components/TargetBar.tsx');
    assert.match(targetBar, /isLocalApiIde\(selectedIde\) && state\?\.connected === false/);
    assert.doesNotMatch(targetBar, /selectedIde === 'antigravity'/);

    const toolGroup = readWeb('components/ToolGroup.tsx');
    assert.match(toolGroup, /const folded = ide === 'cursor' \|\| isLocalApiIde\(ide\);/);
    assert.doesNotMatch(toolGroup, /ide === 'antigravity'/);

    const windowOrder = readWeb('lib/useWindowOrder.ts');
    assert.match(windowOrder, /useWindowOrder\(agentId: string \| undefined, ide: IdeKind/);
    assert.match(windowOrder, /isLocalApiIde\(ide\)/);
    assert.doesNotMatch(windowOrder, /ide === 'antigravity'/);

    const palette = readWeb('components/CommandPalette.tsx');
    assert.match(palette, /setModelOptions\(null\)/);
    assert.match(palette, /!isLocalApiIde\(selectedIde\)/);
    assert.match(palette, /state\?\.model\?\.currentId/);
    assert.doesNotMatch(palette, /selectedIde === 'antigravity'/);
    assert.doesNotMatch(palette, /selectedIde !== 'antigravity'/);
  });
});
