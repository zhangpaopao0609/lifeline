import type { HubDiscoveryDeps } from '../packages/agent/src/drivers/antigravity/discovery.js';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { discoverAntigravityHub, hubEndpointOf } from '../packages/agent/src/drivers/antigravity/discovery.js';

const HOME = '/home/u';
const DIR = join(HOME, '.gemini', 'antigravity', 'daemon');

interface HubFile {
  pid?: unknown;
  httpsPort?: unknown;
  httpPort?: unknown;
  csrfToken?: unknown;
  lsVersion?: unknown;
}

const VALID: HubFile = {
  pid: 123,
  httpsPort: 50347,
  httpPort: 50348,
  csrfToken: 'tok',
  lsVersion: '2.37.0',
};

function pathFor(name: string): string {
  return join(DIR, name);
}

function json(fields: HubFile): string {
  return JSON.stringify(fields);
}

/** Deps backed by an in-memory directory. `readFile` throws for names not in `files`. */
function deps(files: Record<string, string>, overrides: Partial<HubDiscoveryDeps> = {}): HubDiscoveryDeps {
  return {
    home: HOME,
    exists: p => Object.keys(files).some(name => pathFor(name) === p),
    readdir: () => Object.keys(files),
    readFile: (p) => {
      const name = Object.keys(files).find(candidate => pathFor(candidate) === p);
      if (name === undefined)
        throw new Error(`ENOENT: ${p}`);
      return files[name];
    },
    statMtime: () => 1,
    isPidAlive: () => true,
    ...overrides,
  };
}

