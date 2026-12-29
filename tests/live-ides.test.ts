import assert from 'node:assert/strict';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { canControlIde, canControlSlot, detectLiveIdes } from '../packages/agent/src/live-ides.js';

describe('canControlIde', () => {
  it('is true everywhere except Linux', () => {
    assert.equal(canControlIde('darwin', {}), true);
    assert.equal(canControlIde('win32', {}), true);
    assert.equal(canControlIde('linux', {}), false, 'Linux 只做数据源');
  });

  it('does not depend on the desktop environment — it is a product-scope decision', () => {
    // We used to guess "does this machine have a GUI" from DISPLAY, but systemd-launched
    // processes lack that variable → Linux desktop users were classified as a data source
    // and the machine silently went read-only (review item 1). Now independent of desktop.
    assert.equal(canControlIde('linux', { DISPLAY: ':0' }), false);
    assert.equal(canControlIde('linux', { WAYLAND_DISPLAY: 'wayland-0' }), false);
  });

  it('honours the escape hatch', () => {
    assert.equal(canControlIde('linux', { LIFELINE_LINUX_CDP: '1' }), true);
    assert.equal(canControlIde('linux', { LIFELINE_LINUX_CDP: '0' }), false);
  });

  // The criterion is an **explicit list**, not `platform !== 'linux'`: unknown platforms
  // have unverified real capability; defaulting to allow means every new platform would
  // silently be allowed.
  it('defaults unknown platforms to content-source, not to live control', () => {
    assert.equal(canControlIde('freebsd', {}), false);
    assert.equal(canControlIde('aix', {}), false);
  });
});

describe('canControlSlot', () => {
  it('allows hub-api drivers on darwin, win32, and linux without LIFELINE_LINUX_CDP or DISPLAY', () => {
    const hub = { transport: 'hub-api' as const };
    assert.equal(canControlSlot(hub, 'darwin', {}), true);
    assert.equal(canControlSlot(hub, 'win32', {}), true);
    assert.equal(canControlSlot(hub, 'linux', {}), true);
    assert.equal(canControlSlot(hub, 'freebsd', {}), false);
  });

  it('keeps cdp and default (omitted transport) drivers gated on canControlIde', () => {
    for (const driver of [{ transport: 'cdp' as const }, {}]) {
      assert.equal(canControlSlot(driver, 'darwin', {}), true);
      assert.equal(canControlSlot(driver, 'win32', {}), true);
      assert.equal(canControlSlot(driver, 'linux', {}), false);
      assert.equal(canControlSlot(driver, 'linux', { DISPLAY: ':0' }), false);
      assert.equal(canControlSlot(driver, 'linux', { LIFELINE_LINUX_CDP: '1' }), true);
      assert.equal(canControlSlot(driver, 'freebsd', {}), false);
    }
  });
});

