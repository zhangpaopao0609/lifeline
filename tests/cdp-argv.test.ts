import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { canControlIde } from '../packages/agent/src/live-ides.js';
import {
  codeBuddyArgvCandidates,
  cursorArgvPath,
  ensureCodeBuddyCdpArgv,
  ensureCursorCdpArgv,
  isVscodeArgvPath,
  removeCodeBuddyCdpArgv,
  removeCursorCdpArgv,
  resolveCodeBuddyArgvPath,
  resolveCodeBuddyArgvPaths,
} from '../packages/cli/src/cdp-argv-file.js';
import { applyCursorCdpArgv, cdpNotReachable, cdpSummary } from '../packages/cli/src/cdp-argv-state.js';
import {
  ensureRemoteDebuggingPortInText,
  hasRemoteDebuggingPort,
  removeManagedRemoteDebuggingPort,
  setManagedRemoteDebuggingPort,
} from '../packages/cli/src/cdp-argv.js';

// Platform-specific argv path: the win32 value was measured from Electron's userDataDir (`%APPDATA%\Cursor`),
// **not** `~/.config`. `platform` / `env` are injectable, so the win32 branch can be tested on macOS.
describe('argv paths per platform', () => {
  const ENV = { APPDATA: 'C:\\u\\AppData\\Roaming' };

  it('points win32 Cursor at the Electron userDataDir', () => {
    assert.equal(cursorArgvPath('C:\\u', 'win32', ENV), 'C:\\u\\AppData\\Roaming\\Cursor\\argv.json');
  });

  it('keeps darwin on ~/.cursor and linux on ~/.config', () => {
    assert.equal(cursorArgvPath('/Users/x', 'darwin', ENV), join('/Users/x', '.cursor', 'argv.json'));
    assert.equal(cursorArgvPath('/home/x', 'linux', ENV), join('/home/x', '.config', 'Cursor', 'argv.json'));
  });

  it('lists the native ~/.<dataFolderName> argv first, CN before the other channels', () => {
    // Measured 2026-11-13: `out/main.js` reads
    // `join(homedir(), product.dataFolderName, 'argv.json')`, NOT the Electron
    // userDataDir. `.codebuddycn` = CN, `.codebuddy` = intl,
    // `.codebuddycn-insiders` = the Insiders channel.
    const win = codeBuddyArgvCandidates('C:\\u', 'win32', ENV);
    // win32 keeps %APPDATA%\<product> first (that is the measured Windows path).
    assert.equal(win[0], 'C:\\u\\AppData\\Roaming\\CodeBuddy CN\\argv.json');
    assert.equal(win[1], 'C:\\u\\AppData\\Roaming\\CodeBuddy\\argv.json');
    assert.equal(win[2], 'C:\\u\\AppData\\Roaming\\CodeBuddy CN Insiders\\argv.json');
    // The POSIX `<home>/.<dataFolderName>` shape follows for uninstall (win32 paths use backslashes).
    assert.equal(win.includes('C:\\u\\.codebuddycn\\argv.json'), true);
    assert.equal(
      win.some(p => p.split(/[\\/]/).includes('.config')),
      true,
      'Linux 候选仍应在列表里，只是排后面',
    );
  });

  it('lists the VSCode argv (plugin host) right after the current platform CodeBuddy entries when included', () => {
    // ⚠️ VSCode reads argv.json from ~/.vscode on ALL platforms — not userDataDir
    // like Cursor / CodeBuddy (measured on macOS 2026-11-03).
    const win = codeBuddyArgvCandidates('C:\\u', 'win32', ENV, { includeVscode: true });
    // Inserted after tier 0 — the three channels' native paths for this platform.
    assert.equal(win[3], join('C:\\u', '.vscode', 'argv.json'));

    const darwin = codeBuddyArgvCandidates('/Users/x', 'darwin', ENV, { includeVscode: true });
    assert.equal(darwin[3], join('/Users/x', '.vscode', 'argv.json'));
  });

  // ~/.vscode exists on every machine where VSCode ever ran, plugin or not —
  // the resolve path must not treat it as a CodeBuddy install without the gate.
  it('resolveCodeBuddyArgvPath only considers ~/.vscode when the plugin gate is on', () => {
    const home = '/tmp/fake-home';
    const exists = (p: string) => p === join(home, '.vscode');
    assert.equal(resolveCodeBuddyArgvPath(exists, home, { includeVscode: false }), null);
    assert.equal(
      resolveCodeBuddyArgvPath(exists, home, { includeVscode: true }),
      join(home, '.vscode', 'argv.json'),
    );
  });

  it('never puts a %APPDATA% path first on darwin or linux', () => {
    for (const platform of ['darwin', 'linux'] as const) {
      const list = codeBuddyArgvCandidates('/u', platform, ENV);
      assert.equal(list[0]?.includes('AppData'), false, `${platform} 的首选不该是 Windows 路径`);
    }
  });

  // The Hub is driven over its local HTTPS API and has no argv.json. There is no
  // antigravity ensure/remove path in the CLI — this invariant keeps it that way:
  // every candidate the Cursor / CodeBuddy writers can touch must stay outside
  // the Hub's ~/.gemini/antigravity tree (and outside any Antigravity directory).
  it('never targets the Antigravity Hub directory on any platform', () => {
    for (const platform of ['darwin', 'linux', 'win32'] as const) {
      const paths = [
        cursorArgvPath('/Users/x', platform, ENV),
        ...codeBuddyArgvCandidates('/Users/x', platform, ENV, { includeVscode: true }),
      ];
      for (const path of paths) {
        assert.equal(/\.gemini|antigravity/i.test(path), false, `${platform}: ${path}`);
      }
    }
  });
});