describe('discoverAntigravityHub', () => {
  it('reads a valid daemon file and maps lsVersion to version', () => {
    const path = pathFor('hub_50348.json');
    const daemon = discoverAntigravityHub(deps({ 'hub_50348.json': json(VALID) }));

    assert.deepEqual(daemon, {
      pid: 123,
      httpsPort: 50347,
      httpPort: 50348,
      csrfToken: 'tok',
      version: '2.37.0',
      path,
    });
  });

  it('rejects a missing lsVersion', () => {
    const { lsVersion: _, ...withoutVersion } = VALID;
    const daemon = discoverAntigravityHub(deps({ 'hub_50348.json': json(withoutVersion) }));

    assert.equal(daemon, null);
  });

  it('rejects a dead pid', () => {
    const daemon = discoverAntigravityHub(deps(
      { 'hub_50348.json': json(VALID) },
      { isPidAlive: () => false },
    ));

    assert.equal(daemon, null);
  });

  it('rejects pid 0', () => {
    const daemon = discoverAntigravityHub(deps({ 'hub_50348.json': json({ ...VALID, pid: 0 }) }));

    assert.equal(daemon, null);
  });

  it('rejects a negative or non-integer pid', () => {
    for (const pid of [-1, 1.5, '123', null]) {
      const daemon = discoverAntigravityHub(deps({ 'hub_50348.json': json({ ...VALID, pid }) }));
      assert.equal(daemon, null, `pid=${String(pid)}`);
    }
  });

  it('accepts httpsPort 0 for HTTP-only Hub 2.43+ daemons when httpPort is valid', () => {
    const path = pathFor('hub_65311.json');
    const daemon = discoverAntigravityHub(deps({
      'hub_65311.json': json({ ...VALID, httpsPort: 0, httpPort: 65311, lsVersion: '2.43.0' }),
    }));

    assert.deepEqual(daemon, {
      pid: 123,
      httpsPort: 0,
      httpPort: 65311,
      csrfToken: 'tok',
      version: '2.43.0',
      path,
    });
  });

  it('normalizes an omitted httpsPort to 0 when httpPort is valid', () => {
    const { httpsPort: _, ...withoutHttps } = VALID;
    const daemon = discoverAntigravityHub(deps({
      'hub_65311.json': json({ ...withoutHttps, httpPort: 65311 }),
    }));

    assert.equal(daemon?.httpsPort, 0);
    assert.equal(daemon?.httpPort, 65311);
  });

  it('rejects HTTP-only mode when httpPort is 0 or omitted', () => {
    const { httpPort: _, ...withoutHttp } = VALID;
    assert.equal(
      discoverAntigravityHub(deps({ 'hub_0.json': json({ ...VALID, httpsPort: 0, httpPort: 0 }) })),
      null,
    );
    assert.equal(
      discoverAntigravityHub(deps({ 'hub_0.json': json({ ...withoutHttp, httpsPort: 0 }) })),
      null,
    );
  });

  it('rejects an out-of-range or non-integer httpsPort', () => {
    for (const httpsPort of [65536, -1, 50347.5, '50347', null]) {
      const daemon = discoverAntigravityHub(deps({ 'hub_50348.json': json({ ...VALID, httpsPort }) }));
      assert.equal(daemon, null, `httpsPort=${String(httpsPort)}`);
    }
  });

  it('rejects an out-of-range or non-integer httpPort', () => {
    for (const httpPort of [0, 65536, -1, 50348.5, '50348', null]) {
      const daemon = discoverAntigravityHub(deps({ 'hub_50348.json': json({ ...VALID, httpPort }) }));
      assert.equal(daemon, null, `httpPort=${String(httpPort)}`);
    }
  });

  it('accepts the port bounds 1 and 65535', () => {
    const daemon = discoverAntigravityHub(deps({
      'hub_1.json': json({ ...VALID, httpsPort: 1, httpPort: 65535 }),
    }));

    assert.equal(daemon?.httpsPort, 1);
    assert.equal(daemon?.httpPort, 65535);
  });

  it('rejects a missing, empty, or non-string csrfToken', () => {
    const { csrfToken: _, ...withoutToken } = VALID;
    for (const csrfToken of [undefined, '', 123, null]) {
      const fields = csrfToken === undefined ? withoutToken : { ...VALID, csrfToken };
      const daemon = discoverAntigravityHub(deps({ 'hub_50348.json': json(fields) }));
      assert.equal(daemon, null, `csrfToken=${String(csrfToken)}`);
    }
  });

  it('rejects a non-string lsVersion', () => {
    const daemon = discoverAntigravityHub(deps({ 'hub_50348.json': json({ ...VALID, lsVersion: 2.37 }) }));

    assert.equal(daemon, null);
  });

  it('returns null for corrupt JSON', () => {
    for (const raw of ['{', '', 'not json']) {
      const daemon = discoverAntigravityHub(deps({ 'hub_50348.json': raw }));
      assert.equal(daemon, null, `raw=${JSON.stringify(raw)}`);
    }
  });

  it('returns null for JSON that is not an object', () => {
    for (const raw of ['null', '[]', '"string"', '42', 'true']) {
      const daemon = discoverAntigravityHub(deps({ 'hub_50348.json': raw }));
      assert.equal(daemon, null, `raw=${raw}`);
    }
  });

  it('picks the valid file with the newest mtime', () => {
    const files = {
      'hub_50347.json': json({ ...VALID, pid: 1, httpPort: 50347 }),
      'hub_50348.json': json({ ...VALID, pid: 2, httpPort: 50348 }),
    };
    const daemon = discoverAntigravityHub(deps(files, {
      statMtime: p => p === pathFor('hub_50347.json') ? 200 : 100,
    }));

    assert.equal(daemon?.pid, 1);
    assert.equal(daemon?.path, pathFor('hub_50347.json'));
  });

  it('skips invalid files and picks the newest valid one', () => {
    const files = {
      'hub_50347.json': json({ ...VALID, pid: 1 }),
      'hub_50348.json': json({ ...VALID, pid: 2, csrfToken: '' }),
      'hub_50349.json': json({ ...VALID, pid: 3 }),
    };
    const daemon = discoverAntigravityHub(deps(files, {
      statMtime: p => p === pathFor('hub_50347.json') ? 100 : 200,
    }));

    assert.equal(daemon?.pid, 3);
  });

  it('falls back to filename order when mtime cannot be read', () => {
    const files = {
      'hub_50347.json': json({ ...VALID, pid: 1 }),
      'hub_50348.json': json({ ...VALID, pid: 2 }),
    };
    const daemon = discoverAntigravityHub(deps(files, {
      statMtime: () => {
        throw new Error('EACCES');
      },
    }));

    assert.equal(daemon?.path, pathFor('hub_50348.json'));
  });

  it('returns null when readdir throws (directory missing or unreadable)', () => {
    const daemon = discoverAntigravityHub(deps({}, {
      readdir: () => {
        const err = new Error('ENOENT') as Error & { code: string };
        err.code = 'ENOENT';
        throw err;
      },
    }));

    assert.equal(daemon, null);
  });

  it('returns null when the only daemon file cannot be read', () => {
    let readFileCalls = 0;
    const daemon = discoverAntigravityHub(deps({}, {
      exists: () => true,
      readdir: () => ['hub_50348.json'],
      readFile: () => {
        readFileCalls++;
        throw new Error('EACCES');
      },
    }));

    assert.equal(daemon, null);
    assert.equal(readFileCalls, 1);
  });

  it('skips an unreadable file when another valid file exists', () => {
    const files = { 'hub_50348.json': json(VALID) };
    let readFileCalls = 0;
    const daemon = discoverAntigravityHub(deps(files, {
      exists: () => true,
      readdir: () => ['hub_50347.json', 'hub_50348.json'],
      readFile: (p) => {
        readFileCalls++;
        if (p === pathFor('hub_50347.json'))
          throw new Error('EACCES');
        return files['hub_50348.json'];
      },
    }));

    assert.equal(daemon?.path, pathFor('hub_50348.json'));
    assert.equal(readFileCalls, 2);
  });

  it('re-discovers a rotated token and ports on every call', () => {
    const files: Record<string, string> = {
      'hub_50348.json': json({ ...VALID, httpsPort: 50347, httpPort: 50348, csrfToken: 'tok-1' }),
    };

    const first = discoverAntigravityHub(deps(files));
    assert.equal(first?.csrfToken, 'tok-1');
    assert.equal(first?.httpsPort, 50347);
    assert.equal(first?.httpPort, 50348);

    delete files['hub_50348.json'];
    files['hub_50350.json'] = json({ ...VALID, httpsPort: 50349, httpPort: 50350, csrfToken: 'tok-2' });

    const second = discoverAntigravityHub(deps(files));
    assert.equal(second?.csrfToken, 'tok-2');
    assert.equal(second?.httpsPort, 50349);
    assert.equal(second?.httpPort, 50350);
    assert.equal(second?.path, pathFor('hub_50350.json'));
  });

  it('ignores files that are not hub_<digits>.json', () => {
    const files = {
      'hub_abc.json': json(VALID),
      'hub_50348.json.bak': json(VALID),
      'hub_.json': json(VALID),
      'other.json': json(VALID),
      'hub_50348.txt': json(VALID),
    };

    assert.equal(discoverAntigravityHub(deps(files)), null);
  });

  it('ignores non-matching files but still returns a matching one', () => {
    const files = {
      'other.json': json(VALID),
      'hub_50348.json': json(VALID),
    };
    const daemon = discoverAntigravityHub(deps(files));

    assert.equal(daemon?.path, pathFor('hub_50348.json'));
  });

  it('ignores matching names that do not exist on disk', () => {
    const daemon = discoverAntigravityHub(deps({ 'hub_50348.json': json(VALID) }, {
      exists: () => false,
    }));

    assert.equal(daemon, null);
  });

  it('accepts a live pid through the default process.kill probe', () => {
    const daemon = discoverAntigravityHub(deps(
      { 'hub_50348.json': json({ ...VALID, pid: process.pid }) },
      { isPidAlive: undefined },
    ));

    assert.equal(daemon?.pid, process.pid);
  });
});

describe('hubEndpointOf', () => {
  it('prefers HTTPS when httpsPort is positive and falls back to HTTP when httpsPort is 0', () => {
    assert.deepEqual(hubEndpointOf({ httpsPort: 50347, httpPort: 50348 }), { scheme: 'https', port: 50347 });
    assert.deepEqual(hubEndpointOf({ httpsPort: 0, httpPort: 65311 }), { scheme: 'http', port: 65311 });
  });
});
