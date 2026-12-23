import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { formatAntigravityHubStatus } from '../packages/cli/src/cdp-status.js';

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
