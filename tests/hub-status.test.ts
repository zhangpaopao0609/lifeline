import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { formatAntigravityHubStatus, formatGrokBuildStatus } from '../packages/cli/src/cdp-status.js';

const STATUS_SOURCE = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '..', 'packages/cli/src/commands/status.ts'),
  'utf-8',
);

// The Hub row in `lifeline status` comes from the app bundle + the daemon file,
// never from a CDP probe: the Hub speaks a local HTTPS API and has no debug port.
describe('formatAntigravityHubStatus', () => {
  it('says not installed only when there is no bundle and no daemon file', () => {
    assert.equal(formatAntigravityHubStatus(false, null), 'not installed');
  });

  it('says installed but daemon not running when no hub_<port>.json is live', () => {
    assert.equal(formatAntigravityHubStatus(true, null), 'installed — daemon not running');
  });

  it('reports the daemon-file port without claiming the API was probed', () => {
    assert.equal(
      formatAntigravityHubStatus(true, { httpsPort: 50347 }),
      'daemon up — local API :50347 (not probed)',
    );
  });

  it('falls back to httpPort when httpsPort is 0 (Hub 2.43+)', () => {
    assert.equal(
      formatAntigravityHubStatus(true, { httpsPort: 0, httpPort: 65311 }),
      'daemon up — local API :65311 (not probed)',
    );
  });

  it('omits the port suffix when neither httpsPort nor httpPort is positive', () => {
    assert.equal(
      formatAntigravityHubStatus(true, { httpsPort: 0 }),
      'daemon up — local API (not probed)',
    );
    assert.equal(
      formatAntigravityHubStatus(true, { httpsPort: 0, httpPort: 0 }),
      'daemon up — local API (not probed)',
    );
  });
});

describe('cmdStatus antigravity row (source guard)', () => {
  it('counts a live daemon as install evidence and never opens a CDP probe for it', () => {
    // A daemon file can outlive the app-bundle gate (Homebrew / non-standard
    // install paths / Windows / Linux): trusting `hubInstalled()` alone would
    // report a running Hub as "not installed".
    assert.match(STATUS_SOURCE, /const hub = discoverAntigravityHub\(\);/);
    assert.match(STATUS_SOURCE, /hubInstalled\(\)\s*\|\|\s*hub !== null/);
    // The Hub has no debug port: no CDP status/probe call may name it.
    assert.doesNotMatch(STATUS_SOURCE, /logCdpStatus\('antigravity'/);
  });
});

describe('formatGrokBuildStatus', () => {
  it('says not installed when neither app nor daemon is present', () => {
    assert.equal(formatGrokBuildStatus(false, null), 'not installed');
  });

  it('says installed but daemon not running when daemon is offline', () => {
    assert.equal(formatGrokBuildStatus(true, null), 'installed — daemon not running');
  });

  it('reports pid and cursorVersion when online without leaking paths or secrets', () => {
    const line = formatGrokBuildStatus(true, {
      pid: 58919,
      cursorVersion: '3.35.11',
      commit: '5f33098fd15d430a926ed47b4670d4ee2d1ee805',
      startTime: 'Tue Dec 22 02:37:30 2026',
      endpoint: { kind: 'unix', path: '/Users/alice/.grok/agent-host-daemon/daemon.sock' },
      rootPath: '/Users/alice/.grok/agent-host-daemon',
    });
    assert.match(line, /daemon up/);
    assert.match(line, /pid 58919/);
    assert.match(line, /3\.35\.11/);
    assert.match(line, /\(not probed\)/);
    assert.doesNotMatch(line, /daemon\.sock/);
    assert.doesNotMatch(line, /\/Users\/alice/);
    assert.doesNotMatch(line, /5f33098fd/);
  });

  it('omits version suffix cleanly when cursorVersion is empty', () => {
    const line = formatGrokBuildStatus(true, {
      pid: 4242,
      cursorVersion: '',
      endpoint: { kind: 'unix', path: '/tmp/daemon.sock' },
      rootPath: '/tmp',
    });
    assert.match(line, /daemon up/);
    assert.match(line, /pid 4242/);
    assert.doesNotMatch(line, /v\s/);
  });
});

describe('cmdStatus grok-build row (source guard)', () => {
  it('discovers the daemon unconditionally without probing CDP or gating behind control', () => {
    assert.match(STATUS_SOURCE, /const grokBuild = discoverGrokBuildDaemon\(\);/);
    assert.doesNotMatch(STATUS_SOURCE, /control\s*\?\s*discoverGrokBuildDaemon/);
    assert.match(
      STATUS_SOURCE,
      /formatGrokBuildStatus\(grokBuild !== null \|\| grokBuildInstalled\(\), grokBuild\)/,
    );
    assert.doesNotMatch(STATUS_SOURCE, /logCdpStatus\('grok-build'/);
  });
});