const SAMPLE = `// header
{
\t"enable-crash-reporter": true,
\t"crash-reporter-id": "abc-123"
}
`;

describe('ensureRemoteDebuggingPortInText', () => {
  it('inserts the key before the closing brace and keeps comments', () => {
    const { text, changed } = ensureRemoteDebuggingPortInText(SAMPLE);
    assert.equal(changed, true);
    assert.match(text, /Lifeline CDP/);
    assert.match(text, /"remote-debugging-port": 9222/);
    assert.match(text, /"crash-reporter-id": "abc-123",/);
    assert.match(text, /\/\/ header/);
  });

  it('is a no-op when the key already exists', () => {
    const once = ensureRemoteDebuggingPortInText(SAMPLE).text;
    const twice = ensureRemoteDebuggingPortInText(once);
    assert.equal(twice.changed, false);
    assert.equal(twice.text, once);
  });

  it('can write the string form VSCode requires', () => {
    const { text, changed } = ensureRemoteDebuggingPortInText(SAMPLE, 0, 'string');
    assert.equal(changed, true);
    assert.match(text, /"remote-debugging-port": "0"/);
    assert.doesNotMatch(text, /"remote-debugging-port": 0\b/);
    // Idempotent: the same call on its own output changes nothing.
    const again = ensureRemoteDebuggingPortInText(text, 0, 'string');
    assert.equal(again.changed, false);
  });

  it('inserts 9223 when that port is requested', () => {
    const { text, changed } = ensureRemoteDebuggingPortInText(SAMPLE, 9223);
    assert.equal(changed, true);
    assert.match(text, /"remote-debugging-port": 9223/);
    assert.doesNotMatch(text, /"remote-debugging-port": 9222/);
  });
});

const MARKED_9222 = `{
\t"enable-crash-reporter": true,
\t// Lifeline CDP
\t"remote-debugging-port": 9222
}
`;

const AGENTREMOTE_9222 = `{
\t"enable-crash-reporter": true,
\t// AgentRemote CDP
\t"remote-debugging-port": 9222
}
`;

const MARKED_0 = `{
\t"enable-crash-reporter": true,
\t// Lifeline CDP
\t"remote-debugging-port": 0
}
`;

const UNMARKED = `{
\t"enable-crash-reporter": true,
\t"remote-debugging-port": 9222
}
`;

