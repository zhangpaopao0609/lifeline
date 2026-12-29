import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { IDE_KINDS, IDE_LABELS } from '../packages/protocol/src/index.js';
import { ideSubject, ideTitle } from '../packages/web/src/lib/ide-label.ts';

describe('ideTitle', () => {
  it('adds nothing for the standalone IDE (the product name is the truth)', () => {
    assert.equal(ideTitle('codebuddy', 'ide'), 'CodeBuddy');
  });

  // The whole point of the label: a plugin-only machine must not tell the user to open CodeBuddy.
  it('names the VSCode plugin host', () => {
    assert.equal(ideTitle('codebuddy', 'vscode'), 'CodeBuddy · VS Code 插件');
  });

  it('never guesses when the host is unknown (old agent / never connected)', () => {
    assert.equal(ideTitle('codebuddy', undefined), 'CodeBuddy');
  });

  it('leaves non-codebuddy slots alone (no plugin host exists for grok-build)', () => {
    assert.equal(ideTitle('grok-build', 'vscode'), 'Grok Build');
    assert.equal(ideTitle('grok-build', undefined), 'Grok Build');
  });

  // Slot = host: the split slot's label already names the app, so it must not read
  // "VS Code · VS Code 插件".
  it('does not repeat the app name for the vscode slot', () => {
    assert.equal(ideTitle('vscode', 'vscode'), 'VS Code');
    assert.equal(ideTitle('vscode', undefined), 'VS Code');
  });

  it('labels the hub and cursor slots without inventing a host', () => {
    assert.deepEqual(IDE_KINDS, ['grok-build', 'cursor', 'codebuddy', 'codebuddy-insiders', 'vscode', 'antigravity']);
    assert.equal(IDE_LABELS.cursor, 'Cursor');
    assert.equal(ideTitle('cursor', undefined), 'Cursor');
    assert.equal(ideTitle('cursor', 'vscode'), 'Cursor');
    assert.equal(ideTitle('antigravity', undefined), 'Antigravity Hub');
  });
});

describe('ideSubject', () => {
  it('names the app the status sentence would quit / reopen', () => {
    assert.equal(ideSubject('codebuddy', 'ide'), 'CodeBuddy');
    assert.equal(ideSubject('codebuddy', 'vscode'), 'VS Code');
    assert.equal(ideSubject('codebuddy', undefined), 'CodeBuddy');
    assert.equal(ideSubject('cursor', undefined), 'Cursor');
    assert.equal(ideSubject('grok-build', undefined), 'Grok Build');
    assert.equal(ideSubject('antigravity', undefined), 'Antigravity Hub');
  });

  it('produces copy that names the right app', () => {
    // Mirrors cdp-issue-copy's skipped-not-running string.
    const text = `${ideSubject('codebuddy', 'vscode')} 没在运行，打开它即可`;
    assert.equal(text, 'VS Code 没在运行，打开它即可');
  });
});
