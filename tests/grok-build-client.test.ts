import type { ClientHttp2Session } from 'node:http2';
import type {
  GrokBuildAttachEvent,
  GrokBuildTransport,
  GrokBuildWatchInteractionsEvent,
  GrokBuildWatchSessionsEvent,
  StreamCallOptions,
  StreamHandle,
  StreamHandlers,
  UnaryCallOptions,
} from '../packages/agent/src/drivers/grok-build/client.js';
import type { GrokBuildDaemon } from '../packages/agent/src/drivers/grok-build/discovery.js';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import http2 from 'node:http2';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  createHttp2SocketTransport,
  DEFAULT_GROK_BUILD_MAX_BYTES,
  GrokBuildAuthError,
  GrokBuildClient,
  GrokBuildError,
  GrokBuildNotFoundError,
  GrokBuildTooLargeError,
  GrokBuildTransientError,
} from '../packages/agent/src/drivers/grok-build/client.js';

function encodeFrame(payload: unknown, flags = 0): Buffer {
  const json = typeof payload === 'string'
    ? Buffer.from(payload, 'utf8')
    : Buffer.isBuffer(payload)
      ? payload
      : Buffer.from(JSON.stringify(payload), 'utf8');
  const frame = Buffer.alloc(5 + json.byteLength);
  frame.writeUInt8(flags, 0);
  frame.writeUInt32BE(json.byteLength, 1);
  json.copy(frame, 5);
  return frame;
}

function readStreamBody(stream: http2.ServerHttp2Stream): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    stream.on('data', (chunk: Buffer | string) => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
    });
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
  });
}

function containsKeyDeep(value: unknown, targetKey: string): boolean {
  if (Array.isArray(value))
    return value.some(item => containsKeyDeep(item, targetKey));
  if (typeof value === 'object' && value !== null) {
    for (const [key, nested] of Object.entries(value)) {
      if (key === targetKey || containsKeyDeep(nested, targetKey))
        return true;
    }
  }
  return false;
}

type StreamHandler = (
  stream: http2.ServerHttp2Stream,
  headers: http2.IncomingHttpHeaders,
) => void | Promise<void>;

interface TestH2Server {
  socketPath: string;
  setHandler: (handler: StreamHandler) => void;
  sessionCount: () => number;
  destroyServerSessions: () => void;
  close: () => Promise<void>;
}