describe('setManagedRemoteDebuggingPort', () => {
  it('rewrites a Lifeline-marked 9222 to 0 and leaves the rest of the file', () => {
    const { text, changed, unmanaged } = setManagedRemoteDebuggingPort(MARKED_9222, 0);
    assert.equal(changed, true);
    assert.equal(unmanaged, undefined);
    assert.equal(text, MARKED_0);
  });

  it('rewrites an AgentRemote-marked 9222 to 0', () => {
    const { text, changed, unmanaged } = setManagedRemoteDebuggingPort(AGENTREMOTE_9222, 0);
    assert.equal(changed, true);
    assert.equal(unmanaged, undefined);
    assert.match(text, /"remote-debugging-port": 0/);
    assert.doesNotMatch(text, /"remote-debugging-port": 9222/);
    assert.match(text, /Lifeline CDP/);
    assert.doesNotMatch(text, /AgentRemote CDP/);
  });

  it('rewrites the numeric form into the string form when asked (VSCode)', () => {
    const { text, changed, unmanaged } = setManagedRemoteDebuggingPort(MARKED_0, 0, 'string');
    assert.equal(changed, true, '同值但形态不对也算改动');
    assert.equal(unmanaged, undefined);
    assert.match(text, /"remote-debugging-port": "0"/);
    // Same form again: no further change.
    assert.equal(setManagedRemoteDebuggingPort(text, 0, 'string').changed, false);
  });

  it('is a no-op when the marked port is already 0', () => {
    const { text, changed } = setManagedRemoteDebuggingPort(MARKED_0, 0);
    assert.equal(changed, false);
    assert.equal(text, MARKED_0);
  });

  it('does not change a single byte of an unmarked remote-debugging-port', () => {
    const { text, changed, unmanaged } = setManagedRemoteDebuggingPort(UNMARKED, 0);
    assert.equal(changed, false);
    assert.equal(unmanaged, true);
    assert.equal(text, UNMARKED);
  });

  it('inserts 0 when the key is missing', () => {
    const { text, changed } = setManagedRemoteDebuggingPort(SAMPLE, 0);
    assert.equal(changed, true);
    assert.match(text, /Lifeline CDP/);
    assert.match(text, /"remote-debugging-port": 0/);
    assert.doesNotMatch(text, /"remote-debugging-port": 9222/);
    assert.match(text, /\/\/ header/);
  });
});

// The path the app reads (measured 2026-11-13), and the legacy userDataDir copy
// an earlier release wrote.
const CN_ARGV = join(homedir(), '.codebuddycn', 'argv.json');
const CN_LEGACY_ARGV = join(homedir(), 'Library', 'Application Support', 'CodeBuddy CN', 'argv.json');
const INTL_ARGV = join(homedir(), '.codebuddy', 'argv.json');
const INSIDERS_ARGV = join(homedir(), '.codebuddycn-insiders', 'argv.json');

describe('resolveCodeBuddyArgvPath', () => {
  it('picks the CodeBuddy CN argv path when that product is present', () => {
    const path = resolveCodeBuddyArgvPath(p => p === CN_ARGV || p === dirname(CN_ARGV));
    assert.equal(path, CN_ARGV);
  });

  it('prefers the native path over a stale legacy userDataDir copy', () => {
    const path = resolveCodeBuddyArgvPath(p => p === CN_ARGV || p === dirname(CN_ARGV)
      || p === CN_LEGACY_ARGV || p === dirname(CN_LEGACY_ARGV));
    assert.equal(path, CN_ARGV);
  });

  it('still resolves a machine that only has the legacy userDataDir copy', () => {
    const path = resolveCodeBuddyArgvPath(p => p === CN_LEGACY_ARGV || p === dirname(CN_LEGACY_ARGV));
    assert.equal(path, CN_LEGACY_ARGV);
  });

  it('falls back to CodeBuddy when CN is not installed', () => {
    const path = resolveCodeBuddyArgvPath(p => p === INTL_ARGV || p === dirname(INTL_ARGV));
    assert.equal(path, INTL_ARGV);
  });

  it('resolves the Insiders channel too', () => {
    const path = resolveCodeBuddyArgvPath(p => p === INSIDERS_ARGV || p === dirname(INSIDERS_ARGV));
    assert.equal(path, INSIDERS_ARGV);
  });

  it('returns null when neither product is installed', () => {
    assert.equal(resolveCodeBuddyArgvPath(() => false), null);
  });
});

