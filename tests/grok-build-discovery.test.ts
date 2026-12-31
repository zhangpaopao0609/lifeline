import type {
  DiscoverGrokBuildDeps,
  GrokBuildDaemon,
  GrokBuildSessionOwnerMeta,
} from '../packages/agent/src/drivers/grok-build/discovery.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  discoverGrokBuildDaemon,
  grokBuildDaemonRoot,
  grokBuildEndpointForRoot,
  grokBuildInstalled,
  resolveGrokBuildClientInstanceId,
} from '../packages/agent/src/drivers/grok-build/discovery.js';

const UNIX_HOME = '/home/alice';
const UNIX_ROOT = '/home/alice/.grok/agent-host-daemon';
const UNIX_DAEMON_JSON = `${UNIX_ROOT}/daemon.json`;
const UNIX_SOCK = `${UNIX_ROOT}/daemon.sock`;

const WIN_HOME = 'C:\\Users\\Alice';
const WIN_ROOT = 'C:\\Users\\Alice\\.grok\\agent-host-daemon';
const WIN_DAEMON_JSON = `${WIN_ROOT}\\daemon.json`;

interface DaemonJson {
  pid?: unknown;
  cursorVersion?: unknown;
  commit?: unknown;
  startTime?: unknown;
}

const VALID_DAEMON_JSON: DaemonJson = {
  pid: 58919,
  cursorVersion: '3.35.11',
  commit: '5f33098fd15d430a926ed47b4670d4ee2d1ee805',
  startTime: 'Tue Dec 22 02:37:30 2026',
};

const FAKE_DAEMON: GrokBuildDaemon = {
  pid: 58919,
  cursorVersion: '3.35.11',
  endpoint: { kind: 'unix', path: UNIX_SOCK },
  rootPath: UNIX_ROOT,
};

function expectedWinPipe(rootPath: string, sanitizedUser: string): string {
  const hash = createHash('sha256').update(rootPath.toLowerCase()).digest('hex').slice(0, 12);
  return `\\\\.\\pipe\\grok-build-desktop-${sanitizedUser}-${hash}`;
}

function unixDeps(
  daemonJsonRaw: string | null,
  overrides: Partial<DiscoverGrokBuildDeps> = {},
): DiscoverGrokBuildDeps {
  return {
    home: UNIX_HOME,
    platform: 'darwin',
    exists: p => p === UNIX_SOCK,
    readFile: (p) => {
      if (p === UNIX_DAEMON_JSON && daemonJsonRaw !== null)
        return daemonJsonRaw;
      const err = new Error(`ENOENT: ${p}`) as NodeJS.ErrnoException;
      err.code = 'ENOENT';
      throw err;
    },
    isPidAlive: () => true,
    ...overrides,
  };
}