async function startUnixH2Server(): Promise<TestH2Server> {
  const dir = mkdtempSync(join(tmpdir(), 'gb-h2-'));
  const socketPath = join(dir, 'd.sock');
  const sessions = new Set<http2.ServerHttp2Session>();
  let totalSessions = 0;
  let currentHandler: StreamHandler = (stream) => {
    stream.respond({ ':status': 404, 'content-type': 'application/json' });
    stream.end(JSON.stringify({ code: 'not_found', message: 'unhandled route' }));
  };

  const server = http2.createServer();
  server.on('session', (sess) => {
    totalSessions++;
    sessions.add(sess);
    sess.on('close', () => sessions.delete(sess));
    sess.on('error', () => { /* expected when client destroys abruptly */ });
  });
  server.on('stream', (stream, headers) => {
    stream.on('error', () => { /* expected on abrupt client destroy */ });
    void Promise.resolve(currentHandler(stream, headers)).catch(() => { /* test handler error */ });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      server.off('error', reject);
      resolve();
    });
  });

  return {
    socketPath,
    setHandler(handler) {
      currentHandler = handler;
    },
    sessionCount: () => totalSessions,
    destroyServerSessions() {
      for (const s of Array.from(sessions))
        s.destroy();
    },
    async close() {
      for (const s of Array.from(sessions))
        s.destroy();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('createHttp2SocketTransport (real HTTP/2 over Unix socket)', () => {
  let srv: TestH2Server;

  before(async () => {
    srv = await startUnixH2Server();
  });

  after(async () => {
    await srv.close();
  });

  it('defaults to a 64 MiB response and frame cap', () => {
    assert.equal(DEFAULT_GROK_BUILD_MAX_BYTES, 64 * 1024 * 1024);
  });

  it('sends required Connect-JSON unary headers and parses 200 JSON responses', async () => {
    let seenHeaders: http2.IncomingHttpHeaders | undefined;
    let seenBody = '';
    srv.setHandler(async (stream, headers) => {
      seenHeaders = headers;
      seenBody = (await readStreamBody(stream)).toString('utf8');
      stream.respond({ ':status': 200, 'content-type': 'application/json' });
      stream.end(JSON.stringify({ daemonVersion: '3.35.11', processPid: 42 }));
    });

    const transport = createHttp2SocketTransport(srv.socketPath);
    try {
      const res = await transport.unary<{ daemonVersion: string; processPid: number }>('GetDaemonInfo', {
        expectedApiSchemaRevision: '1',
      });
      assert.deepEqual(res, { daemonVersion: '3.35.11', processPid: 42 });
      assert.equal(seenHeaders?.[':method'], 'POST');
      assert.equal(seenHeaders?.[':path'], '/agent.v1.AgentHostService/GetDaemonInfo');
      assert.equal(seenHeaders?.['content-type'], 'application/json');
      assert.equal(seenHeaders?.['accept-encoding'], 'identity');
      assert.equal(seenHeaders?.['connect-protocol-version'], '1');
      assert.deepEqual(JSON.parse(seenBody), { expectedApiSchemaRevision: '1' });
    }
    finally {
      transport.close();
    }
  });

  it('maps 404/not_found, 401/unauthenticated, and 503/unavailable unary errors', async () => {
    const cases: Array<{
      name: string;
      status: number;
      body: string;
      expected: new (...args: any[]) => Error;
    }> = [
      {
        name: '404 with Connect not_found',
        status: 404,
        body: JSON.stringify({ code: 'not_found', message: 'session missing' }),
        expected: GrokBuildNotFoundError,
      },
      {
        name: 'raw 404 without code',
        status: 404,
        body: 'not found',
        expected: GrokBuildNotFoundError,
      },
      {
        name: '401 with Connect unauthenticated',
        status: 401,
        body: JSON.stringify({ code: 'unauthenticated', message: 'signed out' }),
        expected: GrokBuildAuthError,
      },
      {
        name: 'raw 401 without code',
        status: 401,
        body: '',
        expected: GrokBuildAuthError,
      },
      {
        name: '503 with Connect unavailable',
        status: 503,
        body: JSON.stringify({ code: 'unavailable', message: 'restarting' }),
        expected: GrokBuildTransientError,
      },
      {
        name: 'raw 503 without code',
        status: 503,
        body: 'service unavailable',
        expected: GrokBuildTransientError,
      },
    ];

    const transport = createHttp2SocketTransport(srv.socketPath);
    try {
      for (const tc of cases) {
        srv.setHandler(async (stream) => {
          await readStreamBody(stream);
          stream.respond({ ':status': tc.status, 'content-type': 'application/json' });
          stream.end(tc.body);
        });
        await assert.rejects(
          transport.unary('ListSessions', {}),
          (err: unknown) => err instanceof tc.expected,
          tc.name,
        );
      }
    }
    finally {
      transport.close();
    }
  });

  it('destroys stream and rejects with GrokBuildTooLargeError when unary body exceeds maxBytes', async () => {
    let serverStreamClosed = false;
    srv.setHandler(async (stream) => {
      await readStreamBody(stream);
      stream.on('close', () => {
        serverStreamClosed = true;
      });
      stream.respond({ ':status': 200, 'content-type': 'application/json' });
      // Send in chunks exceeding 128 bytes without content-length
      stream.write('{"data":"');
      stream.write('x'.repeat(200));
      stream.end('"}');
    });

    const transport = createHttp2SocketTransport(srv.socketPath, { maxBytes: 128 });
    try {
      await assert.rejects(
        transport.unary('GetSessionBlobs', { sessionId: 's1', blobIds: [] }),
        (err: unknown) => {
          assert.ok(err instanceof GrokBuildTooLargeError);
          assert.equal(err.maxBytes, 128);
          return true;
        },
      );
      // Give the server socket a tick to receive RST_STREAM / close
      await new Promise(resolve => setTimeout(resolve, 25));
      assert.equal(serverStreamClosed, true);
    }
    finally {
      transport.close();
    }
  });

  it('writes valid 5-byte Connect stream request envelope and reassembles split & coalesced frames', async () => {
    let seenHeaders: http2.IncomingHttpHeaders | undefined;
    let seenReqBuf = Buffer.alloc(0);

    srv.setHandler(async (stream, headers) => {
      seenHeaders = headers;
      seenReqBuf = await readStreamBody(stream);
      stream.respond({ ':status': 200, 'content-type': 'application/connect+json' });

      // Frame 1: split across multiple chunks (including splitting the 5-byte header 2+3 and a multi-byte UTF-8 glyph)
      const f1 = encodeFrame({ snapshot: { sessions: [{ sessionId: 's1', title: '中文会话🚀' }] } }, 0);
      stream.write(f1.subarray(0, 2));
      await new Promise(resolve => setTimeout(resolve, 5));
      stream.write(f1.subarray(2, 5));
      await new Promise(resolve => setTimeout(resolve, 5));
      // Split right inside the UTF-8 bytes of '中文会话🚀'
      const utf8SplitIdx = f1.indexOf(Buffer.from('中文', 'utf8')) + 1;
      stream.write(f1.subarray(5, utf8SplitIdx));
      await new Promise(resolve => setTimeout(resolve, 5));
      stream.write(f1.subarray(utf8SplitIdx));

      await new Promise(resolve => setTimeout(resolve, 5));

      // Frames 2, 3, and clean end-stream trailer coalesced into a single chunk
      const f2 = encodeFrame({ updated: { sessionId: 's1', status: 'RUNNING' } }, 0);
      const f3 = encodeFrame({ keepalive: {} }, 0);
      const endTrailer = encodeFrame({}, 0x02);
      stream.write(Buffer.concat([f2, f3, endTrailer]));
      stream.end();
    });

    const transport = createHttp2SocketTransport(srv.socketPath);
    try {
      const received: unknown[] = [];
      const errors: Error[] = [];
      let closedCount = 0;

      await new Promise<void>((resolve) => {
        transport.openStream('WatchSessions', { allWorkspaces: true }, {
          onMessage: msg => received.push(msg),
          onError: err => errors.push(err),
          onClose: () => {
            closedCount++;
            resolve();
          },
        });
      });

      assert.equal(errors.length, 0);
      assert.equal(closedCount, 1);
      assert.equal(seenHeaders?.[':method'], 'POST');
      assert.equal(seenHeaders?.[':path'], '/agent.v1.AgentHostService/WatchSessions');
      assert.equal(seenHeaders?.['content-type'], 'application/connect+json');
      assert.equal(seenHeaders?.['accept-encoding'], 'identity');
      assert.equal(seenHeaders?.['connect-protocol-version'], '1');

      // Validate 5-byte Connect request frame
      assert.ok(seenReqBuf.byteLength >= 5);
      assert.equal(seenReqBuf.readUInt8(0), 0);
      const reqLen = seenReqBuf.readUInt32BE(1);
      assert.equal(reqLen, seenReqBuf.byteLength - 5);
      assert.deepEqual(JSON.parse(seenReqBuf.subarray(5).toString('utf8')), { allWorkspaces: true });

      assert.deepEqual(received, [
        { snapshot: { sessions: [{ sessionId: 's1', title: '中文会话🚀' }] } },
        { updated: { sessionId: 's1', status: 'RUNNING' } },
        { keepalive: {} },
      ]);
    }
    finally {
      transport.close();
    }
  });

  it('stops delivering coalesced frames when handle.close() is called inside onMessage', async () => {
    srv.setHandler(async (stream) => {
      await readStreamBody(stream);
      stream.respond({ ':status': 200, 'content-type': 'application/connect+json' });
      const f1 = encodeFrame({ conversationState: { turns: ['t1'] } }, 0);
      const f2 = encodeFrame({ turnStarted: { turnId: 'turn-1' } }, 0);
      stream.write(Buffer.concat([f1, f2]));
      // Keep stream open until client closes
    });

    const transport = createHttp2SocketTransport(srv.socketPath);
    try {
      const received: unknown[] = [];
      const errors: Error[] = [];
      let closedCount = 0;

      await new Promise<void>((resolve) => {
        const handle = transport.openStream('AttachSession', { sessionId: 's1', includeSavedConversationState: true }, {
          onMessage: (msg) => {
            received.push(msg);
            handle.close();
          },
          onError: err => errors.push(err),
          onClose: () => {
            closedCount++;
            resolve();
          },
        });
      });

      assert.equal(errors.length, 0);
      assert.equal(closedCount, 1);
      assert.deepEqual(received, [{ conversationState: { turns: ['t1'] } }]);
    }
    finally {
      transport.close();
    }
  });

  it('surfaces HTTP-200 Connect end-stream trailer errors (flags & 0x02)', async () => {
    const cases: Array<{ code: string; message: string; expected: new (...args: any[]) => Error }> = [
      { code: 'not_found', message: 'no such session', expected: GrokBuildNotFoundError },
      { code: 'unauthenticated', message: 'auth required', expected: GrokBuildAuthError },
      { code: 'unavailable', message: 'daemon shutting down', expected: GrokBuildTransientError },
    ];

    const transport = createHttp2SocketTransport(srv.socketPath);
    try {
      for (const tc of cases) {
        srv.setHandler(async (stream) => {
          await readStreamBody(stream);
          stream.respond({ ':status': 200, 'content-type': 'application/connect+json' });
          stream.write(encodeFrame({ error: { code: tc.code, message: tc.message } }, 0x02));
          stream.end();
        });

        const errors: Error[] = [];
        let closedCount = 0;
        await new Promise<void>((resolve) => {
          transport.openStream('AttachSession', { sessionId: 'missing' }, {
            onMessage: () => {},
            onError: err => errors.push(err),
            onClose: () => {
              closedCount++;
              resolve();
            },
          });
        });

        assert.equal(errors.length, 1, `expected 1 error for ${tc.code}`);
        assert.ok(errors[0] instanceof tc.expected, `expected ${tc.expected.name} for ${tc.code}, got ${errors[0]?.constructor?.name}`);
        assert.match(errors[0].message, new RegExp(tc.message));
        assert.equal(closedCount, 1);
      }
    }
    finally {
      transport.close();
    }
  });

  it('rejects non-200 HTTP responses on openStream with mapped error types', async () => {
    srv.setHandler(async (stream) => {
      await readStreamBody(stream);
      stream.respond({ ':status': 401, 'content-type': 'application/json' });
      stream.end(JSON.stringify({ code: 'unauthenticated', message: 'signed out' }));
    });

    const transport = createHttp2SocketTransport(srv.socketPath);
    try {
      const errors: Error[] = [];
      let closedCount = 0;
      await new Promise<void>((resolve) => {
        transport.openStream('WatchSessions', { allWorkspaces: true }, {
          onMessage: () => assert.fail('must not emit messages on non-200'),
          onError: err => errors.push(err),
          onClose: () => {
            closedCount++;
            resolve();
          },
        });
      });

      assert.equal(errors.length, 1);
      assert.ok(errors[0] instanceof GrokBuildAuthError);
      assert.equal(closedCount, 1);
    }
    finally {
      transport.close();
    }
  });

  it('rejects stream frame length exceeding maxBytes BEFORE allocating payload', async () => {
    srv.setHandler(async (stream) => {
      await readStreamBody(stream);
      stream.respond({ ':status': 200, 'content-type': 'application/connect+json' });
      // Declare 0xFFFFFFFF (~4 GiB) payload length with ZERO payload bytes written:
      // if the client tried to allocate before validating, this would OOM immediately.
      const hugeHeader = Buffer.alloc(5);
      hugeHeader.writeUInt8(0x00, 0);
      hugeHeader.writeUInt32BE(0xFFFFFFFF, 1);
      stream.write(hugeHeader);
    });

    const transport = createHttp2SocketTransport(srv.socketPath, { maxBytes: 1024 });
    try {
      const errors: Error[] = [];
      await new Promise<void>((resolve) => {
        transport.openStream('WatchSessions', { allWorkspaces: true }, {
          onMessage: () => assert.fail('must not emit oversized frame'),
          onError: err => errors.push(err),
          onClose: () => resolve(),
        });
      });

      assert.equal(errors.length, 1);
      assert.ok(errors[0] instanceof GrokBuildTooLargeError);
      assert.equal((errors[0] as GrokBuildTooLargeError).maxBytes, 1024);
    }
    finally {
      transport.close();
    }
  });

  it('rejects compressed Connect stream frames (flags & 0x01)', async () => {
    for (const flags of [0x01, 0x03]) {
      srv.setHandler(async (stream) => {
        await readStreamBody(stream);
        stream.respond({ ':status': 200, 'content-type': 'application/connect+json' });
        stream.write(encodeFrame({ hello: 'compressed' }, flags));
      });

      const transport = createHttp2SocketTransport(srv.socketPath);
      try {
        const errors: Error[] = [];
        await new Promise<void>((resolve) => {
          transport.openStream('WatchSessions', { allWorkspaces: true }, {
            onMessage: () => assert.fail('must not emit compressed frame'),
            onError: err => errors.push(err),
            onClose: () => resolve(),
          });
        });

        assert.equal(errors.length, 1, `flags=0x${flags.toString(16)}`);
        assert.ok(errors[0] instanceof GrokBuildError);
        assert.match(errors[0].message, /compress/i);
      }
      finally {
        transport.close();
      }
    }
  });

  it('rebuilds the HTTP/2 session when the previous session is closed or destroyed', async () => {
    let call = 0;
    srv.setHandler(async (stream) => {
      await readStreamBody(stream);
      call++;
      stream.respond({ ':status': 200, 'content-type': 'application/json' });
      stream.end(JSON.stringify({ call }));
    });

    const beforeSessions = srv.sessionCount();
    const transport = createHttp2SocketTransport(srv.socketPath);
    try {
      const first = await transport.unary<{ call: number }>('GetDaemonInfo', {});
      assert.equal(first.call, 1);
      const second = await transport.unary<{ call: number }>('GetDaemonInfo', {});
      assert.equal(second.call, 2);
      // Both calls reused a single HTTP/2 session
      assert.equal(srv.sessionCount() - beforeSessions, 1);

      // Kill server-side sessions so client session transitions to destroyed/closed
      srv.destroyServerSessions();
      await new Promise(resolve => setTimeout(resolve, 30));

      const third = await transport.unary<{ call: number }>('GetDaemonInfo', {});
      assert.equal(third.call, 3);
      assert.equal(srv.sessionCount() - beforeSessions, 2);
    }
    finally {
      transport.close();
    }
  });

  it('guards session.request() when injected connect returns an already-destroyed session', async () => {
    let requestCalled = false;
    const fakeSession = Object.assign(new EventEmitter(), {
      destroyed: true,
      closed: true,
      request() {
        requestCalled = true;
        throw new Error('must never call request() on destroyed session');
      },
      destroy() {},
    }) as unknown as ClientHttp2Session;

    const transport = createHttp2SocketTransport('/unused.sock', {
      connect: () => fakeSession,
    });
    try {
      await assert.rejects(
        transport.unary('GetDaemonInfo', {}),
        (err: unknown) => err instanceof GrokBuildTransientError,
      );
      assert.equal(requestCalled, false);
    }
    finally {
      transport.close();
    }
  });

  it('close() destroys the HTTP/2 session immediately even while a server-streaming RPC is open', async () => {
    let streamOpenedResolve!: () => void;
    const streamOpened = new Promise<void>((resolve) => {
      streamOpenedResolve = resolve;
    });

    srv.setHandler(async (stream) => {
      await readStreamBody(stream);
      stream.respond({ ':status': 200, 'content-type': 'application/connect+json' });
      // Send one frame and then keep the stream open forever
      stream.write(encodeFrame({ snapshot: { sessions: [] } }, 0));
      streamOpenedResolve();
    });

    let capturedSession: ClientHttp2Session | undefined;
    let destroyCalled = false;
    const trackedTransport = createHttp2SocketTransport(srv.socketPath, {
      connect: (path) => {
        const s = http2.connect('http://localhost', {
          createConnection: () => net.connect(path),
        });
        const origDestroy = s.destroy.bind(s);
        s.destroy = ((...args: Parameters<ClientHttp2Session['destroy']>) => {
          destroyCalled = true;
          return origDestroy(...args);
        }) as ClientHttp2Session['destroy'];
        capturedSession = s;
        return s;
      },
    });

    let gotFirstFrame!: () => void;
    const firstFramePromise = new Promise<void>((resolve) => {
      gotFirstFrame = resolve;
    });
    let onCloseResolve!: () => void;
    const onClosePromise = new Promise<void>((resolve) => {
      onCloseResolve = resolve;
    });
    const streamErrors: Error[] = [];

    trackedTransport.openStream('WatchSessions', { allWorkspaces: true }, {
      onMessage: () => gotFirstFrame(),
      onError: err => streamErrors.push(err),
      onClose: () => onCloseResolve(),
    });

    await Promise.all([streamOpened, firstFramePromise]);

    const t0 = Date.now();
    trackedTransport.close();
    await onClosePromise;
    const elapsedMs = Date.now() - t0;

    assert.equal(destroyCalled, true, 'close() must invoke http2Session.destroy()');
    assert.equal(capturedSession?.destroyed, true);
    assert.ok(elapsedMs < 500, `close() took ${elapsedMs}ms — must not hang on open streams`);
    assert.equal(streamErrors.length, 0, 'caller-initiated close() must not report stream error');

    // Subsequent calls after close() must fail fast with GrokBuildTransientError
    await assert.rejects(
      trackedTransport.unary('GetDaemonInfo', {}),
      (err: unknown) => err instanceof GrokBuildTransientError,
    );
  });

  it('rejects with GrokBuildTransientError when the Unix socket does not exist', async () => {
    const transport = createHttp2SocketTransport(join(tmpdir(), `nonexistent-gb-${process.pid}.sock`));
    try {
      await assert.rejects(
        transport.unary('GetDaemonInfo', {}),
        (err: unknown) => err instanceof GrokBuildTransientError,
      );
    }
    finally {
      transport.close();
    }
  });

  it('rejects truncated Connect stream frames on EOF', async () => {
    srv.setHandler(async (stream) => {
      await readStreamBody(stream);
      stream.respond({ ':status': 200, 'content-type': 'application/connect+json' });
      const frame = encodeFrame({ hello: 'world' }, 0);
      // Drop the last 3 bytes before ending stream
      stream.end(frame.subarray(0, frame.byteLength - 3));
    });

    const transport = createHttp2SocketTransport(srv.socketPath);
    try {
      const errors: Error[] = [];
      await new Promise<void>((resolve) => {
        transport.openStream('WatchSessions', { allWorkspaces: true }, {
          onMessage: () => assert.fail('must not emit truncated frame'),
          onError: err => errors.push(err),
          onClose: () => resolve(),
        });
      });

      assert.equal(errors.length, 1);
      assert.ok(errors[0] instanceof GrokBuildTransientError);
      assert.match(errors[0].message, /truncated/i);
    }
    finally {
      transport.close();
    }
  });

  it('cancels unary calls via AbortSignal and timeout', async () => {
    srv.setHandler(async (stream) => {
      await readStreamBody(stream);
      // Intentionally never respond
    });

    const transport = createHttp2SocketTransport(srv.socketPath, { timeoutMs: 40 });
    try {
      const ac = new AbortController();
      const abortPromise = transport.unary('ListSessions', {}, { timeoutMs: 5_000, signal: ac.signal });
      ac.abort();
      await assert.rejects(abortPromise, err => err instanceof GrokBuildTransientError);

      await assert.rejects(
        transport.unary('ListSessions', {}),
        (err: unknown) => err instanceof GrokBuildTransientError && /timed out/i.test(err.message),
      );
    }
    finally {
      transport.close();
    }
  });

  it('close() destroys goaway-displaced draining sessions with active streams as well as the current session', async () => {
    let stream1OpenedResolve!: () => void;
    const stream1Opened = new Promise<void>((resolve) => {
      stream1OpenedResolve = resolve;
    });
    let serverSession1: http2.ServerHttp2Session | undefined;

    srv.setHandler(async (stream, headers) => {
      await readStreamBody(stream);
      if (headers[':path'] === '/agent.v1.AgentHostService/WatchSessions') {
        serverSession1 = stream.session;
        stream.respond({ ':status': 200, 'content-type': 'application/connect+json' });
        stream.write(encodeFrame({ snapshot: { sessions: [] } }, 0));
        stream1OpenedResolve();
        // Keep stream 1 open on session 1 while server sends GOAWAY
        return;
      }
      stream.respond({ ':status': 200, 'content-type': 'application/json' });
      stream.end(JSON.stringify({ daemonVersion: '3.35.11' }));
    });

    const createdSessions: ClientHttp2Session[] = [];
    const transport = createHttp2SocketTransport(srv.socketPath, {
      connect: (path) => {
        const s = http2.connect('http://localhost', {
          createConnection: () => net.connect(path),
        });
        createdSessions.push(s);
        return s;
      },
    });

    let firstFrameResolve!: () => void;
    const firstFrame = new Promise<void>((resolve) => {
      firstFrameResolve = resolve;
    });
    let stream1Closed = false;

    transport.openStream('WatchSessions', { allWorkspaces: true }, {
      onMessage: () => firstFrameResolve(),
      onClose: () => {
        stream1Closed = true;
      },
    });

    await Promise.all([stream1Opened, firstFrame]);
    assert.equal(createdSessions.length, 1);

    // Server sends GOAWAY on session 1 while stream 1 stays open (draining session 1)
    const goawaySeen = new Promise<void>((resolve) => {
      createdSessions[0].once('goaway', () => resolve());
    });
    serverSession1!.goaway(http2.constants.NGHTTP2_NO_ERROR);
    await goawaySeen;

    // A new unary call opens session 2, displacing session 1 from the `session` slot
    const info = await transport.unary<{ daemonVersion: string }>('GetDaemonInfo', {});
    assert.equal(info.daemonVersion, '3.35.11');
    assert.equal(createdSessions.length, 2);
    assert.equal(createdSessions[0].destroyed, false, 'session 1 is still draining before close()');
    assert.equal(createdSessions[1].destroyed, false, 'session 2 is active before close()');

    transport.close();

    assert.equal(stream1Closed, true);
    assert.equal(createdSessions[0].destroyed, true, 'close() must destroy goaway-displaced draining session');
    assert.equal(createdSessions[1].destroyed, true, 'close() must destroy active current session');
  });

  it('destroys streams and all HTTP/2 sessions even when a stream onClose callback throws', async () => {
    let openedCount = 0;
    let bothOpenedResolve!: () => void;
    const bothOpened = new Promise<void>((resolve) => {
      bothOpenedResolve = resolve;
    });

    // Verify direct handle.close() also destroys the underlying stream before invoking a throwing onClose
    let directStreamClosedOnServer = false;
    let directMsgResolve!: () => void;
    const directMsg = new Promise<void>((resolve) => {
      directMsgResolve = resolve;
    });
    const prevHandler = async (stream: http2.ServerHttp2Stream) => {
      await readStreamBody(stream);
      stream.on('close', () => {
        directStreamClosedOnServer = true;
      });
      stream.respond({ ':status': 200, 'content-type': 'application/connect+json' });
      stream.write(encodeFrame({ keepalive: {} }, 0));
    };
    srv.setHandler(prevHandler);

    const directTransport = createHttp2SocketTransport(srv.socketPath);
    try {
      const directHandle = directTransport.openStream('WatchSessions', { allWorkspaces: true }, {
        onMessage: () => directMsgResolve(),
        onClose: () => {
          throw new Error('boom in direct handle.close()');
        },
      });
      await directMsg;
      assert.throws(() => directHandle.close(), /boom in direct handle\.close/);
      await new Promise(resolve => setTimeout(resolve, 25));
      assert.equal(directStreamClosedOnServer, true, 'stream must still be destroyed before throwing onClose');
    }
    finally {
      directTransport.close();
    }

    // Now verify transport.close() with two open streams when stream 1's onClose throws
    srv.setHandler(async (stream) => {
      await readStreamBody(stream);
      stream.respond({ ':status': 200, 'content-type': 'application/connect+json' });
      stream.write(encodeFrame({ keepalive: {} }, 0));
      openedCount++;
      if (openedCount === 2)
        bothOpenedResolve();
    });

    const createdSessions: ClientHttp2Session[] = [];
    const transport = createHttp2SocketTransport(srv.socketPath, {
      connect: (path) => {
        const s = http2.connect('http://localhost', {
          createConnection: () => net.connect(path),
        });
        createdSessions.push(s);
        return s;
      },
    });

    let msgCount = 0;
    let bothMessagesResolve!: () => void;
    const bothMessages = new Promise<void>((resolve) => {
      bothMessagesResolve = resolve;
    });
    let secondStreamClosed = false;

    transport.openStream('WatchSessions', { allWorkspaces: true }, {
      onMessage: () => {
        msgCount++;
        if (msgCount === 2)
          bothMessagesResolve();
      },
      onClose: () => {
        throw new Error('boom in stream 1 onClose');
      },
    });
    transport.openStream('WatchSessionInteractions', { sessionId: 's1' }, {
      onMessage: () => {
        msgCount++;
        if (msgCount === 2)
          bothMessagesResolve();
      },
      onClose: () => {
        secondStreamClosed = true;
      },
    });

    await Promise.all([bothOpened, bothMessages]);
    assert.equal(createdSessions.length, 1);

    // Must not skip cancelling stream 2 or destroying the HTTP/2 session
    assert.doesNotThrow(() => transport.close());
    assert.equal(secondStreamClosed, true, 'remaining streams must still close when an earlier onClose throws');
    assert.equal(createdSessions[0].destroyed, true, 'HTTP/2 session must still be destroyed when onClose throws');
  });

  it('sends maxResponseBytes in GetSessionBlobs JSON body without shrinking the 64 MiB HTTP cap', async () => {
    let seenBody: Record<string, unknown> | undefined;
    srv.setHandler(async (stream) => {
      seenBody = JSON.parse((await readStreamBody(stream)).toString('utf8')) as Record<string, unknown>;
      stream.respond({ ':status': 200, 'content-type': 'application/json' });
      // Base64 + JSON framing exceeds raw maxResponseBytes=128 (~240 bytes wire payload)
      stream.end(JSON.stringify({
        blobs: [{ blobId: 'b1', data: Buffer.alloc(120, 0x41).toString('base64') }],
        remainingBlobIds: ['b2'],
      }));
    });

    const daemon: GrokBuildDaemon = {
      pid: 42,
      cursorVersion: '3.35.11',
      endpoint: { kind: 'unix', path: srv.socketPath },
      rootPath: tmpdir(),
    };
    const client = new GrokBuildClient({ daemon });
    try {
      const res = await client.getSessionBlobs('s1', ['b1', 'b2'], { maxResponseBytes: 128 });
      assert.deepEqual(seenBody, {
        sessionId: 's1',
        blobIds: ['b1', 'b2'],
        maxResponseBytes: '128',
      });
      assert.equal(res.blobs.length, 1);
      assert.deepEqual(res.remainingBlobIds, ['b2']);
    }
    finally {
      client.close();
    }
  });

  it('keeps the shared HTTP/2 session usable after closing a single stream handle', async () => {
    srv.setHandler(async (stream, headers) => {
      await readStreamBody(stream);
      if (headers[':path'] === '/agent.v1.AgentHostService/WatchSessions') {
        stream.respond({ ':status': 200, 'content-type': 'application/connect+json' });
        stream.write(encodeFrame({ snapshot: { sessions: [] } }, 0));
        return;
      }
      stream.respond({ ':status': 200, 'content-type': 'application/json' });
      stream.end(JSON.stringify({ daemonVersion: '3.35.11' }));
    });

    const beforeSessions = srv.sessionCount();
    const daemon: GrokBuildDaemon = {
      pid: 42,
      cursorVersion: '3.35.11',
      endpoint: { kind: 'unix', path: srv.socketPath },
      rootPath: tmpdir(),
    };
    const client = new GrokBuildClient({ daemon });
    try {
      let handle!: StreamHandle;
      await new Promise<void>((resolve) => {
        handle = client.watchSessions({
          onMessage: () => {
            handle.close();
          },
          onClose: () => resolve(),
        });
      });

      const info = await client.getDaemonInfo();
      assert.equal(info.daemonVersion, '3.35.11');
      assert.equal(srv.sessionCount() - beforeSessions, 1);
    }
    finally {
      client.close();
    }
  });
});

interface RecordedUnaryCall {
  method: string;
  body: Record<string, unknown>;
  opts?: UnaryCallOptions;
}

interface RecordedStreamCall {
  method: string;
  body: Record<string, unknown>;
  handlers: StreamHandlers<unknown>;
  opts?: StreamCallOptions;
}

function createMockTransport(handlers?: {
  unary?: (method: string, body: Record<string, unknown>, opts?: UnaryCallOptions) => Promise<unknown> | unknown;
}) {
  const unaryCalls: RecordedUnaryCall[] = [];
  const streamCalls: RecordedStreamCall[] = [];
  let closed = false;

  const transport: GrokBuildTransport = {
    async unary<Res = unknown>(
      method: string,
      body: Record<string, unknown>,
      opts?: UnaryCallOptions,
    ): Promise<Res> {
      unaryCalls.push({ method, body, opts });
      if (handlers?.unary)
        return await handlers.unary(method, body, opts) as Res;
      return {} as Res;
    },
    openStream<Event = unknown>(
      method: string,
      body: Record<string, unknown>,
      streamHandlers: StreamHandlers<Event>,
      opts?: StreamCallOptions,
    ): StreamHandle {
      streamCalls.push({
        method,
        body,
        handlers: streamHandlers as StreamHandlers<unknown>,
        opts,
      });
      return { close: () => {} };
    },
    close() {
      closed = true;
    },
  };

  return {
    transport,
    unaryCalls,
    streamCalls,
    isClosed: () => closed,
  };
}

describe('GrokBuildClient', () => {
  it('accepts { transport } without daemon and also accepts { daemon, transport }', () => {
    const mock1 = createMockTransport();
    const clientOnlyTransport = new GrokBuildClient({ transport: mock1.transport });
    clientOnlyTransport.close();
    assert.equal(mock1.isClosed(), true);

    const daemon: GrokBuildDaemon = {
      pid: 100,
      cursorVersion: '3.35.11',
      endpoint: { kind: 'unix', path: '/tmp/fake.sock' },
      rootPath: '/tmp',
    };
    const mock2 = createMockTransport();
    const clientWithDaemon = new GrokBuildClient({ daemon, transport: mock2.transport });
    clientWithDaemon.close();
    assert.equal(mock2.isClosed(), true);
  });

  it('getDaemonInfo sends desiredLocalLoopEnabled=true and retries once with false on local_loop_enabled mismatch', async () => {
    let calls = 0;
    const mock = createMockTransport({
      unary: () => {
        calls++;
        if (calls === 1) {
          throw new GrokBuildError('failed_precondition: local_loop_enabled mismatch (daemon=false)', {
            code: 'failed_precondition',
            status: 400,
          });
        }
        return {
          daemonVersion: '3.35.11',
          processPid: 58919,
          runningSessionCount: 1,
          capabilities: ['agent_host'],
        };
      },
    });
    const client = new GrokBuildClient({ transport: mock.transport });

    const info = await client.getDaemonInfo();

    assert.equal(info.daemonVersion, '3.35.11');
    assert.equal(info.processPid, 58919);
    assert.equal(mock.unaryCalls.length, 2);
    assert.equal(mock.unaryCalls[0].method, 'GetDaemonInfo');
    assert.deepEqual(mock.unaryCalls[0].body, {
      expectedApiSchemaRevision: '1',
      allowNewerSchema: true,
      desiredLocalLoopEnabled: true,
    });
    assert.deepEqual(mock.unaryCalls[1].body, {
      expectedApiSchemaRevision: '1',
      allowNewerSchema: true,
      desiredLocalLoopEnabled: false,
    });
  });

  it('getDaemonInfo does not retry on non-mismatch errors and does not retry more than once', async () => {
    const mockTransient = createMockTransport({
      unary: () => {
        throw new GrokBuildTransientError('unavailable');
      },
    });
    const c1 = new GrokBuildClient({ transport: mockTransient.transport });
    await assert.rejects(c1.getDaemonInfo(), err => err instanceof GrokBuildTransientError);
    assert.equal(mockTransient.unaryCalls.length, 1);

    const mockAlwaysMismatch = createMockTransport({
      unary: () => {
        throw new GrokBuildError('local_loop_enabled mismatch', { code: 'failed_precondition', status: 400 });
      },
    });
    const c2 = new GrokBuildClient({ transport: mockAlwaysMismatch.transport });
    await assert.rejects(c2.getDaemonInfo(), err => err instanceof GrokBuildError);
    assert.equal(mockAlwaysMismatch.unaryCalls.length, 2);
  });

  it('formats all RPC bodies correctly and NEVER includes clientInstanceId in non-ownership requests', async () => {
    const mock = createMockTransport({
      unary: (method) => {
        switch (method) {
          case 'GetDaemonInfo':
            return { daemonVersion: '3.35.11' };
          case 'ListSessions':
            return { sessions: [{ sessionId: 's1', status: 'IDLE' }] };
          case 'ListModels':
            return { defaultModelId: 'auto-smart', models: [{ modelId: 'auto-smart', displayName: 'Auto' }] };
          case 'GetSessionBlobs':
            return { blobs: [{ blobId: 'b1', data: 'AQID' }] };
          case 'PushAgentHostSessionPermissions':
            return { accepted: true };
          case 'SendMessage':
          case 'SendAction':
            return { turnId: 't1', deliveredAs: 'AGENT_HOST_SEND_DELIVERY_START' };
          case 'InterruptTurn':
            return { interrupted: true };
          case 'RespondToInteraction':
            return { status: 'AGENT_HOST_INTERACTION_RESPONSE_STATUS_OK' };
          default:
            return {};
        }
      },
    });
    const client = new GrokBuildClient({ transport: mock.transport });
    const ac = new AbortController();

    await client.getDaemonInfo({ signal: ac.signal });
    const sessions = await client.listSessions({
      limit: 200,
      updatedBeforeMs: '1700000000000',
      updatedBeforeSessionId: 's0',
      includeChildren: true,
      signal: ac.signal,
    });
    assert.equal(sessions.length, 1);

    const models = await client.listModels({ refresh: true, signal: ac.signal });
    assert.equal(models.defaultModelId, 'auto-smart');
    assert.equal(models.models.length, 1);

    const blobs = await client.getSessionBlobs('s1', ['b1'], { maxResponseBytes: 4096, signal: ac.signal });
    assert.equal(blobs.blobs.length, 1);

    await client.createSession('s-new', ['/repo/a']);
    await client.createSession('s-empty');
    await client.createSession('s-owned', ['/repo/a'], { clientInstanceId: 'desktop-win-uuid' });
    const permRes = await client.pushSessionPermissions({
      sessionId: 's-owned',
      clientInstanceId: 'desktop-win-uuid',
    });
    assert.equal(permRes.accepted, true);
    await client.setSessionTitle('s-new', 'First message title');
    await client.setSessionTitle('s-new', '   ');

    const sendRes = await client.sendMessage({
      sessionId: 's1',
      text: 'hello',
      modelId: 'grok-4.7',
      requestedModel: { modelId: 'grok-4.7', maxMode: false, parameters: [{ id: 'effort', value: 'high' }] },
      messageId: 'm1',
    });
    assert.equal(sendRes.turnId, 't1');

    const actionRes = await client.sendAction({
      sessionId: 's1',
      text: 'plan this',
      mode: 'AGENT_MODE_PLAN',
      messageId: 'm2',
      modelId: 'grok-4.7',
      requestedModel: { modelId: 'grok-4.7', maxMode: false, parameters: [{ id: 'effort', value: 'high' }] },
      requestContextDecoration: { smartModeClassifierAutoModeEnabled: true },
    });
    assert.equal(actionRes.turnId, 't1');

    const interruptRes = await client.interruptTurn('s1', 't1', 'Cancelled from Lifeline');
    assert.equal(interruptRes.interrupted, true);

    const respondRes = await client.respondToInteraction({
      sessionId: 's1',
      interactionId: 'int-1',
      clientInstanceId: 'must-be-stripped',
      execApproval: { approved: true, answeredByThePerson: true },
    });
    assert.equal(respondRes.status, 'AGENT_HOST_INTERACTION_RESPONSE_STATUS_OK');

    await client.deleteSession('s-new');

    const watchSessionsHandlers: StreamHandlers<GrokBuildWatchSessionsEvent> = { onMessage: () => {} };
    client.watchSessions(watchSessionsHandlers);

    const attachHandlers: StreamHandlers<GrokBuildAttachEvent> = { onMessage: () => {} };
    client.attachSession('s1', attachHandlers);
    client.attachSession('s1', attachHandlers, { includeSavedConversationState: false });

    const watchInteractionsHandlers: StreamHandlers<GrokBuildWatchInteractionsEvent> = { onMessage: () => {} };
    client.watchSessionInteractions('s1', watchInteractionsHandlers);

    // Check key request shapes
    const byMethod = (m: string) => mock.unaryCalls.filter(c => c.method === m);

    assert.deepEqual(byMethod('ListSessions')[0].body, {
      allWorkspaces: true,
      limit: 200,
      updatedBeforeMs: '1700000000000',
      updatedBeforeSessionId: 's0',
      includeChildren: true,
    });
    assert.deepEqual(byMethod('GetSessionBlobs')[0].body, {
      sessionId: 's1',
      blobIds: ['b1'],
      maxResponseBytes: '4096',
    });
    assert.equal(byMethod('GetSessionBlobs')[0].opts?.maxBytes, undefined);
    assert.equal(byMethod('GetSessionBlobs')[0].opts?.signal, ac.signal);

    assert.deepEqual(byMethod('CreateSession')[0].body, {
      sessionId: 's-new',
      sessionOptions: { workspacePaths: ['/repo/a'] },
    });
    assert.deepEqual(byMethod('CreateSession')[1].body, {
      sessionId: 's-empty',
    });
    assert.deepEqual(byMethod('CreateSession')[2].body, {
      sessionId: 's-owned',
      clientInstanceId: 'desktop-win-uuid',
      sessionOptions: { workspacePaths: ['/repo/a'] },
    });
    assert.deepEqual(byMethod('PushAgentHostSessionPermissions')[0].body, {
      sessionId: 's-owned',
      clientInstanceId: 'desktop-win-uuid',
      permissions: {
        allow: [],
        deny: [],
        approvalMode: 'AGENT_EXEC_APPROVAL_MODE_ALLOWLIST',
        readBoundary: 'AGENT_READ_BOUNDARY_SYSTEM',
        userConfiguredPolicy: {
          type: 'TYPE_WORKSPACE_READWRITE',
          readBoundary: 'READ_BOUNDARY_MODE_SYSTEM',
          networkAccess: false,
        },
        smartAllowlistEnabled: true,
        replaceLists: false,
      },
    });
    assert.equal(byMethod('SetSessionTitle').length, 1);
    assert.deepEqual(byMethod('SetSessionTitle')[0].body, {
      sessionId: 's-new',
      title: 'First message title',
    });

    assert.deepEqual(byMethod('SendAction')[0].body, {
      sessionId: 's1',
      action: {
        userMessageAction: {
          userMessage: {
            text: 'plan this',
            messageId: 'm2',
            mode: 'AGENT_MODE_PLAN',
          },
        },
      },
      modelId: 'grok-4.7',
      requestedModel: { modelId: 'grok-4.7', maxMode: false, parameters: [{ id: 'effort', value: 'high' }] },
      requestContextDecoration: { smartModeClassifierAutoModeEnabled: true },
    });

    assert.deepEqual(byMethod('InterruptTurn')[0].body, {
      sessionId: 's1',
      turnId: 't1',
      reason: 'Cancelled from Lifeline',
    });

    assert.deepEqual(byMethod('DeleteSession')[0].body, { sessionId: 's-new' });

    assert.equal(mock.streamCalls.length, 4);
    assert.deepEqual(mock.streamCalls[0].body, { allWorkspaces: true });
    assert.equal(mock.streamCalls[0].method, 'WatchSessions');
    assert.deepEqual(mock.streamCalls[1].body, { sessionId: 's1', includeSavedConversationState: true });
    assert.equal(mock.streamCalls[1].method, 'AttachSession');
    assert.deepEqual(mock.streamCalls[2].body, { sessionId: 's1', includeSavedConversationState: false });
    assert.deepEqual(mock.streamCalls[3].body, { sessionId: 's1' });
    assert.equal(mock.streamCalls[3].method, 'WatchSessionInteractions');

    // Hard invariant: NO non-ownership RPC body (unary or streaming) may EVER include clientInstanceId
    for (const call of [...mock.unaryCalls, ...mock.streamCalls]) {
      if (call.method === 'PushAgentHostSessionPermissions')
        continue;
      if (call.method === 'CreateSession' && call.body.sessionId === 's-owned')
        continue;
      assert.equal(
        containsKeyDeep(call.body, 'clientInstanceId'),
        false,
        `${call.method} must never include clientInstanceId`,
      );
    }
  });

  it('normalizes proto3-omitted empty repeated fields to empty arrays', async () => {
    const mock = createMockTransport({
      unary: () => ({}),
    });
    const client = new GrokBuildClient({ transport: mock.transport });

    assert.deepEqual(await client.listSessions(), []);
    assert.deepEqual((await client.listModels()).models, []);
    assert.deepEqual((await client.getSessionBlobs('s1', [])).blobs, []);
  });

  it('rejects malformed non-object or non-array responses with GrokBuildError', async () => {
    const nullClient = new GrokBuildClient({
      transport: createMockTransport({ unary: () => null }).transport,
    });
    await assert.rejects(nullClient.getDaemonInfo(), err => err instanceof GrokBuildError);

    const badSessionsClient = new GrokBuildClient({
      transport: createMockTransport({ unary: () => ({ sessions: 'not-an-array' }) }).transport,
    });
    await assert.rejects(badSessionsClient.listSessions(), err => err instanceof GrokBuildError);

    const badModelsClient = new GrokBuildClient({
      transport: createMockTransport({ unary: () => ({ models: 123 }) }).transport,
    });
    await assert.rejects(badModelsClient.listModels(), err => err instanceof GrokBuildError);

    const badBlobsClient = new GrokBuildClient({
      transport: createMockTransport({ unary: () => ({ blobs: {} }) }).transport,
    });
    await assert.rejects(badBlobsClient.getSessionBlobs('s1', ['b1']), err => err instanceof GrokBuildError);
  });
});