describe('removeManagedRemoteDebuggingPort', () => {
  it('removes the marker and key, leaving other fields', () => {
    const added = ensureRemoteDebuggingPortInText(SAMPLE).text;
    const { text, changed } = removeManagedRemoteDebuggingPort(added);
    assert.equal(changed, true);
    assert.equal(hasRemoteDebuggingPort(text), false);
    assert.equal(text.includes('Lifeline CDP'), false);
    assert.match(text, /"crash-reporter-id": "abc-123"/);
    assert.doesNotMatch(text, /"crash-reporter-id": "abc-123",\s*\}/);
  });
});

const USER_OWNED_ARGV = `{
\t"remote-debugging-port": 9223
}
`;

describe('removeCursorCdpArgv (uninstall retention)', () => {
  let home = '';

  afterEach(() => {
    if (home) {
      rmSync(home, { recursive: true, force: true });
      home = '';
    }
  });

  it('strips managed remote-debugging-port from legacy Cursor argv.json for uninstall', () => {
    home = mkdtempSync(join(tmpdir(), 'cursor-argv-'));
    const env: NodeJS.ProcessEnv = { APPDATA: join(home, 'AppData', 'Roaming') };

    const argv = cursorArgvPath(home, process.platform, env);
    mkdirSync(dirname(argv), { recursive: true });
    writeFileSync(argv, MARKED_0);

    assert.equal(removeCursorCdpArgv(home, process.platform, env), true);
    const after = readFileSync(argv, 'utf-8');
    assert.equal(after.includes('Lifeline CDP'), false);
    assert.doesNotMatch(after, /"remote-debugging-port"/);
    assert.match(after, /"enable-crash-reporter": true/);
  });

  it('returns false when no legacy Cursor argv.json exists', () => {
    home = mkdtempSync(join(tmpdir(), 'cursor-argv-'));
    const env: NodeJS.ProcessEnv = { APPDATA: join(home, 'AppData', 'Roaming') };

    assert.equal(removeCursorCdpArgv(home, process.platform, env), false);
  });

  it('exports Cursor CDP write and probe helpers', () => {
    assert.equal(typeof ensureCursorCdpArgv, 'function');
    assert.equal(typeof applyCursorCdpArgv, 'function');
    assert.equal(typeof cdpNotReachable, 'function');
  });
});

describe('applyCursorCdpArgv', () => {
  const BASE_CONFIG = {
    serverUrl: 'https://lifeline.example',
    agentToken: 'tok',
    cdpUrl: 'http://127.0.0.1:9222',
    pollIntervalMs: 500,
    debounceMs: 300,
  };

  it('skips without calling ensure when legacy Cursor is absent', () => {
    let called = false;
    const result = applyCursorCdpArgv(BASE_CONFIG, {
      isLegacyPresent: () => false,
      ensure: () => {
        called = true;
        return 'created';
      },
    });
    assert.equal(called, false);
    assert.equal(result.state, 'skipped');
    assert.equal(result.config, BASE_CONFIG);
    assert.equal(result.config.managedCdpArgv, undefined);
  });

  it('sets managedCdpArgv when legacy Cursor is present and ensure writes', () => {
    const added = applyCursorCdpArgv(BASE_CONFIG, {
      isLegacyPresent: () => true,
      ensure: () => 'added',
    });
    assert.equal(added.state, 'wrote');
    assert.equal(added.config.managedCdpArgv, true);

    const created = applyCursorCdpArgv(BASE_CONFIG, {
      isLegacyPresent: () => true,
      ensure: () => 'created',
    });
    assert.equal(created.state, 'wrote');
    assert.equal(created.config.managedCdpArgv, true);
  });

  it('preserves managedCdpArgv when legacy Cursor is present and ensure returns already', () => {
    const unset = applyCursorCdpArgv(BASE_CONFIG, {
      isLegacyPresent: () => true,
      ensure: () => 'already',
    });
    assert.equal(unset.state, 'already');
    assert.equal(unset.config.managedCdpArgv, false);

    const managed = applyCursorCdpArgv(
      { ...BASE_CONFIG, managedCdpArgv: true },
      { isLegacyPresent: () => true, ensure: () => 'already' },
    );
    assert.equal(managed.state, 'already');
    assert.equal(managed.config.managedCdpArgv, true);
  });
});

