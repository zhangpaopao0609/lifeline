import type { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  clearElectronFuseCache,
  ELECTRON_FUSE_SENTINEL,
  electronFuseBinaryPath,
  FUSE_WIRE_VERSION_V1,
  inspectElectronInspectFuse,
  isElectronInspectArgDisabled,
  parseElectronInspectFuse,
  readElectronFuseWire,
} from '../packages/agent/src/cdp/electron-fuses.js';
import {
  findDarwinRunningAppBundle,
  resetDarwinProcessCache,
} from '../packages/agent/src/cdp/relaunch-engine.js';
import {
  isCursorCdpDisabled,
  resolveCursorAppBundleDarwin,
} from '../packages/agent/src/drivers/cursor/relaunch.js';

function fakeRun(stdout: string) {
  return (() => ({ stdout, stderr: '', error: undefined, status: 0 })) as unknown as typeof spawnSync;
}

function makeFuseWire(bits: string, version = FUSE_WIRE_VERSION_V1): Buffer {
  const payload = Buffer.from(bits, 'ascii');
  return Buffer.concat([
    ELECTRON_FUSE_SENTINEL,
    Buffer.from([version, payload.length]),
    payload,
  ]);
}

describe('electronFuseBinaryPath', () => {
  it('resolves macOS Electron Framework from .app bundle or executable path', () => {
    const expected = '/Applications/Cursor.app/Contents/Frameworks/Electron Framework.framework/Electron Framework';
    assert.equal(electronFuseBinaryPath('/Applications/Cursor.app', 'darwin'), expected);
    assert.equal(electronFuseBinaryPath('/Applications/Cursor.app/', 'darwin'), expected);
    assert.equal(electronFuseBinaryPath('/Applications/Cursor.app/Contents/MacOS/Cursor', 'darwin'), expected);
    assert.equal(electronFuseBinaryPath(expected, 'darwin'), expected);
  });

  it('keeps custom macOS bundle paths with spaces intact', () => {
    assert.equal(
      electronFuseBinaryPath('/Users/alice/My Apps/Cursor.app/Contents/MacOS/Cursor', 'darwin'),
      '/Users/alice/My Apps/Cursor.app/Contents/Frameworks/Electron Framework.framework/Electron Framework',
    );
  });

  it('uses the executable path directly on Windows and Linux', () => {
    assert.equal(electronFuseBinaryPath('C:\\Users\\a\\AppData\\Local\\Programs\\cursor\\Cursor.exe', 'win32'), 'C:\\Users\\a\\AppData\\Local\\Programs\\cursor\\Cursor.exe');
    assert.equal(electronFuseBinaryPath('/usr/share/cursor/cursor', 'linux'), '/usr/share/cursor/cursor');
  });
});

describe('parseElectronInspectFuse', () => {
  it('maps index 3 ASCII 1/0 to enabled/disabled and everything else to unknown', () => {
    assert.equal(parseElectronInspectFuse(Buffer.from('101100011', 'ascii')), 'enabled');
    assert.equal(parseElectronInspectFuse(Buffer.from('101000001', 'ascii')), 'disabled');
    assert.equal(parseElectronInspectFuse(Buffer.from('101', 'ascii')), 'unknown');
    assert.equal(parseElectronInspectFuse(Buffer.from('101r00011', 'ascii')), 'unknown');
    assert.equal(parseElectronInspectFuse(undefined), 'unknown');
  });
});

describe('readElectronFuseWire', () => {
  let dir = '';

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'lifeline-fuse-'));
  });

  afterEach(() => {
    if (dir)
      rmSync(dir, { recursive: true, force: true });
  });

  it('reads v1 fuse bytes from a binary file', () => {
    const file = join(dir, 'fake-electron');
    const wire = makeFuseWire('101000001');
    writeFileSync(file, Buffer.concat([Buffer.alloc(128, 0x41), wire, Buffer.alloc(64, 0x42)]));
    const read = readElectronFuseWire(file);
    assert.ok(read);
    assert.equal(Buffer.from(read).toString('ascii'), '101000001');
    assert.equal(parseElectronInspectFuse(read), 'disabled');
  });

  it('handles a sentinel or payload straddling chunk boundaries', () => {
    const file = join(dir, 'boundary-electron');
    const chunkSize = 512;
    const wire = makeFuseWire('101000001');
    // Place the sentinel so it crosses the 512-byte chunk boundary.
    const prefix = Buffer.alloc(chunkSize - 10, 0x55);
    writeFileSync(file, Buffer.concat([prefix, wire, Buffer.alloc(100, 0x66)]));
    const read = readElectronFuseWire(file, { chunkSize });
    assert.ok(read);
    assert.equal(Buffer.from(read).toString('ascii'), '101000001');
  });

  it('skips a non-v1 sentinel match and finds the valid v1 wire later', () => {
    const file = join(dir, 'bogus-then-valid');
    const bogus = makeFuseWire('101111111', 99);
    const valid = makeFuseWire('101000001', FUSE_WIRE_VERSION_V1);
    writeFileSync(file, Buffer.concat([Buffer.alloc(32), bogus, Buffer.alloc(32), valid]));
    const read = readElectronFuseWire(file);
    assert.ok(read);
    assert.equal(Buffer.from(read).toString('ascii'), '101000001');
  });

  it('returns undefined when the sentinel is missing or the file does not exist', () => {
    const file = join(dir, 'no-sentinel');
    writeFileSync(file, Buffer.alloc(256, 0x30));
    assert.equal(readElectronFuseWire(file), undefined);
    assert.equal(readElectronFuseWire(join(dir, 'missing')), undefined);
  });
});

