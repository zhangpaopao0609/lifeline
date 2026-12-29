import type { spawnSync } from 'node:child_process';
import type { ElectronInspectFuseState } from '../packages/agent/src/cdp/electron-fuses.js';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { describe, it } from 'node:test';
import { findDarwinRunningAppBundles, resetDarwinProcessCache } from '../packages/agent/src/cdp/relaunch-engine.js';
import {
  hasGrokBuildCursorExeWin,
  isLegacyCursorInstall,
  isLegacyCursorPresent,
  isRealHostCursorDeps,
  resolveLegacyCursorAppBundleDarwin,
  resolveLegacyCursorExeWin,
} from '../packages/agent/src/drivers/cursor/presence.js';

const GROK_BUILD_PRODUCT_JSON = JSON.stringify({ nameDisplay: 'Grok Build' });
const LEGACY_CURSOR_PRODUCT_JSON = JSON.stringify({ nameDisplay: 'Cursor' });

const WIN_HOME = 'C:\\Users\\tester';
const WIN_ENV = {
  APPDATA: 'C:\\Users\\tester\\AppData\\Roaming',
  LOCALAPPDATA: 'C:\\Users\\tester\\AppData\\Local',
  ProgramFiles: 'C:\\Program Files',
};

function fakeRun(stdout: string) {
  return (() => ({ stdout, stderr: '', error: undefined, status: 0 })) as unknown as typeof spawnSync;
}

