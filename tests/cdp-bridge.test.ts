import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  isAgentsDashboardPage,
  isCodeBuddyAgentsManagerPage,
  isCursorAgentsWindow,
  isProjectWindowPage,
  isRaiseMatched,
  pickWorkbenchTarget,
  raiseWindowAppleScript,
  raiseWindowCommand,
} from '../packages/agent/src/cdp/bridge.js';

const workbench = 'vscode-file://vscode-app/Applications/CodeBuddy CN.app/Contents/Resources/app/out/vs/code/electron-browser/workbench/workbench.html';
const agentManager = 'vscode-file://vscode-app/Applications/CodeBuddy CN.app/Contents/Resources/app/out/vs/code/electron-browser/workbench/agentManager.html';

describe('pickWorkbenchTarget', () => {
  it('prefers a workspace page over Cursor Agents when reconnecting without an id', () => {
    const target = pickWorkbenchTarget([
      { id: 'agents', type: 'page', title: 'Cursor Agents', url: workbench, webSocketDebuggerUrl: 'ws://agents' },
      { id: 'ws', type: 'page', title: 'demo-repo', url: workbench, webSocketDebuggerUrl: 'ws://ws' },
    ]);
    assert.equal(target?.id, 'ws');
  });

  it('prefers a workspace page over agentManager.html when reconnecting without an id', () => {
    const target = pickWorkbenchTarget([
      { id: 'agents', type: 'page', title: 'Agent Manager', url: agentManager, webSocketDebuggerUrl: 'ws://agents' },
      { id: 'ws', type: 'page', title: 'demo-repo', url: workbench, webSocketDebuggerUrl: 'ws://ws' },
    ]);
    assert.equal(target?.id, 'ws');
  });

  it('keeps an explicit preferred target even if it is agentManager.html', () => {
    const target = pickWorkbenchTarget(
      [
        { id: 'agents', type: 'page', title: 'Agent Manager', url: agentManager, webSocketDebuggerUrl: 'ws://agents' },
        { id: 'ws', type: 'page', title: 'demo-repo', url: workbench, webSocketDebuggerUrl: 'ws://ws' },
      ],
      'agents',
    );
    assert.equal(target?.id, 'agents');
  });

  it('skips untitled vscode-file:// pages when a named workspace exists', () => {
    const target = pickWorkbenchTarget([
      {
        id: 'raw',
        type: 'page',
        title: workbench,
        url: workbench,
        webSocketDebuggerUrl: 'ws://raw',
      },
      { id: 'ws', type: 'page', title: 'demo-repo', url: workbench, webSocketDebuggerUrl: 'ws://ws' },
    ]);
    assert.equal(target?.id, 'ws');
  });
});

describe('isProjectWindowPage', () => {
  const page = (title: string, url = workbench) => ({ id: title || 'x', type: 'page', title, url });

  it('treats the Cursor Agents dashboard as not-a-window (any casing)', () => {
    assert.equal(isAgentsDashboardPage(page('Cursor Agents')), true);
    assert.equal(isCursorAgentsWindow(page('Cursor Agents')), true);
    assert.equal(isCodeBuddyAgentsManagerPage(page('Cursor Agents')), false);
    assert.equal(isProjectWindowPage(page('Cursor Agents')), false);
    assert.equal(isProjectWindowPage(page('  cursor agents  ')), false);
  });

  it('treats CodeBuddy agentManager.html as not-a-window even when untitled or in different casing', () => {
    assert.equal(isAgentsDashboardPage(page(agentManager, agentManager)), true);
    assert.equal(isCodeBuddyAgentsManagerPage(page(agentManager, agentManager)), true);
    assert.equal(isCursorAgentsWindow(page(agentManager, agentManager)), false);
    assert.equal(isAgentsDashboardPage(page('Agent Manager', agentManager.replace('agentManager', 'AgentManager'))), true);
    assert.equal(isProjectWindowPage(page(agentManager, agentManager)), false);
    // A project window in the same app is still a window
    assert.equal(isProjectWindowPage(page('demo-repo', workbench)), true);
  });

  it('keeps real project windows and drops non-workbench pages', () => {
    assert.equal(isProjectWindowPage(page('demo-repo')), true);
    assert.equal(isProjectWindowPage(page('demo-repo', 'file:///tmp/index.html')), false);
    assert.equal(
      isProjectWindowPage({ id: 'w', type: 'webview', title: 'demo-repo', url: workbench }),
      false,
    );
  });
});

