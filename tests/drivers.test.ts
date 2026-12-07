import type { CdpIdeDriver, HubApiIdeDriver, IdeDriver } from '../packages/agent/src/drivers/types.js';
import type { IdeKind } from '../packages/agent/src/types.js';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { hubInstalled } from '../packages/agent/src/drivers/antigravity/driver.js';
import { isCodeBuddyInsidersPresent } from '../packages/agent/src/drivers/codebuddy/driver.js';
import {
  allDrivers,
  cdpDrivers,
  contentDrivers,
  DRIVERS,
  readSessionsForThisSlot,
  registeredDrivers,
} from '../packages/agent/src/drivers/index.js';
import { IDE_KINDS } from '../packages/protocol/src/index.js';

function isHubApiDriver(driver: IdeDriver): driver is HubApiIdeDriver {
  return driver.transport === 'hub-api';
}

function cdpDriver(kind: IdeKind): CdpIdeDriver {
  const driver = DRIVERS[kind];
  if (!driver || isHubApiDriver(driver))
    throw new Error(`${kind} is not a CDP driver`);
  return driver;
}

function hubDriver(kind: IdeKind): HubApiIdeDriver {
  const driver = DRIVERS[kind];
  if (!driver || !isHubApiDriver(driver))
    throw new Error(`${kind} is not a hub-api driver`);
  return driver;
}

function configWith(cdpUrl: string, codebuddyCdpUrl: string, vscodeCdpUrl: string) {
  return { cdpUrl, codebuddyCdpUrl, vscodeCdpUrl } as Parameters<CdpIdeDriver['cdpUrlOf']>[0];
}