describe('isLegacyCursorPresent & resolution', () => {
  it('detects standalone macOS Cursor.app with non-Grok-Build product.json and enabled fuse', () => {
    const app = '/Applications/Cursor.app';
    const product = `${app}/Contents/Resources/app/product.json`;
    const deps = {
      platform: 'darwin' as const,
      home: '/Users/alice',
      exists: (p: string) => p === app || p === product,
      readFile: (p: string) => {
        if (p === product)
          return LEGACY_CURSOR_PRODUCT_JSON;
        throw new Error(`unexpected read: ${p}`);
      },
      inspectFuse: (): ElectronInspectFuseState => 'enabled',
    };
    assert.equal(resolveLegacyCursorAppBundleDarwin(deps), app);
    assert.equal(isLegacyCursorPresent(deps), true);
  });

  it('detects standalone Windows Cursor.exe with non-Grok-Build product.json and enabled fuse', () => {
    const exe = `${WIN_ENV.LOCALAPPDATA}\\Programs\\cursor\\Cursor.exe`;
    const product = `${WIN_ENV.LOCALAPPDATA}\\Programs\\cursor\\resources\\app\\product.json`;
    const deps = {
      platform: 'win32' as const,
      home: WIN_HOME,
      env: WIN_ENV,
      exists: (p: string) => p === exe || p === product,
      readFile: (p: string) => {
        if (p === product)
          return LEGACY_CURSOR_PRODUCT_JSON;
        throw new Error(`unexpected read: ${p}`);
      },
      inspectFuse: (): ElectronInspectFuseState => 'enabled',
    };
    assert.equal(resolveLegacyCursorExeWin(deps), exe);
    assert.equal(isLegacyCursorPresent(deps), true);
    assert.equal(hasGrokBuildCursorExeWin(deps), false);
  });

  it('rejects in-place upgraded Grok Build Cursor.app and Cursor.exe even when fuse is enabled', () => {
    const app = '/Applications/Cursor.app';
    const darwinProduct = `${app}/Contents/Resources/app/product.json`;
    const darwinDeps = {
      platform: 'darwin' as const,
      home: '/Users/alice',
      exists: (p: string) => p === app || p === darwinProduct,
      readFile: () => GROK_BUILD_PRODUCT_JSON,
      inspectFuse: (): ElectronInspectFuseState => 'enabled',
    };
    assert.equal(resolveLegacyCursorAppBundleDarwin(darwinDeps), undefined);
    assert.equal(isLegacyCursorPresent(darwinDeps), false);

    const exe = `${WIN_ENV.LOCALAPPDATA}\\Programs\\cursor\\Cursor.exe`;
    const winProduct = `${WIN_ENV.LOCALAPPDATA}\\Programs\\cursor\\resources\\app\\product.json`;
    const winDeps = {
      platform: 'win32' as const,
      home: WIN_HOME,
      env: WIN_ENV,
      exists: (p: string) => p === exe || p === winProduct,
      readFile: () => GROK_BUILD_PRODUCT_JSON,
      inspectFuse: (): ElectronInspectFuseState => 'enabled',
    };
    assert.equal(resolveLegacyCursorExeWin(winDeps), undefined);
    assert.equal(isLegacyCursorPresent(winDeps), false);
    assert.equal(hasGrokBuildCursorExeWin(winDeps), true);
  });

  it('rejects fuse-disabled (3.32.4–3.34.x) and unknown/unrecognized binaries', () => {
    const app = '/Applications/Cursor.app';
    const product = `${app}/Contents/Resources/app/product.json`;
    for (const fuse of ['disabled', 'unknown'] as const) {
      const deps = {
        platform: 'darwin' as const,
        home: '/Users/alice',
        exists: (p: string) => p === app || p === product,
        readFile: () => LEGACY_CURSOR_PRODUCT_JSON,
        inspectFuse: (): ElectronInspectFuseState => fuse,
      };
      assert.equal(isLegacyCursorPresent(deps), false, `fuse=${fuse} must return false`);
      assert.equal(resolveLegacyCursorAppBundleDarwin(deps), undefined);
    }
  });

  it('returns false on Linux without LIFELINE_LINUX_CDP=1, and enforces install/product/fuse checks even with it', () => {
    const app = '/usr/share/cursor/cursor';
    const product = '/usr/share/cursor/resources/app/product.json';
    assert.equal(
      isLegacyCursorPresent({
        platform: 'linux',
        env: {},
        exists: () => true,
        readFile: () => LEGACY_CURSOR_PRODUCT_JSON,
        inspectFuse: () => 'enabled',
      }),
      false,
    );
    assert.equal(
      isLegacyCursorPresent({
        platform: 'linux',
        env: { LIFELINE_LINUX_CDP: '1' },
        exists: () => false,
        readFile: () => LEGACY_CURSOR_PRODUCT_JSON,
        inspectFuse: () => 'enabled',
      }),
      false,
    );
    assert.equal(
      isLegacyCursorPresent({
        platform: 'linux',
        env: { LIFELINE_LINUX_CDP: '1' },
        exists: p => p === app || p === product,
        readFile: () => GROK_BUILD_PRODUCT_JSON,
        inspectFuse: () => 'enabled',
      }),
      false,
    );
    assert.equal(
      isLegacyCursorPresent({
        platform: 'linux',
        env: { LIFELINE_LINUX_CDP: '1' },
        exists: p => p === app || p === product,
        readFile: () => LEGACY_CURSOR_PRODUCT_JSON,
        inspectFuse: () => 'disabled',
      }),
      false,
    );
    assert.equal(
      isLegacyCursorInstall(app, 'linux', {
        exists: p => p === app || p === product,
        readFile: () => LEGACY_CURSOR_PRODUCT_JSON,
        inspectFuse: () => 'enabled',
      }),
      true,
    );
    assert.equal(
      isLegacyCursorInstall(app, 'linux', {
        exists: p => p === app || p === product,
        readFile: () => GROK_BUILD_PRODUCT_JSON,
        inspectFuse: () => 'enabled',
      }),
      false,
    );
  });

  it('returns false when only residual ~/.cursor or state.vscdb exists without an app bundle or exe', () => {
    const residual = new Set([
      '/Users/alice/.cursor',
      '/Users/alice/.cursor/argv.json',
      '/Users/alice/Library/Application Support/Cursor/User/globalStorage/state.vscdb',
    ]);
    assert.equal(
      isLegacyCursorPresent({
        platform: 'darwin',
        home: '/Users/alice',
        exists: p => residual.has(p),
        readFile: () => LEGACY_CURSOR_PRODUCT_JSON,
        inspectFuse: () => 'enabled',
      }),
      false,
    );
  });

  it('picks the legacy bundle on dual macOS installs (Grok Build in /Applications + legacy elsewhere)', () => {
    const systemApp = '/Applications/Cursor.app';
    const userApp = '/Users/alice/Applications/Cursor.app';
    const customApp = '/Users/alice/Legacy/Cursor.app';
    const files = new Set([
      systemApp,
      `${systemApp}/Contents/Resources/app/product.json`,
      userApp,
      `${userApp}/Contents/Resources/app/product.json`,
    ]);
    const readFile = (p: string) =>
      p.startsWith(systemApp) ? GROK_BUILD_PRODUCT_JSON : LEGACY_CURSOR_PRODUCT_JSON;
    const userInstallDeps = {
      platform: 'darwin' as const,
      home: '/Users/alice',
      exists: (p: string) => files.has(p),
      readFile,
      inspectFuse: (): ElectronInspectFuseState => 'enabled',
    };
    assert.equal(isLegacyCursorPresent(userInstallDeps), true);
    assert.equal(resolveLegacyCursorAppBundleDarwin(userInstallDeps), userApp);

    const customFiles = new Set([
      systemApp,
      `${systemApp}/Contents/Resources/app/product.json`,
      customApp,
      `${customApp}/Contents/Resources/app/product.json`,
    ]);
    const runningCustomDeps = {
      platform: 'darwin' as const,
      home: '/Users/alice',
      exists: (p: string) => customFiles.has(p),
      findBundles: () => [systemApp, customApp],
      readFile,
      inspectFuse: (): ElectronInspectFuseState => 'enabled',
    };
    assert.equal(isLegacyCursorPresent(runningCustomDeps), true);
    assert.equal(resolveLegacyCursorAppBundleDarwin(runningCustomDeps), customApp);
  });

  it('picks the non-standard legacy exe on dual Windows installs and detects coexisting Grok Build exe', () => {
    const stdExe = `${WIN_ENV.LOCALAPPDATA}\\Programs\\cursor\\Cursor.exe`;
    const stdProduct = `${WIN_ENV.LOCALAPPDATA}\\Programs\\cursor\\resources\\app\\product.json`;
    const altExe = 'D:\\Cursor\\Cursor.exe';
    const altProduct = 'D:\\Cursor\\resources\\app\\product.json';
    const files = new Set([stdExe, stdProduct, altExe, altProduct]);
    const deps = {
      platform: 'win32' as const,
      home: WIN_HOME,
      env: WIN_ENV,
      exists: (p: string) => files.has(p),
      findExe: () => altExe,
      readFile: (p: string) => (p === stdProduct ? GROK_BUILD_PRODUCT_JSON : LEGACY_CURSOR_PRODUCT_JSON),
      inspectFuse: (): ElectronInspectFuseState => 'enabled',
    };
    assert.equal(isLegacyCursorPresent(deps), true);
    assert.equal(resolveLegacyCursorExeWin(deps), altExe);
    assert.equal(hasGrokBuildCursorExeWin(deps), true);
  });

  it('stays isolated when exists + platform are injected without inspectFuse/readFile/findBundles', () => {
    assert.equal(
      isLegacyCursorPresent({
        platform: 'darwin',
        exists: p => p === '/Applications/Cursor.app',
      }),
      false,
    );
  });

  it('treats exact process-default deps as real host (detectLiveIdes forwarding) and rejects any non-default override', () => {
    const defaults = {
      exists: existsSync,
      home: homedir(),
      platform: process.platform,
      env: process.env,
    };
    assert.equal(isRealHostCursorDeps(), true);
    assert.equal(isRealHostCursorDeps(defaults), true);
    assert.equal(isRealHostCursorDeps({ ...defaults, exists: () => true }), false);
    assert.equal(isRealHostCursorDeps({ ...defaults, home: '/some/other/home' }), false);
    assert.equal(
      isRealHostCursorDeps({
        ...defaults,
        platform: process.platform === 'darwin' ? 'win32' : 'darwin',
      }),
      false,
    );
    assert.equal(isRealHostCursorDeps({ ...defaults, env: { ...process.env } }), false);
  });
});

describe('findDarwinRunningAppBundles', () => {
  it('returns distinct /Cursor.app bundle paths in ps order, ignoring Cursor Helper.app and NotCursor.app', () => {
    resetDarwinProcessCache();
    const psOut = [
      '  100 /Applications/NotCursor.app/Contents/MacOS/NotCursor',
      '  200 /Users/alice/My Apps/Cursor.app/Contents/Frameworks/Cursor Helper.app/Contents/MacOS/Cursor Helper',
      '  201 /Users/alice/My Apps/Cursor.app/Contents/MacOS/Cursor',
      '  202 /Applications/Cursor.app/Contents/MacOS/Cursor --args',
      '  203 /Users/alice/My Apps/Cursor.app/Contents/MacOS/Cursor --type=renderer',
      '  204 /Applications/Grok Build.app/Contents/MacOS/Grok Build',
    ].join('\n');
    assert.deepEqual(
      findDarwinRunningAppBundles('Cursor', { run: fakeRun(psOut) }),
      ['/Users/alice/My Apps/Cursor.app', '/Applications/Cursor.app'],
    );
  });
});