describe('removeCodeBuddyCdpArgv', () => {
  let home: string;

  afterEach(() => {
    if (home)
      rmSync(home, { recursive: true, force: true });
  });

  it('leaves a user-owned remote-debugging-port when the Lifeline marker is absent', () => {
    home = mkdtempSync(join(tmpdir(), 'cb-argv-'));
    const cn = join(home, '.codebuddycn', 'argv.json');
    mkdirSync(dirname(cn), { recursive: true });
    writeFileSync(cn, USER_OWNED_ARGV);

    assert.equal(removeCodeBuddyCdpArgv(home), false);
    assert.equal(readFileSync(cn, 'utf-8'), USER_OWNED_ARGV);
  });

  it('strips only the marked candidate when the other is user-owned', () => {
    home = mkdtempSync(join(tmpdir(), 'cb-argv-'));
    const cn = join(home, 'Library', 'Application Support', 'CodeBuddy CN', 'argv.json');
    const intl = join(home, 'Library', 'Application Support', 'CodeBuddy', 'argv.json');
    mkdirSync(dirname(cn), { recursive: true });
    mkdirSync(dirname(intl), { recursive: true });
    writeFileSync(cn, ensureRemoteDebuggingPortInText(SAMPLE, 9223).text);
    writeFileSync(intl, USER_OWNED_ARGV);

    assert.equal(removeCodeBuddyCdpArgv(home), true);
    assert.equal(readFileSync(cn, 'utf-8').includes('Lifeline CDP'), false);
    assert.doesNotMatch(readFileSync(cn, 'utf-8'), /"remote-debugging-port"/);
    assert.equal(readFileSync(intl, 'utf-8'), USER_OWNED_ARGV);
  });
});

describe('isVscodeArgvPath', () => {
  it('matches ~/.vscode/argv.json on both separators, and nothing else', () => {
    assert.equal(isVscodeArgvPath('/Users/x/.vscode/argv.json'), true);
    assert.equal(isVscodeArgvPath('C:\\Users\\x\\.vscode\\argv.json'), true);
    assert.equal(isVscodeArgvPath('/Users/x/Library/Application Support/CodeBuddy CN/argv.json'), false);
    assert.equal(isVscodeArgvPath('/Users/x/.cursor/argv.json'), false);
  });
});

describe('cdpSummary', () => {
  // The note branches on `canControlIde()` (Linux = content source only) and on
  // which argv.json we wrote. Telling a user "a manual restart is pointless" is
  // backwards — VSCode **and** every CodeBuddy channel read `remote-debugging-port`
  // (measured 2026-11-13; the number form is the part that is dropped).
  const VSCODE_ARGV = '/Users/x/.vscode/argv.json';
  const IDE_ARGV = '/Users/x/.codebuddycn/argv.json';

  it('never tells a VSCode user that a manual restart is pointless', () => {
    const s = cdpSummary('skipped', 'wrote', { codebuddyPaths: [VSCODE_ARGV] });
    assert.equal(s.value, 'CodeBuddy');
    if (!canControlIde()) {
      assert.deepEqual(s.notes, ['This machine only reads session data (Linux); the debug port is not used here.']);
      return;
    }
    assert.equal(s.notes.some(n => n.includes('Do NOT restart')), false);
    assert.equal(s.notes.some(n => n.includes('VS Code')), true);
  });

  it('tells the standalone-IDE user the port was written and is read at startup', () => {
    const s = cdpSummary('skipped', 'wrote', { codebuddyPaths: [IDE_ARGV] });
    assert.equal(s.value, 'CodeBuddy');
    assert.equal(s.value.includes('Cursor'), false);
    if (!canControlIde())
      return;
    // CodeBuddy applies argv.json at startup (measured), so the copy must NOT claim
    // a manual restart is pointless — that was true only for the wrong file path.
    assert.equal(s.notes.some(n => n.includes('Do NOT restart')), false);
    assert.equal(s.notes.some(n => n.includes('Cursor')), false);
    assert.equal(s.notes.some(n => n.includes(IDE_ARGV)), true);
    assert.equal(s.notes.some(n => n.includes('reads it at startup')), true);
  });

  it('includes Cursor only when legacy Cursor is not skipped', () => {
    const s = cdpSummary('wrote', 'skipped');
    assert.equal(s.value, 'Cursor');
    if (!canControlIde())
      return;
    assert.equal(s.notes.some(n => n.includes('Do NOT restart Cursor by hand')), true);

    const both = cdpSummary('wrote', 'wrote', { codebuddyPaths: [IDE_ARGV] });
    assert.equal(both.value, 'Cursor · CodeBuddy');
  });

  it('reports no CodeBuddy / VS Code install found when skipped', () => {
    const s = cdpSummary('skipped', 'skipped');
    assert.equal(s.value, 'no CodeBuddy / VS Code install found');
    if (canControlIde())
      assert.deepEqual(s.notes, []);
  });

  it('says nothing when nothing was written', () => {
    const s = cdpSummary('skipped', 'already', { codebuddyPaths: [IDE_ARGV] });
    assert.equal(s.value, 'CodeBuddy');
    if (!canControlIde())
      return;
    assert.deepEqual(s.notes, []);
  });
});