describe('inspectElectronInspectFuse caching & fail-open', () => {
  beforeEach(() => {
    clearElectronFuseCache();
  });

  it('caches by (mtimeMs, size) and invalidates when the binary changes', () => {
    let reads = 0;
    let mtimeMs = 1000;
    let bits = '101000001';
    const deps = {
      stat: () => ({ mtimeMs, size: 100 }),
      readWire: () => {
        reads += 1;
        return Buffer.from(bits, 'ascii');
      },
    };
    assert.equal(inspectElectronInspectFuse('/app/fw', deps), 'disabled');
    assert.equal(inspectElectronInspectFuse('/app/fw', deps), 'disabled');
    assert.equal(reads, 1, 'unchanged stat must hit cache');

    // User downgraded back to a fuse-enabled build (mtime changed)
    mtimeMs = 2000;
    bits = '101100011';
    assert.equal(inspectElectronInspectFuse('/app/fw', deps), 'enabled');
    assert.equal(reads, 2, 'mtime change must re-scan');
    assert.equal(isElectronInspectArgDisabled('/app/fw', deps), false);
  });

  it('fails open (false) when binaryPath is missing or stat throws', () => {
    assert.equal(isElectronInspectArgDisabled(undefined), false);
    assert.equal(
      isElectronInspectArgDisabled('/nonexistent/fw', {
        stat: () => {
          throw new Error('ENOENT');
        },
      }),
      false,
    );
  });
});

describe('findDarwinRunningAppBundle & isCursorCdpDisabled', () => {
  beforeEach(() => {
    clearElectronFuseCache();
    resetDarwinProcessCache();
  });

  it('extracts the exact running macOS .app bundle including custom paths with spaces', () => {
    const psOut = [
      '  100 /Applications/NotCursor.app/Contents/MacOS/NotCursor',
      '  200 /Users/alice/My Apps/Cursor.app/Contents/Frameworks/Cursor Helper.app/Contents/MacOS/Cursor Helper',
      '  201 /Users/alice/My Apps/Cursor.app/Contents/MacOS/Cursor',
    ].join('\n');
    assert.equal(findDarwinRunningAppBundle('Cursor', { run: fakeRun(psOut) }), '/Users/alice/My Apps/Cursor.app');
  });

  it('falls back to standard non-Grok-Build macOS bundle locations when ps has no match', () => {
    const existing = new Set(['/Users/alice/Applications/Cursor.app']);
    assert.equal(
      resolveCursorAppBundleDarwin({
        run: fakeRun(''),
        home: '/Users/alice',
        exists: p => existing.has(p),
        readFile: () => '{}',
      }),
      '/Users/alice/Applications/Cursor.app',
    );
  });

  it('checks the resolved non-Grok-Build binary on darwin and win32, and returns false on linux', () => {
    const seenPaths: string[] = [];
    const disabledDeps = {
      stat: (p: string) => {
        seenPaths.push(p);
        return { mtimeMs: 1, size: 1 };
      },
      readWire: () => Buffer.from('101000001', 'ascii'),
    };
    assert.equal(
      isCursorCdpDisabled({
        platform: 'darwin',
        run: fakeRun('  500 /Applications/Cursor.app/Contents/MacOS/Cursor\n'),
        exists: p => p === '/Applications/Cursor.app/Contents/Resources/app/product.json',
        readFile: () => JSON.stringify({ nameDisplay: 'Cursor' }),
        ...disabledDeps,
      }),
      true,
    );
    assert.equal(
      seenPaths[0],
      '/Applications/Cursor.app/Contents/Frameworks/Electron Framework.framework/Electron Framework',
    );

    assert.equal(
      isCursorCdpDisabled({
        platform: 'win32',
        findExe: () => 'C:\\Users\\a\\AppData\\Local\\Programs\\cursor\\Cursor.exe',
        ...disabledDeps,
      }),
      true,
    );
    assert.equal(seenPaths[1], 'C:\\Users\\a\\AppData\\Local\\Programs\\cursor\\Cursor.exe');

    assert.equal(isCursorCdpDisabled({ platform: 'linux', ...disabledDeps }), false);
  });
});