describe('drivers registry', () => {
  it('registers exactly the IDE_KINDS, each self-consistent', () => {
    assert.deepEqual(Object.keys(DRIVERS).sort(), [...IDE_KINDS].sort());
    for (const kind of IDE_KINDS) {
      assert.equal(DRIVERS[kind]?.kind, kind, `driver kind mismatch for ${kind}`);
    }
  });

  // Task 11 wires the Hub runtime: both gates follow the app bundle, so the
  // slot exists exactly on machines that can run it.
  it('registers antigravity as a hub-api driver gated on the installed app', () => {
    const driver = hubDriver('antigravity');
    assert.equal(driver.kind, 'antigravity');
    assert.equal(driver.isEnabled?.(), hubInstalled());
    assert.equal(driver.hasContent?.(), hubInstalled());
    assert.equal(typeof driver.hasLiveApp, 'function');
    assert.equal(typeof driver.openDiskAdapter, 'function');
    assert.deepEqual(driver.capabilities, { getPlanFull: false });
  });

  it('opens the hub slot for registration/content exactly when it is installed', () => {
    const installed = hubInstalled();
    assert.equal(registeredDrivers().some(({ kind }) => kind === 'antigravity'), installed);
    assert.equal(contentDrivers().some(({ kind }) => kind === 'antigravity'), installed);
    // Enabling the gate must not leak the hub into the CDP lifecycle.
    assert.equal(cdpDrivers(registeredDrivers()).some(({ kind }) => kind === 'antigravity'), false);
  });

  it('cdpDrivers keeps CDP entries and drops the hub entry', () => {
    const all = allDrivers();
    const cdp = cdpDrivers(all);
    assert.ok(cdp.length < all.length);
    assert.ok(cdp.every(({ driver }) => driver.transport !== 'hub-api'));
    assert.ok(cdp.some(({ kind }) => kind === 'cursor'));
    assert.ok(!cdp.some(({ kind }) => kind === 'antigravity'));
    // `routableSlots()` reads `drivers`, not `cdpSlots`: the hub must stay
    // routable once its gate opens even though it never enters the CDP lifecycle.
    assert.ok(all.some(({ kind }) => kind === 'antigravity'));
  });

  it('the hub driver exposes no CDP fields', () => {
    const driver = hubDriver('antigravity');
    for (const field of [
      'cdpUrlOf',
      'portCandidates',
      'argvPaths',
      'bridgeOptions',
      'windowMonitor',
      'createExtractor',
      'createExecutor',
      'attachLive',
      'detachLive',
      'waitUntilReady',
    ])
      assert.equal(field in driver, false, field);
  });

  it('antigravity sees its app bundle only on macOS', () => {
    const driver = hubDriver('antigravity');
    assert.equal(
      driver.hasLiveApp(p => p === '/Applications/Antigravity.app', '/Users/x', 'darwin', {}),
      true,
    );
    assert.equal(
      driver.hasLiveApp(
        p => p === join('/Users/x', 'Applications', 'Antigravity.app'),
        '/Users/x',
        'darwin',
        {},
      ),
      true,
    );
    // Windows install paths are not measured yet — do not guess.
    assert.equal(driver.hasLiveApp(() => true, '/Users/x', 'win32', {}), false);
    assert.equal(driver.hasLiveApp(() => true, '/home/x', 'linux', {}), false);
  });

  it('hubInstalled uses the same app paths (Task 11 gate)', () => {
    assert.equal(hubInstalled(p => p === '/Applications/Antigravity.app', '/Users/x', 'darwin'), true);
    assert.equal(
      hubInstalled(p => p === join('/Users/x', 'Applications', 'Antigravity.app'), '/Users/x', 'darwin'),
      true,
    );
    assert.equal(hubInstalled(() => false, '/Users/x', 'darwin'), false);
    assert.equal(hubInstalled(() => true, '/Users/x', 'win32'), false);
    assert.equal(hubInstalled(() => true, '/home/x', 'linux'), false);
    // Live daemon discovery enables the slot even outside default macOS .app paths.
    assert.equal(
      hubInstalled(
        () => false,
        '/Users/x',
        'darwin',
        () => ({ pid: 1, httpsPort: 50_000, httpPort: 50_001, csrfToken: 'tok', version: '1', path: '/tmp/hub.json' }),
      ),
      true,
    );
  });

  it('maps each kind to its configured CDP URL field', () => {
    const config = configWith('http://127.0.0.1:9222', 'http://127.0.0.1:9223', 'http://127.0.0.1:9225');
    assert.equal(cdpDriver('cursor').cdpUrlOf(config), 'http://127.0.0.1:9222');
    assert.equal(cdpDriver('codebuddy').cdpUrlOf(config), 'http://127.0.0.1:9223');
    assert.equal(cdpDriver('vscode').cdpUrlOf(config), 'http://127.0.0.1:9225');
  });

  it('CDP drivers expose portCandidates and argvPaths in the right shapes', () => {
    for (const kind of IDE_KINDS) {
      if (DRIVERS[kind]!.transport === 'hub-api')
        continue;
      const driver = cdpDriver(kind);
      const ports = driver.portCandidates();
      assert.ok(ports.length > 0, driver.kind);
      for (const p of ports) assert.ok(p.endsWith('DevToolsActivePort'), p);
      const argvs = driver.argvPaths();
      assert.ok(argvs.length > 0, driver.kind);
      for (const p of argvs) assert.ok(p.endsWith('argv.json'), p);
    }
  });

  it('bridgeOptions: codebuddy carries suffixes + app names + relauncher + quietWake; cursor wires quietWake only', () => {
    const cb = cdpDriver('codebuddy').bridgeOptions();
    assert.ok((cb.titleSuffixes ?? []).length > 0);
    assert.ok((cb.appNames ?? []).length > 0);
    assert.ok(cb.relauncher !== undefined);
    assert.equal(typeof cb.quietWake?.isRunning, 'function');

    const cur = cdpDriver('cursor').bridgeOptions();
    // cursor 仍走 CDPBridge 默认 relauncher，但静默唤醒必须接进程探针
    assert.equal(cur.titleSuffixes, undefined);
    assert.equal(cur.appNames, undefined);
    assert.equal(cur.relauncher, undefined);
    assert.equal(typeof cur.quietWake?.isRunning, 'function');
  });

  it('hasLiveApp is a function on every driver; CDP hooks only on CDP drivers', () => {
    for (const kind of IDE_KINDS) {
      const driver = DRIVERS[kind];
      assert.ok(driver, kind);
      assert.equal(typeof driver.hasLiveApp, 'function');
      if (driver.transport === 'hub-api') {
        assert.equal('attachLive' in driver, false, `${kind} is not a CDP slot`);
        assert.equal('detachLive' in driver, false, `${kind} is not a CDP slot`);
        assert.equal('waitUntilReady' in driver, false, `${kind} is not a CDP slot`);
        continue;
      }
      assert.equal(typeof driver.attachLive, 'function');
      assert.equal(typeof driver.detachLive, 'function');
      assert.equal(typeof driver.waitUntilReady, 'function');
    }
  });

  it('CDP driver factories exist (extraction and execution are per-driver)', () => {
    for (const kind of IDE_KINDS) {
      if (DRIVERS[kind]!.transport === 'hub-api')
        continue;
      const driver = cdpDriver(kind);
      assert.equal(typeof driver.createExtractor, 'function');
      assert.equal(typeof driver.createExecutor, 'function');
    }
  });
});