describe('raiseWindowAppleScript', () => {
  it('activates the requested app and never mentions unrelated apps', () => {
    const script = raiseWindowAppleScript('demo-repo', ['Visual Studio Code']);
    assert.match(script, /tell application "Visual Studio Code" to activate/);
    assert.match(script, /tell process "Visual Studio Code"/);
    assert.equal(/CodeBuddy/.test(script), false);
  });

  it('raises CodeBuddy without invoking unrelated apps', () => {
    const script = raiseWindowAppleScript('demo-repo', ['CodeBuddy CN', 'CodeBuddy']);
    assert.match(script, /"CodeBuddy CN"/);
    assert.match(script, /"CodeBuddy"/);
    assert.equal(/"Visual Studio Code"/.test(script), false);
  });
});

// Platform dispatch is a pure function so the win32 branch can be tested on macOS (otherwise the only conclusion is "never reached")
describe('raiseWindowCommand', () => {
  it('uses osascript with the AppleScript on darwin (equivalent to the old inline call)', () => {
    const cmd = raiseWindowCommand('darwin', 'demo-repo', ['CodeBuddy CN']);
    assert.ok(cmd);
    assert.equal(cmd.cmd, 'osascript');
    // One line pins argument count, argument positions, and equivalence with the old inline call
    assert.deepEqual(cmd.args, ['-e', raiseWindowAppleScript('demo-repo', ['CodeBuddy CN'])]);
  });

  it('uses PowerShell AppActivate on win32', () => {
    const cmd = raiseWindowCommand('win32', 'lifeline - CodeBuddy', ['CodeBuddy']);
    assert.ok(cmd);
    assert.equal(cmd.cmd, 'powershell.exe');
    const script = cmd.args[cmd.args.length - 1]!;
    assert.match(script, /WScript\.Shell/);
    assert.match(script, /AppActivate\('lifeline - CodeBuddy'\)/);
  });

  // Unescaped single quotes in the title are a PowerShell syntax error
  it('escapes single quotes for the PowerShell string literal', () => {
    const cmd = raiseWindowCommand('win32', 'it\'s a window', []);
    assert.ok(cmd);
    assert.match(cmd.args[cmd.args.length - 1]!, /AppActivate\('it''s a window'\)/);
  });

  it('does nothing on unsupported platforms, with an empty title, or with no appNames on darwin', () => {
    assert.equal(raiseWindowCommand('linux', 'x', []), null);
    assert.equal(raiseWindowCommand('win32', '', []), null);
    assert.equal(raiseWindowCommand('darwin', '', []), null);
    assert.equal(raiseWindowCommand('darwin', 'demo-repo', []), null);
  });
});

// The two platforms' "matched" criteria are completely different and easy to get wrong — pin them separately
describe('isRaiseMatched', () => {
  it('reads the osascript literal on darwin', () => {
    assert.equal(isRaiseMatched('darwin', 'matched\r\n'), true);
    assert.equal(isRaiseMatched('darwin', 'no-match\r\n'), false);
    // Windows True does not count as a match on macOS
    assert.equal(isRaiseMatched('darwin', 'True'), false);
  });

  it('reads the AppActivate boolean on win32', () => {
    assert.equal(isRaiseMatched('win32', 'True\r\n'), true);
    assert.equal(isRaiseMatched('win32', 'true'), true);
    assert.equal(isRaiseMatched('win32', 'False\r\n'), false);
    assert.equal(isRaiseMatched('win32', ''), false);
  });
});
