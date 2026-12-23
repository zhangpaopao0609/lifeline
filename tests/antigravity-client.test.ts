import type { HubInteractionPayload, HubTransport } from '../packages/agent/src/drivers/antigravity/client.js';
import type { HubDaemon } from '../packages/agent/src/drivers/antigravity/discovery.js';
import assert from 'node:assert/strict';
import { createSign, generateKeyPairSync } from 'node:crypto';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { describe, it } from 'node:test';
import {
  createHttpsTransport,
  createHttpTransport,
  createHubTransport,
  evaluatePin,
  HubAuthError,
  HubCertError,
  HubClient,
  HubHttpError,
  HubMalformedError,
  HubNotFoundError,
  HubTooLargeError,
} from '../packages/agent/src/drivers/antigravity/client.js';

type RequestOptions = Parameters<HubTransport['request']>[0];

const PATHS = {
  list: '/product.v1.ConversationService/ListConversations',
  get: '/product.v1.ConversationService/GetConversation',
  create: '/product.v1.ConversationService/CreateConversation',
  delete: '/product.v1.ConversationService/DeleteConversation',
  trajectories: '/exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories',
  steps: '/exa.language_server_pb.LanguageServerService/GetCascadeTrajectorySteps',
  send: '/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage',
  cancel: '/exa.language_server_pb.LanguageServerService/CancelCascadeInvocation',
  interaction: '/exa.language_server_pb.LanguageServerService/HandleCascadeUserInteraction',
};

function makeDaemon(overrides: Partial<HubDaemon> = {}): HubDaemon {
  return {
    pid: 123,
    httpsPort: 50_347,
    httpPort: 50_348,
    csrfToken: 'tok',
    version: '2.37.0',
    path: '/home/u/.gemini/antigravity/daemon/hub_50348.json',
    ...overrides,
  };
}

function json(status: number, value: unknown): { status: number; body: string } {
  return { status, body: JSON.stringify(value) };
}

interface RecordedTransport {
  calls: RequestOptions[];
  transport: HubTransport;
}

function recordingTransport(
  handler: (opts: RequestOptions, call: number) => { status: number; body: string } | Promise<{ status: number; body: string }>,
): RecordedTransport {
  const calls: RequestOptions[] = [];
  return {
    calls,
    transport: {
      request: async (opts) => {
        calls.push(opts);
        return handler(opts, calls.length);
      },
    },
  };
}