describe('resolveCodeBuddyArgvPaths (P3: one file per host)', () => {
  const VSCODE_ARGV = join(homedir(), '.vscode', 'argv.json');

  // Dual install: both products' dirs exist. Before this, only the first one was
  // ever written, so a VSCode the user started themselves never had a port.
  it('returns every installed host, CodeBuddy first', () => {
    const paths = resolveCodeBuddyArgvPaths(
      p => p === CN_ARGV || p === dirname(CN_ARGV) || p === VSCODE_ARGV || p === dirname(VSCODE_ARGV),
      undefined,
      { includeVscode: true },
    );
    assert.equal(paths.length, 2);
    assert.equal(paths.includes(CN_ARGV), true);
    assert.equal(paths.includes(VSCODE_ARGV), true);
  });

  it('never includes ~/.vscode when the plugin gate is off', () => {
    const paths = resolveCodeBuddyArgvPaths(
      p => p === CN_ARGV || p === dirname(CN_ARGV) || p === VSCODE_ARGV || p === dirname(VSCODE_ARGV),
      undefined,
      { includeVscode: false },
    );
    assert.deepEqual(paths, [CN_ARGV]);
  });

  // A machine with CN + Insiders + VSCode has three files to manage. The legacy
  // userDataDir copy of an installed channel must NOT add a fourth: writing both
  // copies would leave one of them stale.
  it('manages one file per channel, skipping the legacy path when the native one exists', () => {
    const installed = new Set([
      CN_ARGV,
      dirname(CN_ARGV),
      INSIDERS_ARGV,
      dirname(INSIDERS_ARGV),
      CN_LEGACY_ARGV,
      dirname(CN_LEGACY_ARGV),
      VSCODE_ARGV,
      dirname(VSCODE_ARGV),
    ]);
    const paths = resolveCodeBuddyArgvPaths(p => installed.has(p), undefined, { includeVscode: true });
    assert.deepEqual(paths.sort(), [CN_ARGV, INSIDERS_ARGV, VSCODE_ARGV].sort());
  });
});