function errno(code: string): NodeJS.ErrnoException {
  const err = new Error(code) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

describe('grokBuildDaemonRoot', () => {
  it('returns ~/.grok/agent-host-daemon on macOS and Linux', () => {
    assert.equal(grokBuildDaemonRoot('/Users/alice', 'darwin'), '/Users/alice/.grok/agent-host-daemon');
    assert.equal(grokBuildDaemonRoot('/home/alice', 'linux'), '/home/alice/.grok/agent-host-daemon');
  });

  it('returns backslash-joined path on Windows regardless of host OS', () => {
    assert.equal(grokBuildDaemonRoot(WIN_HOME, 'win32'), WIN_ROOT);
  });
});

describe('grokBuildEndpointForRoot', () => {
  it('returns unix socket endpoint on macOS and Linux', () => {
    assert.deepEqual(grokBuildEndpointForRoot(UNIX_ROOT, 'darwin'), {
      kind: 'unix',
      path: UNIX_SOCK,
    });
    assert.deepEqual(grokBuildEndpointForRoot(UNIX_ROOT, 'linux'), {
      kind: 'unix',
      path: UNIX_SOCK,
    });
  });

  it('returns Windows named pipe endpoint using sha256(root.toLowerCase()).slice(0,12)', () => {
    const endpoint = grokBuildEndpointForRoot(WIN_ROOT, 'win32', 'Alice');
    assert.deepEqual(endpoint, {
      kind: 'pipe',
      path: expectedWinPipe(WIN_ROOT, 'Alice'),
    });

    // Hash input is lowercased so casing differences produce the same pipe name.
    const upper = grokBuildEndpointForRoot(WIN_ROOT.toUpperCase(), 'win32', 'Alice');
    const lower = grokBuildEndpointForRoot(WIN_ROOT.toLowerCase(), 'win32', 'Alice');
    assert.equal(upper.path, lower.path);
  });

  it('sanitizes special characters in Windows username to underscore and preserves allowed chars', () => {
    const preserved = grokBuildEndpointForRoot(WIN_ROOT, 'win32', 'Alice.Bob-01_test');
    assert.equal(preserved.path, expectedWinPipe(WIN_ROOT, 'Alice.Bob-01_test'));

    const sanitized = grokBuildEndpointForRoot(WIN_ROOT, 'win32', 'CORP\\alice smith@dev!');
    assert.equal(sanitized.path, expectedWinPipe(WIN_ROOT, 'CORP_alice_smith_dev_'));
  });

  it('falls back to "user" when Windows username is empty', () => {
    const endpoint = grokBuildEndpointForRoot(WIN_ROOT, 'win32', '');
    assert.deepEqual(endpoint, {
      kind: 'pipe',
      path: expectedWinPipe(WIN_ROOT, 'user'),
    });
  });
});

describe('discoverGrokBuildDaemon', () => {
  it('parses a valid daemon.json on macOS/Linux when pid is alive and socket exists', () => {
    const daemon = discoverGrokBuildDaemon(unixDeps(JSON.stringify(VALID_DAEMON_JSON)));
    assert.deepEqual(daemon, {
      pid: 58919,
      cursorVersion: '3.35.11',
      commit: '5f33098fd15d430a926ed47b4670d4ee2d1ee805',
      startTime: 'Tue Dec 22 02:37:30 2026',
      endpoint: { kind: 'unix', path: UNIX_SOCK },
      rootPath: UNIX_ROOT,
    });
  });

  it('omits optional commit and startTime when absent in daemon.json', () => {
    const daemon = discoverGrokBuildDaemon(
      unixDeps(JSON.stringify({ pid: 42, cursorVersion: '3.35.11' })),
    );
    assert.deepEqual(daemon, {
      pid: 42,
      cursorVersion: '3.35.11',
      endpoint: { kind: 'unix', path: UNIX_SOCK },
      rootPath: UNIX_ROOT,
    });
  });

  it('treats EPERM from kill(pid, 0) as alive and ESRCH as dead', () => {
    const epermDaemon = discoverGrokBuildDaemon(unixDeps(JSON.stringify(VALID_DAEMON_JSON), {
      isPidAlive: undefined,
      kill: () => {
        throw errno('EPERM');
      },
    }));
    assert.equal(epermDaemon?.pid, 58919);

    const esrchDaemon = discoverGrokBuildDaemon(unixDeps(JSON.stringify(VALID_DAEMON_JSON), {
      isPidAlive: undefined,
      kill: () => {
        throw errno('ESRCH');
      },
    }));
    assert.equal(esrchDaemon, null);

    const otherErrDaemon = discoverGrokBuildDaemon(unixDeps(JSON.stringify(VALID_DAEMON_JSON), {
      isPidAlive: undefined,
      kill: () => {
        throw errno('EINVAL');
      },
    }));
    assert.equal(otherErrDaemon, null);
  });

  it('accepts the current process pid via default process.kill probe', () => {
    const daemon = discoverGrokBuildDaemon(
      unixDeps(JSON.stringify({ ...VALID_DAEMON_JSON, pid: process.pid }), {
        isPidAlive: undefined,
      }),
    );
    assert.equal(daemon?.pid, process.pid);
  });

  it('returns null on Unix when daemon.sock does not exist', () => {
    const daemon = discoverGrokBuildDaemon(unixDeps(JSON.stringify(VALID_DAEMON_JSON), {
      exists: () => false,
    }));
    assert.equal(daemon, null);
  });

  it('skips socket file existence check on Windows named pipe', () => {
    let existsCalls = 0;
    const daemon = discoverGrokBuildDaemon({
      home: WIN_HOME,
      platform: 'win32',
      username: 'Alice',
      exists: () => {
        existsCalls++;
        return false;
      },
      readFile: (p) => {
        assert.equal(p, WIN_DAEMON_JSON);
        return JSON.stringify(VALID_DAEMON_JSON);
      },
      isPidAlive: () => true,
    });

    assert.equal(existsCalls, 0);
    assert.deepEqual(daemon, {
      pid: 58919,
      cursorVersion: '3.35.11',
      commit: '5f33098fd15d430a926ed47b4670d4ee2d1ee805',
      startTime: 'Tue Dec 22 02:37:30 2026',
      endpoint: { kind: 'pipe', path: expectedWinPipe(WIN_ROOT, 'Alice') },
      rootPath: WIN_ROOT,
    });
  });

  it('returns null when daemon.json is missing or unreadable', () => {
    assert.equal(discoverGrokBuildDaemon(unixDeps(null)), null);
    assert.equal(
      discoverGrokBuildDaemon(unixDeps(JSON.stringify(VALID_DAEMON_JSON), {
        readFile: () => {
          throw errno('EACCES');
        },
      })),
      null,
    );
  });

  it('returns null when daemon.json is malformed or not a JSON object', () => {
    for (const raw of ['{', '', 'not json', 'null', '[]', '"str"', '42', 'true']) {
      assert.equal(discoverGrokBuildDaemon(unixDeps(raw)), null, `raw=${JSON.stringify(raw)}`);
    }
  });

  it('returns null when pid is missing or invalid', () => {
    let killChecked = false;
    for (const pid of [undefined, 0, -1, 1.5, '58919', null, Number.NaN, Number.POSITIVE_INFINITY]) {
      const payload = pid === undefined
        ? { cursorVersion: '3.35.11' }
        : { ...VALID_DAEMON_JSON, pid };
      const daemon = discoverGrokBuildDaemon(unixDeps(JSON.stringify(payload), {
        isPidAlive: () => {
          killChecked = true;
          return true;
        },
      }));
      assert.equal(daemon, null, `pid=${String(pid)}`);
    }
    assert.equal(killChecked, false, 'invalid pids must not reach pidAlive probe');
  });

  it('returns null when process is dead', () => {
    const daemon = discoverGrokBuildDaemon(unixDeps(JSON.stringify(VALID_DAEMON_JSON), {
      isPidAlive: () => false,
    }));
    assert.equal(daemon, null);
  });
});

describe('grokBuildInstalled', () => {
  it('returns true on macOS for /Applications/Grok Build.app or ~/Applications/Grok Build.app', () => {
    assert.equal(
      grokBuildInstalled(p => p === '/Applications/Grok Build.app', '/Users/x', 'darwin', {}),
      true,
    );
    const userApp = join('/Users/x', 'Applications', 'Grok Build.app');
    assert.equal(
      grokBuildInstalled(p => p === userApp, '/Users/x', 'darwin', {}),
      true,
    );
    assert.equal(
      grokBuildInstalled(() => false, '/Users/x', 'darwin', {}),
      false,
    );
  });

  it('returns true on macOS when app bundle is absent but discover returns a live daemon', () => {
    assert.equal(
      grokBuildInstalled(() => false, '/Users/x', 'darwin', {}, () => FAKE_DAEMON),
      true,
    );
  });

  it('returns true on macOS when in-place upgraded Cursor.app product.json identifies Grok Build', () => {
    const sysProduct = '/Applications/Cursor.app/Contents/Resources/app/product.json';
    const userProduct = join('/Users/x', 'Applications', 'Cursor.app', 'Contents', 'Resources', 'app', 'product.json');

    assert.equal(
      grokBuildInstalled(
        p => p === sysProduct,
        '/Users/x',
        'darwin',
        {},
        () => null,
        p => p === sysProduct ? JSON.stringify({ nameShort: 'Cursor', nameDisplay: 'Grok Build', version: '3.36.4' }) : '',
      ),
      true,
    );
    assert.equal(
      grokBuildInstalled(
        p => p === userProduct,
        '/Users/x',
        'darwin',
        {},
        () => null,
        p => p === userProduct ? JSON.stringify({ nameShort: 'Cursor', cliCommandName: 'grok-build' }) : '',
      ),
      true,
    );
    assert.equal(
      grokBuildInstalled(
        p => p === sysProduct,
        '/Users/x',
        'darwin',
        {},
        () => null,
        p => p === sysProduct ? JSON.stringify({ nameShort: 'Cursor', darwinAppBundleName: 'Grok Build' }) : '',
      ),
      true,
    );
    // Legacy Cursor product.json, corrupt JSON, or unreadable file must stay false.
    assert.equal(
      grokBuildInstalled(
        p => p === sysProduct,
        '/Users/x',
        'darwin',
        {},
        () => null,
        () => JSON.stringify({ nameShort: 'Cursor', nameLong: 'Cursor', applicationName: 'cursor' }),
      ),
      false,
    );
    assert.equal(
      grokBuildInstalled(
        p => p === sysProduct,
        '/Users/x',
        'darwin',
        {},
        () => null,
        () => '{not valid json',
      ),
      false,
    );
    assert.equal(
      grokBuildInstalled(
        p => p === sysProduct,
        '/Users/x',
        'darwin',
        {},
        () => null,
        () => {
          throw errno('EACCES');
        },
      ),
      false,
    );
    // Without an injected readFile, custom exists must not touch real disk product.json.
    assert.equal(
      grokBuildInstalled(p => p === sysProduct, '/Users/x', 'darwin', {}, () => null),
      false,
    );
    // Multi-candidate fallback: earlier legacy or unreadable candidate still falls through to user Applications Grok Build.
    assert.equal(
      grokBuildInstalled(
        p => p === sysProduct || p === userProduct,
        '/Users/x',
        'darwin',
        {},
        () => null,
        (p) => {
          if (p === sysProduct)
            return JSON.stringify({ nameShort: 'Cursor', nameLong: 'Cursor' });
          return JSON.stringify({ nameShort: 'Cursor', nameDisplay: 'Grok Build' });
        },
      ),
      true,
    );
    assert.equal(
      grokBuildInstalled(
        p => p === sysProduct || p === userProduct,
        '/Users/x',
        'darwin',
        {},
        () => null,
        (p) => {
          if (p === sysProduct)
            throw errno('EACCES');
          return JSON.stringify({ nameShort: 'Cursor', cliCommandName: 'grok-build' });
        },
      ),
      true,
    );
  });

  it('returns true on macOS when ~/.grok/agent-host-daemon has been initialized even if daemon is stopped', () => {
    const daemonJson = '/Users/x/.grok/agent-host-daemon/daemon.json';
    const dataSqlite = '/Users/x/.grok/agent-host-daemon/data.sqlite';
    const daemonSock = '/Users/u/.grok/agent-host-daemon/daemon.sock';
    assert.equal(
      grokBuildInstalled(p => p === daemonJson, '/Users/x', 'darwin', {}, () => null),
      true,
    );
    assert.equal(
      grokBuildInstalled(p => p === dataSqlite, '/Users/x', 'darwin', {}, () => null),
      true,
    );
    assert.equal(
      grokBuildInstalled(p => p === daemonSock, '/Users/u', 'darwin', {}, () => null),
      true,
    );
  });

  it('returns true on Windows for Grok Build.exe under LOCALAPPDATA or Program Files', () => {
    const env = { LOCALAPPDATA: 'C:\\u\\AppData\\Local', ProgramFiles: 'C:\\Program Files' };
    const programsExe = 'C:\\u\\AppData\\Local\\Programs\\Grok Build\\Grok Build.exe';
    const directExe = 'C:\\u\\AppData\\Local\\Grok Build\\Grok Build.exe';
    const machineExe = 'C:\\Program Files\\Grok Build\\Grok Build.exe';

    assert.equal(grokBuildInstalled(p => p === programsExe, 'C:\\u', 'win32', env), true);
    assert.equal(grokBuildInstalled(p => p === directExe, 'C:\\u', 'win32', env), true);
    assert.equal(grokBuildInstalled(p => p === machineExe, 'C:\\u', 'win32', env), true);
    // Falls back to <home>\AppData\Local when LOCALAPPDATA is unset.
    assert.equal(grokBuildInstalled(p => p === programsExe, 'C:\\u', 'win32', {}), true);
  });

  it('returns true on Windows when in-place upgraded Cursor product.json identifies Grok Build or daemon dir is initialized', () => {
    const env = { LOCALAPPDATA: 'C:\\u\\AppData\\Local', ProgramFiles: 'C:\\Program Files' };
    const perUserProduct = 'C:\\u\\AppData\\Local\\Programs\\cursor\\resources\\app\\product.json';
    const machineProduct = 'C:\\Program Files\\Cursor\\resources\\app\\product.json';

    assert.equal(
      grokBuildInstalled(
        p => p === perUserProduct,
        'C:\\u',
        'win32',
        env,
        () => null,
        p => p === perUserProduct ? JSON.stringify({ nameShort: 'Cursor', nameDisplay: 'Grok Build' }) : '',
      ),
      true,
    );
    assert.equal(
      grokBuildInstalled(
        p => p === machineProduct,
        'C:\\u',
        'win32',
        env,
        () => null,
        p => p === machineProduct ? JSON.stringify({ nameShort: 'Cursor', cliCommandName: 'grok-build' }) : '',
      ),
      true,
    );
    assert.equal(
      grokBuildInstalled(
        p => p === perUserProduct,
        'C:\\u',
        'win32',
        env,
        () => null,
        () => JSON.stringify({ nameShort: 'Cursor', nameLong: 'Cursor' }),
      ),
      false,
    );
    // Multi-candidate fallback: per-user legacy or unreadable product.json still falls through to machine-wide Grok Build.
    assert.equal(
      grokBuildInstalled(
        p => p === perUserProduct || p === machineProduct,
        'C:\\u',
        'win32',
        env,
        () => null,
        (p) => {
          if (p === perUserProduct)
            throw errno('EACCES');
          return JSON.stringify({ nameShort: 'Cursor', nameDisplay: 'Grok Build' });
        },
      ),
      true,
    );
    assert.equal(
      grokBuildInstalled(
        p => p === 'C:\\u\\.grok\\agent-host-daemon\\daemon.json',
        'C:\\u',
        'win32',
        env,
        () => null,
      ),
      true,
    );
    assert.equal(
      grokBuildInstalled(
        p => p === 'C:\\u\\.grok\\agent-host-daemon\\data.sqlite',
        'C:\\u',
        'win32',
        env,
        () => null,
      ),
      true,
    );
  });

  it('returns false on Windows when ONLY Cursor.exe exists', () => {
    const env = { LOCALAPPDATA: 'C:\\u\\AppData\\Local' };
    const cursorPaths = new Set([
      'C:\\u\\AppData\\Local\\Programs\\cursor\\Cursor.exe',
      'C:\\u\\AppData\\Local\\Programs\\Cursor\\Cursor.exe',
      'C:\\Program Files\\Cursor\\Cursor.exe',
      'C:\\Program Files (x86)\\Cursor\\Cursor.exe',
    ]);
    assert.equal(
      grokBuildInstalled(p => cursorPaths.has(p), 'C:\\u', 'win32', env),
      false,
    );
  });

  it('returns true on Linux without LIFELINE_LINUX_CDP when ~/.grok/agent-host-daemon is initialized or daemon is live', () => {
    const daemonJson = '/home/u/.grok/agent-host-daemon/daemon.json';
    const dataSqlite = '/home/u/.grok/agent-host-daemon/data.sqlite';
    const daemonSock = '/home/u/.grok/agent-host-daemon/daemon.sock';
    assert.equal(
      grokBuildInstalled(p => p === daemonJson, '/home/u', 'linux', {}, () => null),
      true,
    );
    assert.equal(
      grokBuildInstalled(p => p === dataSqlite, '/home/u', 'linux', {}, () => null),
      true,
    );
    assert.equal(
      grokBuildInstalled(p => p === daemonSock, '/home/u', 'linux', {}, () => null),
      true,
    );
    assert.equal(
      grokBuildInstalled(() => false, '/home/u', 'linux', {}, () => FAKE_DAEMON),
      true,
    );
  });

  it('returns false on Linux when ~/.grok/agent-host-daemon and live daemon are absent', () => {
    assert.equal(
      grokBuildInstalled(() => false, '/home/u', 'linux', {}, () => null),
      false,
    );
    assert.equal(
      grokBuildInstalled(p => p === '/home/u/.cursor-server', '/home/u', 'linux', {}, () => null),
      false,
    );
  });

  it('returns false on unknown platforms regardless of exists or discover', () => {
    assert.equal(
      grokBuildInstalled(() => true, '/home/u', 'freebsd', {}, () => FAKE_DAEMON),
      false,
    );
  });

  it('never probes real disk when custom exists, home, platform, or env are injected without discover', () => {
    // Custom exists only (home, platform, and env default to real host) must not fall through to real discoverGrokBuildDaemon.
    assert.equal(grokBuildInstalled(() => false), false);
    // Custom home on Linux (exists defaults to existsSync) must not fall through to real discoverGrokBuildDaemon.
    assert.equal(
      grokBuildInstalled(undefined, '/nonexistent-lifeline-test-home', 'linux', {}),
      false,
    );
    // Custom platform only on POSIX (exists, home, and env default to real host) must not fall through to real discoverGrokBuildDaemon.
    if (process.platform !== 'win32') {
      assert.equal(grokBuildInstalled(undefined, undefined, 'win32'), false);
    }
    else {
      assert.equal(grokBuildInstalled(() => false, undefined, 'linux'), false);
    }
    // Custom env must not fall through to real discoverGrokBuildDaemon.
    assert.equal(
      grokBuildInstalled(() => false, undefined, undefined, {}),
      false,
    );
    assert.equal(
      grokBuildInstalled(undefined, '/nonexistent-lifeline-test-home', 'linux', { LIFELINE_LINUX_CDP: '1' }),
      false,
    );
  });
});

describe('resolveGrokBuildClientInstanceId', () => {
  it('prefers the newest session matching workspacePaths[0] (normalizing trailing slashes)', () => {
    const sessionsDir = `${UNIX_ROOT}/sessions`;
    const metaByPath: Record<string, GrokBuildSessionOwnerMeta> = {
      [`${sessionsDir}/s-other-new/session.sqlite`]: {
        owningClientInstanceId: 'cid-other',
        workspacePaths: ['/repo/other'],
      },
      [`${sessionsDir}/s-match-old/session.sqlite`]: {
        owningClientInstanceId: 'cid-match-old',
        workspacePaths: ['/repo/target'],
      },
      [`${sessionsDir}/s-match-new/session.sqlite`]: {
        owningClientInstanceId: 'cid-match-new',
        workspacePaths: ['/repo/target/'],
      },
    };
    const mtimeByPath: Record<string, number> = {
      [`${sessionsDir}/s-other-new/session.sqlite`]: 300,
      [`${sessionsDir}/s-match-old/session.sqlite`]: 100,
      [`${sessionsDir}/s-match-new/session.sqlite`]: 200,
    };

    const resolved = resolveGrokBuildClientInstanceId({
      rootPath: UNIX_ROOT,
      platform: 'linux',
      workspacePaths: ['/repo/target'],
      exists: p => p === sessionsDir,
      readdir: () => ['s-other-new', 's-match-old', 's-match-new'],
      statMtimeMs: p => mtimeByPath[p] ?? null,
      readSessionOwnerMeta: p => metaByPath[p] ?? null,
    });
    assert.equal(resolved, 'cid-match-new');
  });

  it('falls back to the newest desktop-owned session when no session matches the workspace', () => {
    const sessionsDir = `${UNIX_ROOT}/sessions`;
    const resolved = resolveGrokBuildClientInstanceId({
      rootPath: UNIX_ROOT,
      platform: 'darwin',
      workspacePaths: ['/repo/brand-new'],
      exists: p => p === sessionsDir,
      readdir: () => ['s-unowned', 's-older', 's-newer'],
      statMtimeMs: (p) => {
        if (p.includes('s-unowned'))
          return 300;
        if (p.includes('s-newer'))
          return 200;
        if (p.includes('s-older'))
          return 100;
        return null;
      },
      readSessionOwnerMeta: (p) => {
        if (p.includes('s-unowned'))
          return { workspacePaths: ['/repo/brand-new'] };
        if (p.includes('s-newer'))
          return { owningClientInstanceId: 'cid-newest', workspacePaths: ['/repo/a'] };
        return { owningClientInstanceId: 'cid-older', workspacePaths: ['/repo/b'] };
      },
    });
    assert.equal(resolved, 'cid-newest');
  });

  it('falls back to newest windows/<uuid> entry when sessions have no owner, and returns undefined when absent', () => {
    const windowsDir = `${WIN_ROOT}\\windows`;
    const fromWindows = resolveGrokBuildClientInstanceId({
      rootPath: WIN_ROOT,
      platform: 'win32',
      workspacePaths: ['C:\\Users\\Alice\\repo\\'],
      exists: p => p === windowsDir,
      readdir: () => ['win-old', 'win-new'],
      statMtimeMs: p => (p.endsWith('win-new') ? 200 : 100),
      readSessionOwnerMeta: () => null,
    });
    assert.equal(fromWindows, 'win-new');

    const none = resolveGrokBuildClientInstanceId({
      rootPath: UNIX_ROOT,
      platform: 'linux',
      exists: () => false,
      readdir: () => [],
      statMtimeMs: () => null,
      readSessionOwnerMeta: () => null,
    });
    assert.equal(none, undefined);
  });
});