describe('HubClient', () => {
  it('sends the csrf header, path, and empty body, and parses a conversation page', async () => {
    const page = { conversations: [{ id: 'c1', annotations: { title: 'Hello' } }], nextPageToken: 'p2' };
    const { calls, transport } = recordingTransport(() => json(200, page));
    const daemon = makeDaemon();
    const client = new HubClient({ daemon, transport });

    const result = await client.listConversations();

    assert.deepEqual(result, page);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].host, '127.0.0.1');
    assert.equal(calls[0].port, 50_347);
    assert.equal(calls[0].path, PATHS.list);
    assert.equal(calls[0].body, '{}');
    assert.equal(calls[0].headers['content-type'], 'application/json');
    assert.equal(calls[0].headers['x-codeium-csrf-token'], 'tok');
    assert.equal(calls[0].timeoutMs, 5_000);
    assert.equal(calls[0].maxBytes, 8 * 1024 * 1024);
  });

  it('sends pageToken only when one is given', async () => {
    const { calls, transport } = recordingTransport(() => json(200, { conversations: [] }));
    const client = new HubClient({ daemon: makeDaemon(), transport });

    await client.listConversations('next');

    assert.deepEqual(JSON.parse(calls[0].body), { pageToken: 'next' });
  });

  it('sends pageSize and uses an extended timeout for paginated deep list calls', async () => {
    const { calls, transport } = recordingTransport(() => json(200, { conversations: [] }));
    const client = new HubClient({ daemon: makeDaemon(), transport });

    await client.listConversations('p2', { pageSize: 50 });

    assert.deepEqual(JSON.parse(calls[0].body), { pageToken: 'p2', pageSize: 50 });
    assert.equal(calls[0].timeoutMs, 15_000);
  });

  it('maps a 404 to null for getConversation', async () => {
    const { calls, transport } = recordingTransport(() => ({ status: 404, body: '' }));
    const client = new HubClient({ daemon: makeDaemon(), transport });

    const result = await client.getConversation('gone');

    assert.equal(result, null);
    assert.equal(calls[0].path, PATHS.get);
    assert.deepEqual(JSON.parse(calls[0].body), { conversationId: 'gone' });
  });

  it('treats a 200 null conversation body as malformed, not deleted', async () => {
    const { transport } = recordingTransport(() => ({ status: 200, body: 'null' }));
    const client = new HubClient({ daemon: makeDaemon(), transport });

    await assert.rejects(client.getConversation('c1'), (err: unknown) => {
      assert.ok(err instanceof HubMalformedError);
      assert.equal(err.status, 0);
      return true;
    });
  });

  it('re-discovers once on 401 and retries with the new daemon token and port', async () => {
    const next = makeDaemon({ pid: 456, httpsPort: 60_001, csrfToken: 'new-token' });
    let rediscoveries = 0;
    const { calls, transport } = recordingTransport((_opts, call) => {
      return call === 1 ? { status: 401, body: '' } : json(200, { conversations: [] });
    });
    const client = new HubClient({
      daemon: makeDaemon(),
      transport,
      onRediscover: () => {
        rediscoveries++;
        return next;
      },
    });

    const result = await client.listConversations();

    assert.deepEqual(result, { conversations: [] });
    assert.equal(rediscoveries, 1);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].port, 60_001);
    assert.equal(calls[1].headers['x-codeium-csrf-token'], 'new-token');
  });

  it('throws HubAuthError after a second 401 without rediscovering again', async () => {
    const next = makeDaemon({ httpsPort: 60_001, csrfToken: 'new-token' });
    let rediscoveries = 0;
    const { calls, transport } = recordingTransport(() => ({ status: 401, body: '' }));
    const client = new HubClient({
      daemon: makeDaemon(),
      transport,
      onRediscover: () => {
        rediscoveries++;
        return next;
      },
    });

    await assert.rejects(client.listConversations(), (err: unknown) => {
      assert.ok(err instanceof HubAuthError);
      assert.equal(err.status, 401);
      assert.equal(err.message.includes('tok'), false);
      return true;
    });
    assert.equal(rediscoveries, 1);
    assert.equal(calls.length, 2);
  });

  it('throws HubAuthError when re-discovery finds no daemon', async () => {
    const { calls, transport } = recordingTransport(() => ({ status: 403, body: '' }));
    const client = new HubClient({ daemon: makeDaemon(), transport, onRediscover: () => null });

    await assert.rejects(client.listConversations(), HubAuthError);
    assert.equal(calls.length, 1);
  });

  it('rebuilds the transport when re-discovery returns a different pid', async () => {
    let factoryCalls = 0;
    const calls: RequestOptions[] = [];
    const factory = (): HubTransport => {
      factoryCalls++;
      const index = factoryCalls;
      return {
        request: async (opts) => {
          calls.push(opts);
          return index === 1 ? { status: 401, body: '' } : json(200, { conversations: [] });
        },
      };
    };
    const client = new HubClient({
      daemon: makeDaemon(),
      transport: factory,
      onRediscover: () => makeDaemon({ pid: 456 }),
    });

    const result = await client.listConversations();

    assert.deepEqual(result, { conversations: [] });
    assert.equal(factoryCalls, 2);
    assert.equal(calls.length, 2);
  });

  it('rebuilds the transport when re-discovery returns a different httpsPort', async () => {
    let factoryCalls = 0;
    const calls: RequestOptions[] = [];
    const factory = (): HubTransport => {
      factoryCalls++;
      const index = factoryCalls;
      return {
        request: async (opts) => {
          calls.push(opts);
          return index === 1 ? { status: 401, body: '' } : json(200, { conversations: [] });
        },
      };
    };
    const client = new HubClient({
      daemon: makeDaemon(),
      transport: factory,
      onRediscover: () => makeDaemon({ httpsPort: 60_001, csrfToken: 'new-token' }),
    });

    const result = await client.listConversations();

    assert.deepEqual(result, { conversations: [] });
    assert.equal(factoryCalls, 2);
    assert.equal(calls[1].port, 60_001);
    assert.equal(calls[1].headers['x-codeium-csrf-token'], 'new-token');
  });

  it('keeps the transport when re-discovery returns the same daemon', async () => {
    const daemon = makeDaemon();
    let factoryCalls = 0;
    let requests = 0;
    const factory = (): HubTransport => {
      factoryCalls++;
      return {
        request: async () => {
          requests++;
          return requests === 1 ? { status: 401, body: '' } : json(200, { conversations: [] });
        },
      };
    };
    const client = new HubClient({ daemon, transport: factory, onRediscover: () => daemon });

    await client.listConversations();

    assert.equal(factoryCalls, 1);
    assert.equal(requests, 2);
  });

  it('does not retry a 400', async () => {
    const { calls, transport } = recordingTransport(() => ({ status: 400, body: 'bad' }));
    const client = new HubClient({ daemon: makeDaemon(), transport });

    await assert.rejects(client.listConversations(), (err: unknown) => {
      assert.ok(err instanceof HubHttpError);
      assert.equal(err.status, 400);
      return true;
    });
    assert.equal(calls.length, 1);
  });

  it('retries a 500 once', async () => {
    const { calls, transport } = recordingTransport((_opts, call) => {
      return call === 1 ? { status: 500, body: '' } : json(200, { conversations: [] });
    });
    const client = new HubClient({ daemon: makeDaemon(), transport });

    const result = await client.listConversations();

    assert.deepEqual(result, { conversations: [] });
    assert.equal(calls.length, 2);
  });

  it('throws HubHttpError after a second 500', async () => {
    const { calls, transport } = recordingTransport(() => ({ status: 503, body: '' }));
    const client = new HubClient({ daemon: makeDaemon(), transport });

    await assert.rejects(client.listConversations(), (err: unknown) => {
      assert.ok(err instanceof HubHttpError);
      assert.equal(err.status, 503);
      return true;
    });
    assert.equal(calls.length, 2);
  });

  it('retries a network error once', async () => {
    let calls = 0;
    const client = new HubClient({
      daemon: makeDaemon(),
      transport: {
        request: async () => {
          calls++;
          if (calls === 1)
            throw new Error('ECONNRESET');
          return json(200, { conversations: [] });
        },
      },
    });

    const result = await client.listConversations();

    assert.deepEqual(result, { conversations: [] });
    assert.equal(calls, 2);
  });

  it('wraps a repeated transport failure with its cause', async () => {
    const boom = new Error('boom');
    let calls = 0;
    const client = new HubClient({
      daemon: makeDaemon(),
      transport: {
        request: async () => {
          calls++;
          throw boom;
        },
      },
    });

    await assert.rejects(client.listConversations(), (err: unknown) => {
      assert.ok(err instanceof HubHttpError);
      assert.equal(err.status, 0);
      assert.equal(err.cause, boom);
      return true;
    });
    assert.equal(calls, 2);
  });

  it('sends the message body', async () => {
    const { calls, transport } = recordingTransport(() => ({ status: 200, body: '{}' }));
    const client = new HubClient({ daemon: makeDaemon(), transport });

    await client.sendMessage('c1', 'hello');

    assert.equal(calls[0].path, PATHS.send);
    assert.deepEqual(JSON.parse(calls[0].body), { cascadeId: 'c1', items: [{ text: 'hello' }] });
    assert.equal(calls[0].timeoutMs, 15_000);
    assert.equal(calls[0].maxBytes, 1024 * 1024);
  });

  it('sends the interaction body', async () => {
    const interaction: HubInteractionPayload = {
      trajectoryId: 't1',
      stepIndex: 3,
      askQuestion: { responses: [{ question: 'Pick one', selectedOptionIds: ['1'] }] },
    };
    const { calls, transport } = recordingTransport(() => ({ status: 200, body: '{}' }));
    const client = new HubClient({ daemon: makeDaemon(), transport });

    await client.handleInteraction('c1', interaction);

    assert.equal(calls[0].path, PATHS.interaction);
    assert.deepEqual(JSON.parse(calls[0].body), { cascadeId: 'c1', interaction });
  });

  it('returns the id from createConversation', async () => {
    const { calls, transport } = recordingTransport(() => json(200, { conversation: { id: 'new-id' } }));
    const client = new HubClient({ daemon: makeDaemon(), transport });

    const id = await client.createConversation();

    assert.equal(id, 'new-id');
    assert.equal(calls[0].path, PATHS.create);
    assert.equal(calls[0].body, '{}');
  });

  it('sends the cancel body', async () => {
    const { calls, transport } = recordingTransport(() => ({ status: 200, body: '{}' }));
    const client = new HubClient({ daemon: makeDaemon(), transport });

    await client.cancel('c1');

    assert.equal(calls[0].path, PATHS.cancel);
    assert.deepEqual(JSON.parse(calls[0].body), { cascadeId: 'c1' });
  });

  it('sends the deleteConversation body', async () => {
    const { calls, transport } = recordingTransport(() => ({ status: 200, body: '{}' }));
    const client = new HubClient({ daemon: makeDaemon(), transport });

    await client.deleteConversation('c1');

    assert.equal(calls[0].path, PATHS.delete);
    assert.deepEqual(JSON.parse(calls[0].body), { conversationId: 'c1' });
  });

  it('requests all trajectories and returns the summaries', async () => {
    const trajectorySummaries = {
      c1: { stepCount: 2, status: 'CASCADE_RUN_STATUS_IDLE', workspaces: [{ workspaceFolderAbsoluteUri: 'file:///tmp/p' }] },
    };
    const { calls, transport } = recordingTransport(() => json(200, { trajectorySummaries }));
    const client = new HubClient({ daemon: makeDaemon(), transport });

    const result = await client.getAllTrajectories();

    assert.deepEqual(result, { trajectorySummaries });
    assert.equal(calls[0].path, PATHS.trajectories);
    assert.equal(calls[0].body, '{}');
  });

  it('rejects a response over maxBytes with HubTooLargeError', async () => {
    const { calls, transport } = recordingTransport(() => ({ status: 200, body: 'x'.repeat(1024 * 1024 + 1) }));
    const client = new HubClient({ daemon: makeDaemon(), transport });

    await assert.rejects(client.sendMessage('c1', 'hi'), (err: unknown) => {
      assert.ok(err instanceof HubTooLargeError);
      assert.equal(err.path, PATHS.send);
      assert.equal(err.maxBytes, 1024 * 1024);
      return true;
    });
    assert.equal(calls.length, 1);
  });

  it('propagates HubTooLargeError from the transport without retrying', async () => {
    let calls = 0;
    const client = new HubClient({
      daemon: makeDaemon(),
      transport: {
        request: async () => {
          calls++;
          throw new HubTooLargeError(PATHS.steps, 64 * 1024 * 1024);
        },
      },
    });

    await assert.rejects(client.getSteps('c1'), HubTooLargeError);
    assert.equal(calls, 1);
  });

  it('propagates HubCertError from the transport without retrying', async () => {
    let calls = 0;
    const client = new HubClient({
      daemon: makeDaemon(),
      transport: {
        request: async () => {
          calls++;
          throw new HubCertError('127.0.0.1', 50_347);
        },
      },
    });

    await assert.rejects(client.getSteps('c1'), (err: unknown) => {
      assert.ok(err instanceof HubCertError);
      assert.equal(err.message.includes('tok'), false);
      return true;
    });
    assert.equal(calls, 1);
  });

  it('passes stepOffset in getSteps', async () => {
    const steps = [{ type: 'USER_INPUT', status: 'DONE', stepIndex: 420 }];
    const { calls, transport } = recordingTransport(() => json(200, { steps }));
    const client = new HubClient({ daemon: makeDaemon(), transport });

    const result = await client.getSteps('c1', 420);

    assert.deepEqual(result, steps);
    assert.equal(calls[0].path, PATHS.steps);
    assert.deepEqual(JSON.parse(calls[0].body), { cascadeId: 'c1', stepOffset: 420 });
    assert.equal(calls[0].timeoutMs, 15_000);
    assert.equal(calls[0].maxBytes, 64 * 1024 * 1024);
  });

  it('omits stepOffset when none is given', async () => {
    const { calls, transport } = recordingTransport(() => json(200, { steps: [] }));
    const client = new HubClient({ daemon: makeDaemon(), transport });

    await client.getSteps('c1');

    assert.deepEqual(JSON.parse(calls[0].body), { cascadeId: 'c1' });
  });

  it('throws HubNotFoundError for a 404 outside getConversation', async () => {
    const { calls, transport } = recordingTransport(() => ({ status: 404, body: '' }));
    const client = new HubClient({ daemon: makeDaemon(), transport });

    await assert.rejects(client.sendMessage('c1', 'hi'), HubNotFoundError);
    assert.equal(calls.length, 1);
  });

  it('does not follow redirects and does not retry them', async () => {
    for (const status of [301, 302]) {
      const { calls, transport } = recordingTransport(() => ({ status, body: '' }));
      const client = new HubClient({ daemon: makeDaemon(), transport });

      await assert.rejects(client.listConversations(), (err: unknown) => {
        assert.ok(err instanceof HubHttpError);
        assert.equal(err.status, status);
        return true;
      });
      assert.equal(calls.length, 1);
    }
  });

  it('throws HubMalformedError with status 0 on invalid JSON', async () => {
    const { transport } = recordingTransport(() => ({ status: 200, body: '<html>' }));
    const client = new HubClient({ daemon: makeDaemon(), transport });

    await assert.rejects(client.listConversations(), (err: unknown) => {
      assert.ok(err instanceof HubMalformedError);
      assert.equal(err.status, 0);
      return true;
    });
  });

  it('throws HubMalformedError with status 0 on a 2xx body of the wrong shape', async () => {
    const { transport } = recordingTransport(() => ({ status: 200, body: 'null' }));
    const client = new HubClient({ daemon: makeDaemon(), transport });

    await assert.rejects(client.listConversations(), (err: unknown) => {
      assert.ok(err instanceof HubMalformedError);
      assert.equal(err.status, 0);
      return true;
    });
  });

  it('does not retry non-idempotent writes on 5xx or mid-request network errors', async () => {
    const s500 = recordingTransport(() => ({ status: 500, body: '' }));
    const client500 = new HubClient({ daemon: makeDaemon(), transport: s500.transport });
    await assert.rejects(client500.sendMessage('c1', 'once'), HubHttpError);
    assert.equal(s500.calls.length, 1);

    let resetCalls = 0;
    const clientReset = new HubClient({
      daemon: makeDaemon(),
      transport: {
        request: async () => {
          resetCalls++;
          throw new Error('ECONNRESET');
        },
      },
    });
    await assert.rejects(clientReset.createConversation(), HubHttpError);
    assert.equal(resetCalls, 1);
  });

  it('rediscovers once on ECONNREFUSED and retries on the new port even for writes', async () => {
    const next = makeDaemon({ pid: 999, httpsPort: 61_234, csrfToken: 'fresh' });
    let closed = 0;
    let factoryCalls = 0;
    const ports: number[] = [];
    const client = new HubClient({
      daemon: makeDaemon(),
      transport: () => {
        factoryCalls++;
        const idx = factoryCalls;
        return {
          close: () => { closed++; },
          request: async (opts) => {
            ports.push(opts.port);
            if (idx === 1) {
              const err = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:50347'), { code: 'ECONNREFUSED' });
              throw err;
            }
            return { status: 200, body: '{}' };
          },
        };
      },
      onRediscover: () => next,
    });

    await client.sendMessage('c1', 'after restart');
    assert.deepEqual(ports, [50_347, 61_234]);
    assert.equal(factoryCalls, 2);
    assert.equal(closed, 1);
  });

  it('sends projectId on createConversation only when a real project id is provided', async () => {
    const { calls, transport } = recordingTransport(() => json(200, { conversation: { id: 'new-p' } }));
    const client = new HubClient({ daemon: makeDaemon(), transport });

    await client.createConversation({ projectId: 'proj-1' });
    await client.createConversation({ projectId: 'outside-of-project' });
    await client.createConversation();

    assert.deepEqual(JSON.parse(calls[0].body), { projectId: 'proj-1' });
    assert.deepEqual(JSON.parse(calls[1].body), {});
    assert.deepEqual(JSON.parse(calls[2].body), {});
  });
});