describe('ensureCodeBuddyCdpArgv (P3: writes both hosts)', () => {
  let home: string;

  afterEach(() => {
    if (home)
      rmSync(home, { recursive: true, force: true });
  });

  it('writes the port into the standalone IDE AND the VSCode host', () => {
    home = mkdtempSync(join(tmpdir(), 'cb-argv-'));
    // The native `<home>/.<dataFolderName>` layout the app actually reads (measured
    // 2026-11-13). The legacy `~/Library/Application Support/...` path is still a
    // candidate for uninstall, but must not be preferred over this one.
    const cn = join(home, '.codebuddycn', 'argv.json');
    const vscode = join(home, '.vscode', 'argv.json');
    mkdirSync(dirname(cn), { recursive: true });
    mkdirSync(dirname(vscode), { recursive: true });
    writeFileSync(cn, '{\n}\n');

    const outcome = ensureCodeBuddyCdpArgv(0, { includeVscode: true, home });
    // Order depends on which platform layout exists; membership is what matters.
    assert.deepEqual([...outcome.paths].sort(), [cn, vscode].sort());
    assert.deepEqual([...outcome.written].sort(), [cn, vscode].sort());
    assert.equal(outcome.state, 'created');
    // **Both** need the string form: CodeBuddy's `out/main.js` applies the switch
    // only for `typeof value === 'string'`; a JSON number is dropped silently
    // (measured 2026-11-13 on CodeBuddy CN 1.106.1 and CN Insiders 1.122.1 — with
    // `9666` no port and no DevToolsActivePort appeared, with `"9666"` both did).
    assert.match(readFileSync(cn, 'utf-8'), /"remote-debugging-port": "0"/);
    assert.match(readFileSync(vscode, 'utf-8'), /"remote-debugging-port": "0"/);
  });

  // Every release before this fix wrote the numeric form (and, for CodeBuddy, to
  // the wrong file). Both halves must be repaired in place by the next
  // `lifeline start`.
  it('repairs a numeric remote-debugging-port already written into the CodeBuddy argv', () => {
    home = mkdtempSync(join(tmpdir(), 'cb-argv-'));
    const cn = join(home, '.codebuddycn', 'argv.json');
    mkdirSync(dirname(cn), { recursive: true });
    writeFileSync(cn, '{\n\t// Lifeline CDP\n\t"remote-debugging-port": 9223\n}\n');

    const outcome = ensureCodeBuddyCdpArgv(9223, { includeVscode: false, home });
    assert.deepEqual(outcome.written, [cn]);
    assert.match(readFileSync(cn, 'utf-8'), /"remote-debugging-port": "9223"/);
  });

  // Every release before this fix wrote the numeric form into ~/.vscode/argv.json,
  // where VSCode ignores it — the machine starts without a port and the agent falls
  // back to quit-and-reopen. `lifeline start` must repair that in place.
  it('repairs a numeric remote-debugging-port already written into ~/.vscode/argv.json', () => {
    home = mkdtempSync(join(tmpdir(), 'cb-argv-'));
    const vscode = join(home, '.vscode', 'argv.json');
    mkdirSync(dirname(vscode), { recursive: true });
    writeFileSync(vscode, MARKED_0);

    const outcome = ensureCodeBuddyCdpArgv(0, { includeVscode: true, home });
    assert.deepEqual(outcome.written, [vscode]);
    assert.equal(outcome.state, 'added');
    assert.match(readFileSync(vscode, 'utf-8'), /"remote-debugging-port": "0"/);

    const again = ensureCodeBuddyCdpArgv(0, { includeVscode: true, home });
    assert.deepEqual(again.written, [], '修好之后必须幂等');
    assert.equal(again.state, 'already');
  });

  it('is idempotent: a second run writes nothing', () => {
    home = mkdtempSync(join(tmpdir(), 'cb-argv-'));
    const cn = join(home, '.config', 'CodeBuddy CN', 'argv.json');
    const vscode = join(home, '.vscode', 'argv.json');
    mkdirSync(dirname(cn), { recursive: true });
    mkdirSync(dirname(vscode), { recursive: true });

    ensureCodeBuddyCdpArgv(0, { includeVscode: true, home });
    const again = ensureCodeBuddyCdpArgv(0, { includeVscode: true, home });
    assert.equal(again.state, 'already');
    assert.deepEqual(again.written, []);
    assert.deepEqual([...again.paths].sort(), [cn, vscode].sort());
  });

  // VSCode's own file may already carry a user-set key (we never re-serialize JSON,
  // and an unmarked key is left alone).
  it('leaves a user-owned remote-debugging-port in ~/.vscode/argv.json untouched', () => {
    home = mkdtempSync(join(tmpdir(), 'cb-argv-'));
    const vscode = join(home, '.vscode', 'argv.json');
    mkdirSync(dirname(vscode), { recursive: true });
    writeFileSync(vscode, USER_OWNED_ARGV);

    const outcome = ensureCodeBuddyCdpArgv(0, { includeVscode: true, home });
    assert.deepEqual(outcome.written, []);
    assert.equal(readFileSync(vscode, 'utf-8'), USER_OWNED_ARGV);
  });
});