describe('slot split: codebuddy vs vscode', () => {
  it('the codebuddy slot no longer claims VSCode as its live app', () => {
    // Injected exists: VSCode + the plugin are "installed", no CodeBuddy IDE.
    const home = '/u/fake-home';
    const exists = (p: string) =>
      p === `/Applications/Visual Studio Code.app` || p === `${home}/.vscode/extensions`;
    assert.equal(
      DRIVERS.codebuddy!.hasLiveApp(exists, home, 'darwin', {}),
      false,
      'codebuddy 槽不应再把 VSCode 宿主算作自己的 live app',
    );
  });

  it('the vscode slot is gated on the plugin and owns its own argv', () => {
    assert.equal(typeof DRIVERS.vscode!.isEnabled, 'function');
    const argv = cdpDriver('vscode').argvPaths().map(p => p.replace(/\\/g, '/'));
    assert.deepEqual(argv.map(p => p.split('/').slice(-2).join('/')), ['.vscode/argv.json']);
  });

  // A disabled driver must not reach slot creation: `state:full` is built from this
  // list, and "status has the key" is what makes a rail row render. An empty state
  // per driver would bring the phantom row back.
  it('enabledDrivers drops a slot whose isEnabled is false', async () => {
    const { enabledDrivers } = await import('../packages/agent/src/drivers/index.js');
    const mk = (kind: 'a' | 'b', enabled?: boolean) => ({ kind, driver: { isEnabled: enabled === undefined ? undefined : () => enabled } }) as never;
    const out = enabledDrivers([mk('a', false), mk('b'), mk('a', true)] as never[]) as Array<{ kind: string }>;
    assert.deepEqual(out.map(row => row.kind), ['b', 'a']);
  });

  it('every slot in IDE_KINDS has a surface registered', async () => {
    const { SURFACE_OF, SURFACES } = await import('../packages/agent/src/drivers/index.js');
    for (const kind of IDE_KINDS)
      assert.ok(SURFACE_OF[kind] in SURFACES, kind);
  });
});

describe('codebuddy-insiders presence gate', () => {
  it('returns true on darwin when CodeBuddy CN Insiders.app exists', () => {
    assert.equal(
      isCodeBuddyInsidersPresent({
        exists: p => p === '/Applications/CodeBuddy CN Insiders.app',
        home: '/u',
        platform: 'darwin',
        env: {},
      }),
      true,
    );
  });

  it('returns true on win32 when CodeBuddy CN Insiders.exe exists', () => {
    assert.equal(
      isCodeBuddyInsidersPresent({
        exists: p => p === 'C:\\u\\AppData\\Local\\Programs\\CodeBuddy CN Insiders\\CodeBuddy CN Insiders.exe',
        home: 'C:\\u',
        platform: 'win32',
        env: { LOCALAPPDATA: 'C:\\u\\AppData\\Local' },
      }),
      true,
    );
  });

  it('returns true on linux when CODEBUDDY_INSIDERS_CDP_URL is configured', () => {
    assert.equal(
      isCodeBuddyInsidersPresent({
        exists: () => false,
        home: '/u',
        platform: 'linux',
        env: { CODEBUDDY_INSIDERS_CDP_URL: 'http://127.0.0.1:9226' },
      }),
      true,
    );
  });

  it('returns false when only residual user-data directories or stable CodeBuddy CN exist', () => {
    const residual = new Set([
      '/u/.codebuddycn-insiders',
      '/u/Library/Application Support/CodeBuddy CN Insiders',
      '/Applications/CodeBuddy CN.app',
    ]);
    assert.equal(
      isCodeBuddyInsidersPresent({
        exists: p => residual.has(p),
        home: '/u',
        platform: 'darwin',
        env: {},
      }),
      false,
    );
  });

  it('returns false on linux without CODEBUDDY_INSIDERS_CDP_URL', () => {
    assert.equal(
      isCodeBuddyInsidersPresent({
        exists: () => true,
        home: '/u',
        platform: 'linux',
        env: {},
      }),
      false,
    );
  });

  it('wires isEnabled on codebuddy-insiders only and drops disabled slots with no content', () => {
    assert.equal(typeof DRIVERS['codebuddy-insiders']!.isEnabled, 'function');
    assert.equal(DRIVERS.codebuddy!.isEnabled, undefined);
    const disabledNoContent = { isEnabled: () => false, hasContent: () => false } as never;
    assert.equal(readSessionsForThisSlot(disabledNoContent), false);
    // The hub slot's gates follow the app bundle (Task 11): content-only reads
    // advertise it exactly when the runtime is installed.
    assert.equal(readSessionsForThisSlot(DRIVERS.antigravity!), hubInstalled());
  });
});