describe('evaluatePin', () => {
  it('learns the fingerprint on first use', () => {
    assert.deepEqual(evaluatePin(null, 'abc'), { pin: 'abc', status: 'learned' });
  });

  it('matches the pinned fingerprint', () => {
    assert.deepEqual(evaluatePin('abc', 'abc'), { pin: 'abc', status: 'match' });
  });

  it('fails closed on a changed fingerprint without replacing the pin', () => {
    assert.deepEqual(evaluatePin('abc', 'def'), { pin: 'abc', status: 'mismatch' });
  });

  it('reports a missing certificate without changing the pin', () => {
    assert.deepEqual(evaluatePin('abc', null), { pin: 'abc', status: 'no-cert' });
    assert.deepEqual(evaluatePin(null, ''), { pin: null, status: 'no-cert' });
  });
});

function derLen(n: number): Buffer {
  if (n < 0x80)
    return Buffer.from([n]);
  const bytes: number[] = [];
  for (let v = n; v > 0; v >>= 8)
    bytes.unshift(v & 0xFF);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);
}

function derSeq(...parts: Buffer[]): Buffer {
  return derTag(0x30, Buffer.concat(parts));
}

function derUtcTime(date: Date): Buffer {
  const pad = (n: number) => String(n).padStart(2, '0');
  const s = `${pad(date.getUTCFullYear() % 100)}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
  return derTag(0x17, Buffer.from(s, 'ascii'));
}

/** Generate an ephemeral self-signed P-256 certificate in pure Node (no openssl binary or checked-in key). */
function makeEphemeralCert(): { key: string; cert: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const spki = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  // OID 1.2.840.10045.4.3.2 (ecdsa-with-SHA256)
  const algId = derSeq(derTag(0x06, Buffer.from([0x2A, 0x86, 0x48, 0xCE, 0x3D, 0x04, 0x03, 0x02])));
  // CN=127.0.0.1
  const name = derSeq(
    derTag(0x31, derSeq(
      derTag(0x06, Buffer.from([0x55, 0x04, 0x03])),
      derTag(0x0C, Buffer.from('127.0.0.1', 'utf8')),
    )),
  );
  const now = Date.now();
  const validity = derSeq(derUtcTime(new Date(now - 60_000)), derUtcTime(new Date(now + 3_600_000)));
  const tbs = derSeq(
    derTag(0xA0, derTag(0x02, Buffer.from([0x02]))), // v3
    derTag(0x02, Buffer.from([0x01])), // serial 1
    algId,
    name,
    validity,
    name,
    spki,
  );
  const sig = createSign('SHA256').update(tbs).sign(privateKey);
  const certDer = derSeq(tbs, algId, derTag(0x03, Buffer.concat([Buffer.from([0x00]), sig])));
  const b64 = certDer.toString('base64').match(/.{1,64}/g)?.join('\n') ?? '';
  return {
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
    cert: `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`,
  };
}

describe('createHttpsTransport', () => {
  it('refuses a non-loopback host without connecting', async () => {
    await assert.rejects(
      createHttpsTransport().request({
        host: 'example.com',
        port: 443,
        path: '/',
        headers: {},
        body: '{}',
        timeoutMs: 1_000,
        maxBytes: 1024,
      }),
      /only connects to 127\.0\.0\.1/,
    );
  });

  it('verifies the pinned peer certificate across concurrent sockets without failing on TLS session resumption', async () => {
    const { key, cert } = makeEphemeralCert();
    const server = createHttpsServer({ key, cert }, (_req, res) => {
      // Delay slightly so concurrent requests must open a second TLS socket in the pool.
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ok":true}');
      }, 25);
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const transport = createHttpsTransport();
    const send = () => transport.request({
      host: '127.0.0.1',
      port: addr.port,
      path: '/',
      headers: { 'content-type': 'application/json' },
      body: '{}',
      timeoutMs: 2_000,
      maxBytes: 1024,
    });
    try {
      // First request learns the pin and would populate Node's default TLS session cache.
      const first = await send();
      assert.equal(first.status, 200);
      // Concurrent follow-ups force a second socket; without maxCachedSessions: 0, TLS 1.3
      // session resumption omits the peer cert and triggers a false HubCertError.
      const results = await Promise.all([send(), send(), send()]);
      assert.deepEqual(results.map(r => r.status), [200, 200, 200]);
    }
    finally {
      transport.close?.();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});

describe('createHttpTransport and createHubTransport', () => {
  it('refuses a non-loopback host in createHttpTransport without connecting', async () => {
    await assert.rejects(
      createHttpTransport().request({
        scheme: 'http',
        host: 'example.com',
        port: 80,
        path: '/',
        headers: {},
        body: '{}',
        timeoutMs: 1_000,
        maxBytes: 1024,
      }),
      /only connects to 127\.0\.0\.1/,
    );
  });

  it('rejects mismatched schemes in createHttpTransport and createHttpsTransport without connecting', async () => {
    await assert.rejects(
      createHttpTransport().request({
        scheme: 'https',
        host: '127.0.0.1',
        port: 1,
        path: '/',
        headers: {},
        body: '{}',
        timeoutMs: 1_000,
        maxBytes: 1024,
      }),
      /only supports http scheme/i,
    );
    await assert.rejects(
      createHttpsTransport().request({
        scheme: 'http',
        host: '127.0.0.1',
        port: 1,
        path: '/',
        headers: {},
        body: '{}',
        timeoutMs: 1_000,
        maxBytes: 1024,
      }),
      /only supports https scheme/i,
    );
  });

  it('rejects timed-out requests and returns 302 without following redirects over loopback HTTP', async () => {
    let redirectTargetHits = 0;
    const server = createHttpServer((req, res) => {
      if (req.url === '/slow')
        return; // intentionally stall until client times out
      if (req.url === '/redirect') {
        res.writeHead(302, { location: '/redirected' });
        res.end('');
        return;
      }
      if (req.url === '/redirected')
        redirectTargetHits++;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const transport = createHttpTransport();
    try {
      await assert.rejects(
        transport.request({
          scheme: 'http',
          host: '127.0.0.1',
          port: addr.port,
          path: '/slow',
          headers: { 'content-type': 'application/json' },
          body: '{}',
          timeoutMs: 80,
          maxBytes: 1024,
        }),
        /timed out/i,
      );

      const redirected = await transport.request({
        scheme: 'http',
        host: '127.0.0.1',
        port: addr.port,
        path: '/redirect',
        headers: { 'content-type': 'application/json' },
        body: '{}',
        timeoutMs: 2_000,
        maxBytes: 1024,
      });
      assert.equal(redirected.status, 302);
      assert.equal(redirectTargetHits, 0);
    }
    finally {
      transport.close?.();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('enforces maxBytes with HubTooLargeError over loopback HTTP', async () => {
    const server = createHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('x'.repeat(2048));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const transport = createHttpTransport();
    try {
      await assert.rejects(
        transport.request({
          scheme: 'http',
          host: '127.0.0.1',
          port: addr.port,
          path: '/oversize',
          headers: { 'content-type': 'application/json' },
          body: '{}',
          timeoutMs: 2_000,
          maxBytes: 512,
        }),
        HubTooLargeError,
      );
    }
    finally {
      transport.close?.();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('dispatches scheme http to loopback HTTP and scheme https to pinned HTTPS in createHubTransport', async () => {
    const httpServer = createHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"proto":"http"}');
    });
    const { key, cert } = makeEphemeralCert();
    const httpsServer = createHttpsServer({ key, cert }, (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"proto":"https"}');
    });
    await Promise.all([
      new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', resolve)),
      new Promise<void>(resolve => httpsServer.listen(0, '127.0.0.1', resolve)),
    ]);
    const httpAddr = httpServer.address();
    const httpsAddr = httpsServer.address();
    assert.ok(httpAddr && typeof httpAddr === 'object');
    assert.ok(httpsAddr && typeof httpsAddr === 'object');

    const transport = createHubTransport();
    try {
      const httpRes = await transport.request({
        scheme: 'http',
        host: '127.0.0.1',
        port: httpAddr.port,
        path: '/',
        headers: { 'content-type': 'application/json' },
        body: '{}',
        timeoutMs: 2_000,
        maxBytes: 1024,
      });
      const httpsRes = await transport.request({
        scheme: 'https',
        host: '127.0.0.1',
        port: httpsAddr.port,
        path: '/',
        headers: { 'content-type': 'application/json' },
        body: '{}',
        timeoutMs: 2_000,
        maxBytes: 1024,
      });
      assert.equal(httpRes.status, 200);
      assert.equal(httpRes.body, '{"proto":"http"}');
      assert.equal(httpsRes.status, 200);
      assert.equal(httpsRes.body, '{"proto":"https"}');
    }
    finally {
      transport.close?.();
      await Promise.all([
        new Promise<void>(resolve => httpServer.close(() => resolve())),
        new Promise<void>(resolve => httpsServer.close(() => resolve())),
      ]);
    }
  });

  it('rejects a rotated HTTPS certificate with HubCertError inside createHubTransport', async () => {
    const firstCert = makeEphemeralCert();
    const secondCert = makeEphemeralCert();
    const firstServer = createHttpsServer(firstCert, (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
    const secondServer = createHttpsServer(secondCert, (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
    await Promise.all([
      new Promise<void>(resolve => firstServer.listen(0, '127.0.0.1', resolve)),
      new Promise<void>(resolve => secondServer.listen(0, '127.0.0.1', resolve)),
    ]);
    const addr1 = firstServer.address();
    const addr2 = secondServer.address();
    assert.ok(addr1 && typeof addr1 === 'object');
    assert.ok(addr2 && typeof addr2 === 'object');

    const transport = createHubTransport();
    try {
      const ok = await transport.request({
        scheme: 'https',
        host: '127.0.0.1',
        port: addr1.port,
        path: '/',
        headers: { 'content-type': 'application/json' },
        body: '{}',
        timeoutMs: 2_000,
        maxBytes: 1024,
      });
      assert.equal(ok.status, 200);

      await assert.rejects(
        transport.request({
          scheme: 'https',
          host: '127.0.0.1',
          port: addr2.port,
          path: '/',
          headers: { 'content-type': 'application/json' },
          body: '{}',
          timeoutMs: 2_000,
          maxBytes: 1024,
        }),
        HubCertError,
      );
    }
    finally {
      transport.close?.();
      await Promise.all([
        new Promise<void>(resolve => firstServer.close(() => resolve())),
        new Promise<void>(resolve => secondServer.close(() => resolve())),
      ]);
    }
  });
});

describe('HubClient Phase 3B RPCs', () => {
  it('fetches model config data with LIST_LIMITS and rejects malformed non-object responses', async () => {
    const payload = {
      clientModelConfigs: [{ label: 'Gemini 4 Neon (High)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M532' } }],
      defaultOverrideModelConfig: { modelOrAlias: { model: 'MODEL_PLACEHOLDER_M532' } },
      groupedModels: { 'gemini-4-neon': { displayName: 'Gemini 4 Neon', supportedThinkingLevels: [] } },
    };
    const { calls, transport } = recordingTransport((_opts, call) =>
      call === 1 ? json(200, payload) : json(200, 'not-an-object'),
    );
    const client = new HubClient({ daemon: makeDaemon(), transport });

    const data = await client.getCascadeModelConfigData();

    assert.deepEqual(data, payload);
    assert.equal(calls[0].path, '/exa.language_server_pb.LanguageServerService/GetCascadeModelConfigData');
    assert.equal(calls[0].body, '{}');
    assert.equal(calls[0].timeoutMs, 5_000);

    await assert.rejects(client.getCascadeModelConfigData(), HubMalformedError);
  });

  it('fetches permission settings and preserves trajectory summary annotations.permissionPreset', async () => {
    const { calls, transport } = recordingTransport((opts) => {
      if (opts.path.endsWith('/GetPermissionSettings'))
        return json(200, { globalPreset: 'AGENT_PERMISSION_PRESET_AUTO' });
      return json(200, {
        trajectorySummaries: {
          c1: {
            stepCount: 3,
            annotations: { title: 'My chat', permissionPreset: 'AGENT_PERMISSION_PRESET_DEFAULT' },
          },
        },
      });
    });
    const client = new HubClient({ daemon: makeDaemon(), transport });

    const settings = await client.getPermissionSettings();
    const trajectories = await client.getAllTrajectories();

    assert.deepEqual(settings, { globalPreset: 'AGENT_PERMISSION_PRESET_AUTO' });
    assert.equal(calls[0].path, '/exa.language_server_pb.LanguageServerService/GetPermissionSettings');
    assert.equal(calls[0].body, '{}');
    assert.equal(trajectories.trajectorySummaries.c1?.annotations?.permissionPreset, 'AGENT_PERMISSION_PRESET_DEFAULT');
  });

  it('updates conversation annotations with explicit mergeAnnotations: true and does not retry 500 writes', async () => {
    const { calls, transport } = recordingTransport((_opts, call) =>
      call === 1 ? json(200, {}) : { status: 500, body: 'boom' },
    );
    const client = new HubClient({ daemon: makeDaemon(), transport });

    await client.updateConversationAnnotations(['c1'], { permissionPreset: 'AGENT_PERMISSION_PRESET_TURBO' }, true);

    assert.equal(calls[0].path, '/exa.language_server_pb.LanguageServerService/UpdateConversationAnnotations');
    assert.deepEqual(JSON.parse(calls[0].body), {
      cascadeIds: ['c1'],
      annotations: { permissionPreset: 'AGENT_PERMISSION_PRESET_TURBO' },
      mergeAnnotations: true,
    });
    assert.equal(calls[0].timeoutMs, 15_000);

    await assert.rejects(
      client.updateConversationAnnotations(['c1'], { permissionPreset: 'AGENT_PERMISSION_PRESET_AUTO' }, true),
      HubHttpError,
    );
    assert.equal(calls.length, 2);
  });

  it('updates global permission settings without retrying 500 writes', async () => {
    const { calls, transport } = recordingTransport(() => json(200, {}));
    const client = new HubClient({ daemon: makeDaemon(), transport });

    await client.updatePermissionSettings('AGENT_PERMISSION_PRESET_AUTO');

    assert.equal(calls[0].path, '/exa.language_server_pb.LanguageServerService/UpdatePermissionSettings');
    assert.deepEqual(JSON.parse(calls[0].body), { preset: 'AGENT_PERMISSION_PRESET_AUTO' });
  });

  it('keeps sendMessage body unchanged when cascadeConfig is omitted and includes it when provided', async () => {
    const { calls, transport } = recordingTransport(() => json(200, {}));
    const client = new HubClient({ daemon: makeDaemon(), transport });

    await client.sendMessage('c1', 'plain');
    await client.sendMessage('c1', 'with-model', {
      cascadeConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M532' } },
    });

    assert.deepEqual(JSON.parse(calls[0].body), { cascadeId: 'c1', items: [{ text: 'plain' }] });
    assert.equal('cascadeConfig' in JSON.parse(calls[0].body), false);
    assert.deepEqual(JSON.parse(calls[1].body), {
      cascadeId: 'c1',
      items: [{ text: 'with-model' }],
      cascadeConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M532' } },
    });
  });

  it('routes httpsPort 0 daemons to httpPort with http scheme and sends both CSRF headers', async () => {
    const { calls, transport } = recordingTransport(() => json(200, { conversations: [] }));
    const client = new HubClient({
      daemon: makeDaemon({ httpsPort: 0, httpPort: 65_311, version: '2.43.0' }),
      transport,
    });

    await client.listConversations();

    assert.equal(calls.length, 1);
    assert.equal(calls[0].scheme, 'http');
    assert.equal(calls[0].port, 65_311);
    assert.equal(calls[0].headers['x-codeium-csrf-token'], 'tok');
    assert.equal(calls[0].headers['x-antigravity-csrf-token'], 'tok');
  });

  it('rebuilds transport and retries when an HTTP-only daemon changes httpPort or switches from HTTPS to HTTP', async () => {
    let factoryCalls = 0;
    let closed = 0;
    const calls: RequestOptions[] = [];
    const client = new HubClient({
      daemon: makeDaemon({ httpsPort: 50_347, httpPort: 50_348, csrfToken: 'old' }),
      transport: () => {
        factoryCalls++;
        const idx = factoryCalls;
        return {
          close: () => { closed++; },
          request: async (opts) => {
            calls.push(opts);
            return idx === 1 ? { status: 401, body: '' } : json(200, { conversations: [] });
          },
        };
      },
      onRediscover: () => makeDaemon({ httpsPort: 0, httpPort: 65_311, csrfToken: 'new' }),
    });

    await client.listConversations();

    assert.equal(factoryCalls, 2);
    assert.equal(closed, 1);
    assert.equal(calls[0].scheme, 'https');
    assert.equal(calls[0].port, 50_347);
    assert.equal(calls[1].scheme, 'http');
    assert.equal(calls[1].port, 65_311);
    assert.equal(calls[1].headers['x-antigravity-csrf-token'], 'new');
  });

  it('rebuilds and closes transport on ECONNREFUSED across HTTP <-> HTTPS transitions', async () => {
    let factoryCalls = 0;
    let closed = 0;
    const calls: RequestOptions[] = [];
    const client = new HubClient({
      daemon: makeDaemon({ httpsPort: 0, httpPort: 65_311, csrfToken: 'http-tok' }),
      transport: () => {
        factoryCalls++;
        const idx = factoryCalls;
        return {
          close: () => { closed++; },
          request: async (opts) => {
            calls.push(opts);
            if (idx === 1)
              throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:65311'), { code: 'ECONNREFUSED' });
            return { status: 200, body: '{}' };
          },
        };
      },
      onRediscover: () => makeDaemon({ pid: 456, httpsPort: 50_347, httpPort: 50_348, csrfToken: 'https-tok' }),
    });

    await client.sendMessage('c1', 'after downgrade');

    assert.equal(factoryCalls, 2);
    assert.equal(closed, 1);
    assert.equal(calls[0].scheme, 'http');
    assert.equal(calls[0].port, 65_311);
    assert.equal(calls[1].scheme, 'https');
    assert.equal(calls[1].port, 50_347);
  });

  it('rebuilds transport when an HTTP-only daemon keeps httpsPort 0 and rotates httpPort', async () => {
    let factoryCalls = 0;
    const calls: RequestOptions[] = [];
    const client = new HubClient({
      daemon: makeDaemon({ httpsPort: 0, httpPort: 65_311, csrfToken: 'old' }),
      transport: () => {
        factoryCalls++;
        const idx = factoryCalls;
        return {
          request: async (opts) => {
            calls.push(opts);
            return idx === 1 ? { status: 401, body: '' } : json(200, { conversations: [] });
          },
        };
      },
      onRediscover: () => makeDaemon({ httpsPort: 0, httpPort: 65_400, csrfToken: 'new' }),
    });

    await client.listConversations();

    assert.equal(factoryCalls, 2);
    assert.equal(calls[1].port, 65_400);
  });

  it('treats proto3 omitted empty collection fields ({}) as empty while still rejecting wrong types', async () => {
    const emptyClient = new HubClient({
      daemon: makeDaemon(),
      transport: recordingTransport(() => ({ status: 200, body: '{}' })).transport,
    });

    assert.deepEqual(await emptyClient.getSteps('c1', 0), []);
    assert.deepEqual(await emptyClient.listConversations(), { conversations: [] });
    assert.deepEqual(await emptyClient.getAllTrajectories(), { trajectorySummaries: {} });

    const badStepsClient = new HubClient({
      daemon: makeDaemon(),
      transport: recordingTransport(() => json(200, { steps: 'bad' })).transport,
    });
    await assert.rejects(badStepsClient.getSteps('c1'), HubMalformedError);

    const badListClient = new HubClient({
      daemon: makeDaemon(),
      transport: recordingTransport(() => json(200, { conversations: 123 })).transport,
    });
    await assert.rejects(badListClient.listConversations(), HubMalformedError);

    const badTrajClient = new HubClient({
      daemon: makeDaemon(),
      transport: recordingTransport(() => json(200, { trajectorySummaries: [] })).transport,
    });
    await assert.rejects(badTrajClient.getAllTrajectories(), HubMalformedError);
  });
});