describe('detectLiveIdes', () => {
  it('darwin sees Grok Build.app and ignores legacy Cursor.app', () => {
    assert.deepEqual(
      detectLiveIdes(p => p === '/Applications/Grok Build.app', '/Users/x', 'darwin'),
      ['grok-build'],
    );
    assert.deepEqual(
      detectLiveIdes(p => p === '/Applications/Cursor.app', '/Users/x', 'darwin'),
      [],
    );
  });

  // Expected values must be built with join: a hardcoded `/Users/x/...` assertion fails on
  // Windows (product code is join(home, …), which yields backslashes), which would make the
  // whole suite unrunnable on Windows.
  it('darwin sees Grok Build.app and Antigravity.app under the user Applications folder', () => {
    const userGrok = join('/Users/x', 'Applications', 'Grok Build.app');
    assert.deepEqual(detectLiveIdes(p => p === userGrok, '/Users/x', 'darwin'), ['grok-build']);
    const userAntigravity = join('/Users/x', 'Applications', 'Antigravity.app');
    assert.deepEqual(detectLiveIdes(p => p === userAntigravity, '/Users/x', 'darwin'), ['antigravity']);
  });

  it('darwin sees CodeBuddy CN.app and CodeBuddy.app', () => {
    assert.deepEqual(
      detectLiveIdes(p => p === '/Applications/CodeBuddy CN.app', '/Users/x', 'darwin'),
      ['codebuddy'],
    );
    assert.deepEqual(
      detectLiveIdes(p => p === '/Applications/CodeBuddy.app', '/Users/x', 'darwin'),
      ['codebuddy'],
    );
    assert.deepEqual(
      detectLiveIdes(
        p => p === join('/Users/x', 'Applications', 'CodeBuddy CN.app'),
        '/Users/x',
        'darwin',
      ),
      ['codebuddy'],
    );
  });

  it('reports all detected GUI apps in IDE_KINDS order', () => {
    const present = new Set([
      '/Applications/Grok Build.app',
      '/Applications/CodeBuddy.app',
      '/Applications/Antigravity.app',
    ]);
    const ids = detectLiveIdes(p => present.has(p), '/Users/x', 'darwin');
    assert.deepEqual(ids, ['grok-build', 'codebuddy', 'antigravity']);
  });

  it('returns [] on Linux — that agent only reads data, so the result is unused', () => {
    // Deliberately omit Linux desktop package paths: adding them would not be used and
    // would only make people think Linux can control the IDE.
    const paths = [
      '/usr/share/cursor/cursor',
      '/opt/Cursor/cursor',
      '/usr/share/applications/cursor.desktop',
      '/opt/CodeBuddy CN',
      '/usr/share/applications/codebuddy.desktop',
    ];
    for (const p of paths) {
      assert.deepEqual(detectLiveIdes(x => x === p, '/home/u', 'linux'), [], p);
    }
  });

  it('ignores cursor-server and state.vscdb', () => {
    const ids = detectLiveIdes(
      p => p.includes('.cursor-server') || p.includes('state.vscdb'),
      '/home/u',
      'linux',
    );
    assert.deepEqual(ids, []);
  });

  it('detects headless grok-build on Linux via ~/.grok/agent-host-daemon without LIFELINE_LINUX_CDP', () => {
    assert.deepEqual(
      detectLiveIdes(p => p === '/home/u/.grok/agent-host-daemon/daemon.sock', '/home/u', 'linux', {}),
      ['grok-build'],
    );
    assert.deepEqual(
      detectLiveIdes(() => false, '/home/u', 'linux', {}),
      [],
    );
  });

  // Windows: paths come from win-paths.ts (measured: IDEs install under LOCALAPPDATA\Programs)
  describe('win32', () => {
    const ENV = { APPDATA: 'C:\\u\\AppData\\Roaming', LOCALAPPDATA: 'C:\\u\\AppData\\Local' };
    const HOME = 'C:\\u';
    const perUserGrok = 'C:\\u\\AppData\\Local\\Programs\\Grok Build\\Grok Build.exe';
    const perUserCodeBuddy = 'C:\\u\\AppData\\Local\\Programs\\CodeBuddy CN\\CodeBuddy CN.exe';

    it('sees the per-user Grok Build install and ignores legacy Cursor.exe', () => {
      assert.deepEqual(detectLiveIdes(p => p === perUserGrok, HOME, 'win32', ENV), ['grok-build']);
      assert.deepEqual(
        detectLiveIdes(p => p === 'C:\\u\\AppData\\Local\\Programs\\cursor\\Cursor.exe', HOME, 'win32', ENV),
        [],
      );
    });

    it('sees the per-user CodeBuddy CN install', () => {
      assert.deepEqual(detectLiveIdes(p => p === perUserCodeBuddy, HOME, 'win32', ENV), ['codebuddy']);
    });

    it('sees a machine-wide install under Program Files', () => {
      assert.deepEqual(
        detectLiveIdes(p => p === 'C:\\Program Files\\CodeBuddy CN\\CodeBuddy CN.exe', HOME, 'win32', ENV),
        ['codebuddy'],
      );
    });

    it('sees a 32-bit-style install under Program Files (x86)', () => {
      assert.deepEqual(
        detectLiveIdes(p => p === 'C:\\Program Files (x86)\\CodeBuddy CN\\CodeBuddy CN.exe', HOME, 'win32', ENV),
        ['codebuddy'],
      );
    });

    it('reports both when both are installed, and [] when neither is', () => {
      const present = new Set([perUserGrok, perUserCodeBuddy]);
      assert.deepEqual(detectLiveIdes(p => present.has(p), HOME, 'win32', ENV), ['grok-build', 'codebuddy']);
      assert.deepEqual(detectLiveIdes(() => false, HOME, 'win32', ENV), []);
    });

    // The two standalone CodeBuddy channels are separate slots and each must
    // report only its own install (a shared exe list made the Insiders slot claim
    // a stable install as its own).
    it('tells the two CodeBuddy channels apart on macOS', () => {
      const cn = '/Applications/CodeBuddy CN.app';
      const insiders = '/Applications/CodeBuddy CN Insiders.app';
      assert.deepEqual(detectLiveIdes(p => p === cn, '/Users/x', 'darwin', {}), ['codebuddy']);
      assert.deepEqual(detectLiveIdes(p => p === insiders, '/Users/x', 'darwin', {}), ['codebuddy-insiders']);
      assert.deepEqual(
        detectLiveIdes(p => p === cn || p === insiders, '/Users/x', 'darwin', {}),
        ['codebuddy', 'codebuddy-insiders'],
      );
    });

    it('detects CodeBuddy CN Insiders on win32 regardless of host installs', () => {
      assert.deepEqual(
        detectLiveIdes(
          p => p === 'C:\\u\\AppData\\Local\\Programs\\CodeBuddy CN Insiders\\CodeBuddy CN Insiders.exe',
          'C:\\u',
          'win32',
          { LOCALAPPDATA: 'C:\\u\\AppData\\Local' },
        ),
        ['codebuddy-insiders'],
      );
    });
  });
});
