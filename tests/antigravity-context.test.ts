import type { HubStep, HubTransport } from '../packages/agent/src/drivers/antigravity/client.js';
import type { HubDaemon } from '../packages/agent/src/drivers/antigravity/discovery.js';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { HubCertError, HubTooLargeError } from '../packages/agent/src/drivers/antigravity/client.js';
import { createHubContext, getHubContext } from '../packages/agent/src/drivers/antigravity/context.js';

const LIST_PATH = '/product.v1.ConversationService/ListConversations';
const GET_PATH = '/product.v1.ConversationService/GetConversation';
const TRAJECTORIES_PATH = '/exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories';
const STEPS_PATH = '/exa.language_server_pb.LanguageServerService/GetCascadeTrajectorySteps';
const DAEMON_DIR = join(homedir(), '.gemini', 'antigravity', 'daemon');

type RequestBody = Record<string, unknown>;

interface FakeHubState {
  conversations: Array<{ id: string; annotations?: { title?: string } }>;
  summaries: Record<string, { stepCount?: number; lastModifiedTime?: string }>;
  steps: Record<string, HubStep[]>;
  missing: Set<string>;
  failHeads: boolean;
  failSteps: Set<string>;
}

interface FakeHub {
  state: FakeHubState;
  calls: Array<{ path: string; body: RequestBody }>;
  /** Each STEPS request consumes one gate and waits for it before responding. */
  gates: Array<Promise<void>>;
  transport: HubTransport;
}

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
}

function defer(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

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

function step(type: string, status = 'CORTEX_STEP_STATUS_DONE'): HubStep {
  return { type, status };
}

function explicitStep(index: number, status = 'CORTEX_STEP_STATUS_DONE'): HubStep {
  return {
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status,
    metadata: { sourceTrajectoryStepInfo: { stepIndex: index } },
  };
}

function createFakeHub(init: Partial<FakeHubState> = {}): FakeHub {
  const state: FakeHubState = {
    conversations: [{ id: 'c1', annotations: { title: 'One' } }],
    summaries: { c1: { stepCount: 3, lastModifiedTime: 't0' } },
    steps: { c1: [step('CORTEX_STEP_TYPE_USER_INPUT'), step('CORTEX_STEP_TYPE_PLANNER_RESPONSE'), step('CORTEX_STEP_TYPE_RUN_COMMAND')] },
    missing: new Set(),
    failHeads: false,
    failSteps: new Set(),
    ...init,
  };
  const calls: FakeHub['calls'] = [];
  const gates: Array<Promise<void>> = [];

  const transport: HubTransport = {
    request: async (opts) => {
      const body: RequestBody = opts.body.length > 0 ? JSON.parse(opts.body) as RequestBody : {};
      calls.push({ path: opts.path, body });

      if (opts.path === LIST_PATH) {
        if (state.failHeads)
          return { status: 400, body: '' };
        return { status: 200, body: JSON.stringify({ conversations: state.conversations }) };
      }
      if (opts.path === TRAJECTORIES_PATH) {
        if (state.failHeads)
          return { status: 400, body: '' };
        return { status: 200, body: JSON.stringify({ trajectorySummaries: state.summaries }) };
      }
      if (opts.path === STEPS_PATH) {
        const gate = gates.shift();
        if (gate !== undefined)
          await gate;
        const cid = String(body.cascadeId);
        if (state.missing.has(cid))
          return { status: 404, body: '' };
        if (state.failSteps.has(cid))
          return { status: 400, body: '' };
        const all = state.steps[cid] ?? [];
        const offset = typeof body.stepOffset === 'number' ? body.stepOffset : 0;
        return { status: 200, body: JSON.stringify({ steps: all.slice(offset) }) };
      }
      return { status: 404, body: '' };
    },
  };

  return { state, calls, gates, transport };
}

function stepBodies(calls: FakeHub['calls']): RequestBody[] {
  return calls.filter(call => call.path === STEPS_PATH).map(call => call.body);
}

function listCount(calls: FakeHub['calls']): number {
  return calls.filter(call => call.path === LIST_PATH).length;
}

describe('HubContext', () => {
  it('starts with null snapshots, signal 0, and an offline health sentinel', () => {
    const fake = createFakeHub();
    const ctx = createHubContext({ discover: () => null, transport: fake.transport, now: () => 0 });

    assert.equal(ctx.headsSnapshot(), null);
    assert.equal(ctx.stepsSnapshot('c1'), null);
    assert.equal(ctx.signal(), 0);
    assert.equal(ctx.client(), null);
    assert.deepEqual([...ctx.knownMissing()], []);

    const health = ctx.health();
    assert.equal(health.ok, false);
    assert.equal(health.rootPath, join(DAEMON_DIR, '__offline__'));
    assert.equal(existsSync(health.rootPath), false);
    assert.match(health.error ?? '', /not running/i);
  });

  it('writes a heads snapshot, bumps signal once, and keeps the signal stable for identical data', async () => {
    let now = 0;
    const fake = createFakeHub();
    const ctx = createHubContext({ discover: () => makeDaemon(), transport: fake.transport, now: () => now });

    const first = await ctx.refreshHeads();
    assert.equal(first?.conversations.length, 1);
    assert.equal(ctx.headsSnapshot()?.conversations[0].id, 'c1');
    assert.equal(ctx.headsSnapshot()?.summaries.c1.stepCount, 3);
    assert.equal(ctx.signal(), 1);

    now += 1_000;
    const second = await ctx.refreshHeads();
    assert.equal(second?.conversations.length, 1);
    assert.equal(listCount(fake.calls), 2);
    assert.equal(ctx.signal(), 1);
  });

  it('bumps signal when the heads content changes', async () => {
    let now = 0;
    const fake = createFakeHub();
    const ctx = createHubContext({ discover: () => makeDaemon(), transport: fake.transport, now: () => now });

    await ctx.refreshHeads();
    fake.state.conversations[0] = { id: 'c1', annotations: { title: 'Renamed' } };
    now += 1_000;
    await ctx.refreshHeads();

    assert.equal(ctx.headsSnapshot()?.conversations[0].annotations?.title, 'Renamed');
    assert.equal(ctx.signal(), 2);
  });

  it('bumps signal when heads clears a knownMissing id without changing its content', async () => {
    let now = 0;
    const fake = createFakeHub();
    const ctx = createHubContext({ discover: () => makeDaemon(), transport: fake.transport, now: () => now });

    await ctx.refreshHeads();
    fake.state.missing.add('c1');
    assert.equal(await ctx.refreshSteps('c1'), null);
    assert.ok(ctx.knownMissing().has('c1'));
    assert.equal(ctx.signal(), 2);

    now += 1_000;
    await ctx.refreshHeads();

    assert.equal(ctx.knownMissing().has('c1'), false);
    assert.equal(ctx.signal(), 3);
  });

  it('keeps the old heads snapshot when a refresh fails', async () => {
    let now = 0;
    const fake = createFakeHub();
    const ctx = createHubContext({ discover: () => makeDaemon(), transport: fake.transport, now: () => now });

    await ctx.refreshHeads();
    const before = ctx.headsSnapshot();
    const signalBefore = ctx.signal();

    fake.state.failHeads = true;
    now += 1_000;
    assert.equal(await ctx.refreshHeads(), null);
    assert.equal(ctx.headsSnapshot(), before);
    assert.equal(ctx.signal(), signalBefore);
  });

  it('reads steps with offset 0 first and stamps a stable idx on every cached step', async () => {
    const fake = createFakeHub();
    const ctx = createHubContext({ discover: () => makeDaemon(), transport: fake.transport, now: () => 0 });

    const steps = await ctx.refreshSteps('c1');

    assert.equal(steps?.length, 3);
    assert.deepEqual(stepBodies(fake.calls), [{ cascadeId: 'c1', stepOffset: 0 }]);
    assert.deepEqual(ctx.stepsSnapshot('c1')?.map(item => item.idx), [0, 1, 2]);
    assert.equal(ctx.signal(), 1);
  });

  it('prefers metadata.sourceTrajectoryStepInfo.stepIndex over the array position', async () => {
    const fake = createFakeHub({ steps: { c1: [explicitStep(7), explicitStep(9)] } });
    const ctx = createHubContext({ discover: () => makeDaemon(), transport: fake.transport, now: () => 0 });

    await ctx.refreshSteps('c1');

    assert.deepEqual(ctx.stepsSnapshot('c1')?.map(item => item.idx), [7, 9]);
  });

  it('walks a fallback index past an explicit one', async () => {
    const fake = createFakeHub({ steps: { c1: [explicitStep(1), step('FALLBACK')] } });
    const ctx = createHubContext({ discover: () => makeDaemon(), transport: fake.transport, now: () => 0 });

    await ctx.refreshSteps('c1');

    assert.deepEqual(ctx.stepsSnapshot('c1')?.map(item => item.idx), [1, 2]);
  });

  it('walks duplicate explicit indexes forward instead of dropping a step', async () => {
    const fake = createFakeHub({ steps: { c1: [explicitStep(4), explicitStep(4)] } });
    const ctx = createHubContext({ discover: () => makeDaemon(), transport: fake.transport, now: () => 0 });

    await ctx.refreshSteps('c1');

    assert.equal(ctx.stepsSnapshot('c1')?.length, 2);
    assert.deepEqual(ctx.stepsSnapshot('c1')?.map(item => item.idx), [4, 5]);
  });

  it('ignores negative and fractional explicit indexes', async () => {
    const fake = createFakeHub({ steps: { c1: [explicitStep(-1), explicitStep(1.5)] } });
    const ctx = createHubContext({ discover: () => makeDaemon(), transport: fake.transport, now: () => 0 });

    await ctx.refreshSteps('c1');

    assert.deepEqual(ctx.stepsSnapshot('c1')?.map(item => item.idx), [0, 1]);
  });

  it('reads the tail from lastCount - 20 and merges by idx', async () => {
    let now = 0;
    const all = Array.from({ length: 30 }, (_, index) => explicitStep(index));
    const fake = createFakeHub({ steps: { c1: all } });
    const ctx = createHubContext({ discover: () => makeDaemon(), transport: fake.transport, now: () => now });

    await ctx.refreshSteps('c1');
    assert.equal(ctx.stepsSnapshot('c1')?.length, 30);
    assert.equal(ctx.signal(), 1);

    all[20] = explicitStep(20, 'CORTEX_STEP_STATUS_RUNNING');
    all.push(explicitStep(30), explicitStep(31));
    now += 1_000;
    const merged = await ctx.refreshSteps('c1', { tail: true });

    assert.deepEqual(stepBodies(fake.calls).at(-1), { cascadeId: 'c1', stepOffset: 10 });
    assert.equal(merged?.length, 32);
    assert.equal(ctx.stepsSnapshot('c1')?.[20].status, 'CORTEX_STEP_STATUS_RUNNING');
    assert.deepEqual(ctx.stepsSnapshot('c1')?.map(item => item.idx), Array.from({ length: 32 }, (_, index) => index));
    assert.equal(ctx.signal(), 2);
  });

  it('does not bump signal when a tail read returns unchanged steps', async () => {
    let now = 0;
    const all = Array.from({ length: 30 }, (_, index) => step(`S${index}`));
    const fake = createFakeHub({ steps: { c1: all } });
    const ctx = createHubContext({ discover: () => makeDaemon(), transport: fake.transport, now: () => now });

    await ctx.refreshSteps('c1');
    const first = ctx.stepsSnapshot('c1');
    now += 1_000;
    await ctx.refreshSteps('c1', { tail: true });

    assert.equal(ctx.signal(), 1);
    assert.equal(ctx.stepsSnapshot('c1'), first);
    assert.deepEqual(stepBodies(fake.calls).at(-1), { cascadeId: 'c1', stepOffset: 10 });
  });

  it('re-reads from offset 0 when a tail request returns no steps', async () => {
    let now = 0;
    const all = Array.from({ length: 30 }, (_, index) => step(`S${index}`));
    const fake = createFakeHub({ steps: { c1: all } });
    const ctx = createHubContext({ discover: () => makeDaemon(), transport: fake.transport, now: () => now });

    await ctx.refreshSteps('c1');
    fake.state.steps.c1 = all.slice(0, 5);
    now += 1_000;
    const result = await ctx.refreshSteps('c1', { tail: true });

    assert.equal(result?.length, 5);
    assert.deepEqual(stepBodies(fake.calls).slice(-2), [
      { cascadeId: 'c1', stepOffset: 10 },
      { cascadeId: 'c1', stepOffset: 0 },
    ]);
    assert.deepEqual(ctx.stepsSnapshot('c1')?.map(item => item.idx), [0, 1, 2, 3, 4]);
  });

  it('re-reads from offset 0 when the heads summary reports a smaller stepCount', async () => {
    let now = 0;
    const all = Array.from({ length: 30 }, (_, index) => step(`S${index}`));
    const fake = createFakeHub({ summaries: { c1: { stepCount: 30 } }, steps: { c1: all } });
    const ctx = createHubContext({ discover: () => makeDaemon(), transport: fake.transport, now: () => now });

    await ctx.refreshHeads();
    await ctx.refreshSteps('c1');
    fake.state.steps.c1 = all.slice(0, 5);
    fake.state.summaries.c1 = { stepCount: 5 };
    now += 2_000;
    await ctx.refreshHeads();

    const before = stepBodies(fake.calls).length;
    const result = await ctx.refreshSteps('c1', { tail: true });

    assert.equal(result?.length, 5);
    assert.equal(stepBodies(fake.calls).length, before + 1);
    assert.deepEqual(stepBodies(fake.calls).at(-1), { cascadeId: 'c1', stepOffset: 0 });
    assert.deepEqual(ctx.stepsSnapshot('c1')?.map(item => item.idx), [0, 1, 2, 3, 4]);
  });

  it('records a 404 as knownMissing and clears it when the id shows up in heads', async () => {
    let now = 0;
    const fake = createFakeHub({
      conversations: [],
      summaries: {},
      missing: new Set(['gone']),
    });
    const ctx = createHubContext({ discover: () => makeDaemon(), transport: fake.transport, now: () => now });

    assert.equal(await ctx.refreshSteps('gone'), null);
    assert.ok(ctx.knownMissing().has('gone'));

    fake.state.conversations = [{ id: 'gone' }];
    fake.state.summaries = { gone: { stepCount: 1 } };
    now += 1_000;
    await ctx.refreshHeads();

    assert.equal(ctx.knownMissing().has('gone'), false);
  });

  it('evicts the cached steps when a refresh returns 404', async () => {
    let now = 0;
    const fake = createFakeHub();
    const ctx = createHubContext({ discover: () => makeDaemon(), transport: fake.transport, now: () => now });

    await ctx.refreshSteps('c1');
    fake.state.missing.add('c1');
    now += 1_000;
    assert.equal(await ctx.refreshSteps('c1'), null);

    assert.equal(ctx.stepsSnapshot('c1'), null);
    assert.ok(ctx.knownMissing().has('c1'));
    assert.equal(ctx.signal(), 2);
  });

  it('markMissing records an id, evicts its steps, and bumps signal once', async () => {
    let now = 0;
    const fake = createFakeHub();
    const ctx = createHubContext({ discover: () => makeDaemon(), transport: fake.transport, now: () => now });

    await ctx.refreshHeads();
    await ctx.refreshSteps('c1');
    const before = ctx.signal();

    ctx.markMissing('c1');

    assert.ok(ctx.knownMissing().has('c1'));
    assert.equal(ctx.stepsSnapshot('c1'), null);
    assert.equal(ctx.headsSnapshot()?.conversations.length, 1);
    assert.equal(ctx.signal(), before + 1);

    ctx.markMissing('c1');
    assert.equal(ctx.signal(), before + 1);

    now += 1_000;
    await ctx.refreshHeads();
    assert.equal(ctx.knownMissing().has('c1'), false);
    assert.equal(ctx.signal(), before + 2);
  });

  it('keeps the old steps snapshot when a refresh fails for a non-404 reason', async () => {
    let now = 0;
    const fake = createFakeHub();
    const ctx = createHubContext({ discover: () => makeDaemon(), transport: fake.transport, now: () => now });

    await ctx.refreshSteps('c1');
    const before = ctx.stepsSnapshot('c1');
    const signalBefore = ctx.signal();

    fake.state.failSteps.add('c1');
    now += 1_000;
    assert.equal(await ctx.refreshSteps('c1'), null);
    assert.equal(ctx.stepsSnapshot('c1'), before);
    assert.equal(ctx.signal(), signalBefore);
  });

  it('invalidates one conversation or all of them without touching heads', async () => {
    const fake = createFakeHub({
      steps: {
        c1: [step('A')],
        c2: [step('B')],
      },
    });
    const ctx = createHubContext({ discover: () => makeDaemon(), transport: fake.transport, now: () => 0 });

    await ctx.refreshHeads();
    await ctx.refreshSteps('c1');
    await ctx.refreshSteps('c2');
    const signalBefore = ctx.signal();

    ctx.invalidate('c1');
    assert.equal(ctx.stepsSnapshot('c1'), null);
    assert.equal(ctx.stepsSnapshot('c2')?.length, 1);
    assert.equal(ctx.headsSnapshot()?.conversations.length, 1);
    assert.equal(ctx.signal(), signalBefore + 1);

    ctx.invalidate();
    assert.equal(ctx.stepsSnapshot('c2'), null);
    assert.equal(ctx.headsSnapshot()?.conversations.length, 1);
    assert.equal(ctx.signal(), signalBefore + 2);
  });

  it('starts a new step request after invalidate instead of joining the cancelled one', async () => {
    const fake = createFakeHub();
    const ctx = createHubContext({ discover: () => makeDaemon(), transport: fake.transport, now: () => 0 });

    const gate = defer();
    fake.gates.push(gate.promise);
    const stale = ctx.refreshSteps('c1');
    assert.equal(stepBodies(fake.calls).length, 1);

    ctx.invalidate('c1');
    const fresh = ctx.refreshSteps('c1');

    gate.resolve();
    assert.equal(await stale, null);
    assert.equal((await fresh)?.length, 3);
    assert.equal(stepBodies(fake.calls).length, 2);
  });

  it('ignores a stale 404 after invalidate and records only the current one', async () => {
    const fake = createFakeHub();
    const ctx = createHubContext({ discover: () => makeDaemon(), transport: fake.transport, now: () => 0 });

    const gate = defer();
    fake.gates.push(gate.promise);
    fake.state.missing.add('c1');
    const stale = ctx.refreshSteps('c1');

    ctx.invalidate('c1');
    gate.resolve();
    assert.equal(await stale, null);
    assert.equal(ctx.knownMissing().has('c1'), false);

    assert.equal(await ctx.refreshSteps('c1'), null);
    assert.ok(ctx.knownMissing().has('c1'));
  });

  it('does not bump signal when invalidate clears nothing', () => {
    const fake = createFakeHub();
    const ctx = createHubContext({ discover: () => null, transport: fake.transport, now: () => 0 });

    ctx.invalidate('never-cached');
    ctx.invalidate();

    assert.equal(ctx.signal(), 0);
  });

  it('clears snapshots and rebuilds the client when any daemon identity field changes', async () => {
    const patches: Array<[string, Partial<HubDaemon>]> = [
      ['pid', { pid: 999 }],
      ['httpsPort', { httpsPort: 61_000 }],
      ['httpPort', { httpPort: 61_001 }],
      ['csrfToken', { csrfToken: 'tok-2' }],
      ['path', { path: '/other/hub_50348.json' }],
    ];

    for (const [field, patch] of patches) {
      let now = 0;
      let daemon = makeDaemon();
      let factoryCalls = 0;
      const fake = createFakeHub();
      const ctx = createHubContext({
        discover: () => daemon,
        transport: () => {
          factoryCalls++;
          return fake.transport;
        },
        now: () => now,
      });

      await ctx.refreshHeads();
      await ctx.refreshSteps('c1');
      assert.equal(ctx.signal(), 2, field);
      assert.equal(factoryCalls, 1, field);

      daemon = { ...daemon, ...patch };
      now += 6_000;
      assert.ok(ctx.client(), field);
      assert.equal(ctx.headsSnapshot(), null, field);
      assert.equal(ctx.stepsSnapshot('c1'), null, field);
      assert.equal(ctx.signal(), 3, field);
      assert.equal(factoryCalls, 2, field);
    }
  });

  it('keeps snapshots and the client for the same daemon identity', async () => {
    let now = 0;
    let daemon = makeDaemon();
    let factoryCalls = 0;
    const fake = createFakeHub();
    const ctx = createHubContext({
      discover: () => daemon,
      transport: () => {
        factoryCalls++;
        return fake.transport;
      },
      now: () => now,
    });

    await ctx.refreshHeads();
    await ctx.refreshSteps('c1');
    assert.equal(factoryCalls, 1);

    daemon = { ...daemon };
    now += 6_000;
    assert.ok(ctx.client());
    assert.equal(ctx.headsSnapshot()?.conversations.length, 1);
    assert.equal(ctx.stepsSnapshot('c1')?.length, 3);
    assert.equal(ctx.signal(), 2);
    assert.equal(factoryCalls, 1);
  });

  it('serves the cache inside the TTL windows and refetches after they expire', async () => {
    let now = 0;
    const fake = createFakeHub();
    const ctx = createHubContext({ discover: () => makeDaemon(), transport: fake.transport, now: () => now });

    await ctx.refreshHeads();
    await ctx.refreshHeads();
    assert.equal(listCount(fake.calls), 1);

    await ctx.refreshSteps('c1');
    await ctx.refreshSteps('c1');
    assert.equal(stepBodies(fake.calls).length, 1);

    now += 500;
    await ctx.refreshSteps('c1');
    assert.equal(stepBodies(fake.calls).length, 2);

    now += 500;
    await ctx.refreshHeads();
    assert.equal(listCount(fake.calls), 2);
  });

  it('single-flights concurrent heads and per-conversation step refreshes', async () => {
    const fake = createFakeHub({ steps: { c1: [step('A')], c2: [step('B')] } });
    const ctx = createHubContext({ discover: () => makeDaemon(), transport: fake.transport, now: () => 0 });

    await Promise.all([ctx.refreshHeads(), ctx.refreshHeads()]);
    assert.equal(listCount(fake.calls), 1);

    await Promise.all([ctx.refreshSteps('c1'), ctx.refreshSteps('c1')]);
    assert.equal(stepBodies(fake.calls).filter(body => body.cascadeId === 'c1').length, 1);

    await Promise.all([ctx.refreshSteps('c2'), ctx.refreshSteps('c2')]);
    assert.equal(stepBodies(fake.calls).filter(body => body.cascadeId === 'c2').length, 1);
  });

  it('goes offline without dropping the cached snapshots and reuses a new client later', async () => {
    let now = 0;
    let daemon: HubDaemon | null = makeDaemon();
    const fake = createFakeHub();
    const ctx = createHubContext({ discover: () => daemon, transport: fake.transport, now: () => now });

    await ctx.refreshHeads();
    await ctx.refreshSteps('c1');

    daemon = null;
    now += 6_000;
    assert.equal(ctx.client(), null);
    assert.equal(ctx.health().ok, false);
    assert.equal(ctx.headsSnapshot()?.conversations.length, 1);
    assert.equal(ctx.stepsSnapshot('c1')?.length, 3);
    assert.equal(await ctx.refreshHeads(), null);
    assert.equal(ctx.headsSnapshot()?.conversations.length, 1);

    daemon = makeDaemon();
    now += 6_000;
    assert.ok(ctx.client());
    assert.equal(ctx.health().ok, true);
    assert.equal(ctx.health().rootPath, DAEMON_DIR);
    assert.equal(ctx.headsSnapshot()?.conversations.length, 1);
  });

  it('surfaces the last failure in offline health without leaking the token', async () => {
    let now = 0;
    let daemon: HubDaemon | null = makeDaemon({ csrfToken: 'secret-token' });
    const failing: HubTransport = {
      request: async () => {
        throw new Error('transport failed for secret-token');
      },
    };
    const ctx = createHubContext({ discover: () => daemon, transport: failing, now: () => now });

    await ctx.refreshHeads();
    daemon = null;
    now += 6_000;

    const health = ctx.health();

    assert.equal(health.ok, false);
    assert.match(health.error ?? '', /not running/i);
    assert.match(health.error ?? '', /transport failed/);
    assert.equal((health.error ?? '').includes('secret-token'), false);
  });

  it('returns the same context per IDE kind', () => {
    assert.equal(getHubContext('antigravity'), getHubContext('antigravity'));
    assert.notEqual(getHubContext('antigravity'), getHubContext('grok-build'));
  });

  it('accepts fresh heads and steps when HubClient rediscovers a restarted daemon mid-call', async () => {
    let currentDaemon = makeDaemon({ pid: 1, httpsPort: 50_001, csrfToken: 'old' });
    const fake = createFakeHub();
    let sawOldPort = false;
    const transportFactory = (): HubTransport => ({
      request: async (opts) => {
        if (opts.port === 50_001) {
          sawOldPort = true;
          // Hub restarted on a new port while the discovery cache was still throttled.
          currentDaemon = makeDaemon({ pid: 2, httpsPort: 50_002, csrfToken: 'new' });
          return { status: 401, body: '' };
        }
        return fake.transport.request(opts);
      },
    });
    const ctx = createHubContext({
      discover: () => currentDaemon,
      transport: transportFactory,
      now: () => 100,
    });

    const refreshed = await ctx.refreshHeads();
    assert.equal(sawOldPort, true);
    assert.ok(refreshed !== null);
    assert.equal(refreshed.conversations[0].id, 'c1');
    assert.equal(ctx.headsSnapshot()?.conversations[0].id, 'c1');
  });

  it('re-learns one certificate rotation on the same daemon, then refuses a second', async () => {
    const now = 0;
    const currentDaemon = makeDaemon({ pid: 1, httpsPort: 50_001 });
    const fake = createFakeHub();
    let attempt = 0;
    let failNext = false;
    const ctx = createHubContext({
      discover: () => currentDaemon,
      transport: () => {
        const id = ++attempt;
        return {
          request: async (opts) => {
            if (id === 1 || failNext) {
              failNext = false;
              throw new HubCertError(opts.host, opts.port);
            }
            return fake.transport.request(opts);
          },
        };
      },
      now: () => now,
    });

    // The first rotation drops the rejected client but allows a fresh transport
    // to learn the new certificate.
    assert.equal(await ctx.refreshHeads(), null);
    assert.equal(ctx.lastErrorFatal?.(), false);
    assert.ok(ctx.client() !== null);
    assert.ok((await ctx.refreshHeads({ force: true })) !== null);
    assert.equal(ctx.health().ok, true);

    // A second rotation on the same daemon identity is refused.
    failNext = true;
    assert.equal(await ctx.refreshHeads({ force: true }), null);
    assert.equal(ctx.client(), null);
    assert.equal(ctx.health().ok, false);
    assert.equal(ctx.lastErrorFatal?.(), true);
  });

  it('counts concurrent HubCertError calls on the same client as one rotation instead of failing closed', async () => {
    const currentDaemon = makeDaemon({ pid: 1, httpsPort: 50_001 });
    const fake = createFakeHub({ conversations: [{ id: 'c1' }], steps: { c1: [step('ok')] } });
    let attempt = 0;
    let releaseFirstClient!: () => void;
    const firstClientGate = new Promise<void>((resolve) => {
      releaseFirstClient = resolve;
    });
    let inFlightOnFirst = 0;
    let failSecond = false;

    const ctx = createHubContext({
      discover: () => currentDaemon,
      transport: () => {
        const id = ++attempt;
        return {
          request: async (opts) => {
            if (id === 1) {
              inFlightOnFirst++;
              await firstClientGate;
              throw new HubCertError(opts.host, opts.port);
            }
            if (failSecond) {
              failSecond = false;
              throw new HubCertError(opts.host, opts.port);
            }
            return fake.transport.request(opts);
          },
        };
      },
      now: () => 0,
    });

    // Launch refreshHeads and refreshSteps concurrently on client #1 before the first failure resolves.
    const headsP = ctx.refreshHeads();
    const stepsP = ctx.refreshSteps('c1');
    assert.equal(inFlightOnFirst, 2);
    releaseFirstClient();
    const [headsRes, stepsRes] = await Promise.all([headsP, stepsP]);

    assert.equal(headsRes, null);
    assert.equal(stepsRes, null);
    // Must count as ONE rotation (not two): client #2 can relearn the new cert and recover.
    assert.equal(ctx.lastErrorFatal?.(), false);
    assert.ok(ctx.client() !== null);
    assert.ok((await ctx.refreshHeads({ force: true })) !== null);
    assert.equal(ctx.health().ok, true);

    // A genuine second rotation on client #2 still fails closed.
    failSecond = true;
    assert.equal(await ctx.refreshSteps('c1', { force: true }), null);
    assert.equal(ctx.client(), null);
    assert.equal(ctx.health().ok, false);
    assert.equal(ctx.lastErrorFatal?.(), true);
  });

  it('re-learns a certificate rotation that hits during 404 GetConversation verification', async () => {
    const currentDaemon = makeDaemon({ pid: 1, httpsPort: 50_001 });
    let attempt = 0;
    let listed = false;

    const ctx = createHubContext({
      discover: () => currentDaemon,
      transport: () => {
        const id = ++attempt;
        return {
          request: async (opts) => {
            if (opts.path === LIST_PATH) {
              listed = true;
              return { status: 200, body: JSON.stringify({ conversations: [{ id: 'fresh' }] }) };
            }
            if (opts.path === TRAJECTORIES_PATH)
              return { status: 200, body: JSON.stringify({ trajectorySummaries: {} }) };
            if (opts.path === STEPS_PATH)
              return { status: 404, body: '' };
            if (opts.path === GET_PATH) {
              if (id === 1)
                throw new HubCertError(opts.host, opts.port);
              return { status: 200, body: JSON.stringify({ id: 'fresh' }) };
            }
            return { status: 404, body: '' };
          },
        };
      },
      now: () => 0,
    });

    await ctx.refreshHeads();
    assert.equal(listed, true);
    assert.equal(await ctx.refreshSteps('fresh'), null);
    assert.equal(ctx.lastErrorFatal?.(), false);
    assert.ok(ctx.client() !== null);
    assert.deepEqual(await ctx.refreshSteps('fresh', { force: true }), []);
    assert.equal(ctx.health().ok, true);
  });

  it('recovers after a certificate rejection when a new daemon appears', async () => {
    let now = 0;
    let currentDaemon = makeDaemon({ pid: 1, httpsPort: 50_001 });
    let shouldCertFail = true;
    const fake = createFakeHub();
    const ctx = createHubContext({
      discover: () => currentDaemon,
      transport: () => ({
        request: async (opts) => {
          if (shouldCertFail)
            throw new HubCertError(opts.host, opts.port);
          return fake.transport.request(opts);
        },
      }),
      now: () => now,
    });

    assert.equal(await ctx.refreshHeads(), null);
    assert.ok(ctx.client() !== null);

    // Hub restarts with a new pid/port -> client and health recover automatically.
    shouldCertFail = false;
    currentDaemon = makeDaemon({ pid: 2, httpsPort: 50_002 });
    now += 6_000;
    assert.ok(ctx.client() !== null);
    assert.ok((await ctx.refreshHeads()) !== null);
    assert.equal(ctx.health().ok, true);
  });

  it('expires heads TTL on invalidate and bypasses TTL on force refreshHeads', async () => {
    const fake = createFakeHub();
    const ctx = createHubContext({ discover: () => makeDaemon(), transport: fake.transport, now: () => 0 });

    await ctx.refreshHeads();
    assert.equal(listCount(fake.calls), 1);

    // Within TTL: cached.
    await ctx.refreshHeads();
    assert.equal(listCount(fake.calls), 1);

    // invalidate() expires heads TTL without clearing headsSnapshot.
    ctx.invalidate('c1');
    assert.equal(ctx.headsSnapshot()?.conversations.length, 1);
    await ctx.refreshHeads();
    assert.equal(listCount(fake.calls), 2);

    // force: true also bypasses TTL.
    await ctx.refreshHeads({ force: true });
    assert.equal(listCount(fake.calls), 3);
  });

  it('ignores subagent stepIndex smaller than offset/position and clears tail shrink ghosts', async () => {
    let now = 0;
    const all = Array.from({ length: 30 }, (_, index) => explicitStep(index));
    const fake = createFakeHub({ steps: { c1: all } });
    const ctx = createHubContext({ discover: () => makeDaemon(), transport: fake.transport, now: () => now });

    await ctx.refreshSteps('c1');
    assert.equal(ctx.stepsSnapshot('c1')?.length, 30);

    // Append a subagent step carrying small stepIndex=3 from a child trajectory:
    // must NOT overwrite cached step #3.
    all.push({
      type: 'CORTEX_STEP_TYPE_GENERIC',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { sourceTrajectoryStepInfo: { cascadeId: 'sub-9', stepIndex: 3 } },
    });
    now += 1_000;
    const appended = await ctx.refreshSteps('c1', { tail: true });
    assert.equal(appended?.length, 31);
    assert.equal(appended?.[3].type, 'CORTEX_STEP_TYPE_PLANNER_RESPONSE');
    assert.equal(appended?.[30].idx, 30);

    // Slight shrink (31 -> 25 steps, so tail from offset 11 returns 14 non-empty steps):
    // must detect offset + fetched.length < previousCount and re-read from 0.
    fake.state.steps.c1 = all.slice(0, 25);
    now += 1_000;
    const shrunk = await ctx.refreshSteps('c1', { tail: true });
    assert.equal(shrunk?.length, 25);
    assert.deepEqual(stepBodies(fake.calls).at(-1), { cascadeId: 'c1', stepOffset: 0 });
  });

  it('treats steps 404 as empty [] when GetConversation confirms the listed session exists, and tracks HubTooLargeError without marking missing', async () => {
    let now = 0;
    const transport: HubTransport = {
      request: async (opts) => {
        const body = JSON.parse(opts.body) as RequestBody;
        if (opts.path === LIST_PATH)
          return { status: 200, body: JSON.stringify({ conversations: [{ id: 'fresh' }, { id: 'huge' }] }) };
        if (opts.path === TRAJECTORIES_PATH)
          return { status: 200, body: JSON.stringify({ trajectorySummaries: {} }) };
        if (opts.path === GET_PATH && body.conversationId === 'fresh')
          return { status: 200, body: JSON.stringify({ id: 'fresh' }) };
        if (opts.path === STEPS_PATH && body.cascadeId === 'fresh')
          return { status: 404, body: '' };
        if (opts.path === STEPS_PATH && body.cascadeId === 'huge')
          throw new HubTooLargeError(STEPS_PATH, 64 * 1024 * 1024);
        return { status: 404, body: '' };
      },
    };
    const ctx = createHubContext({ discover: () => makeDaemon(), transport, now: () => now });

    await ctx.refreshHeads();
    const freshSteps = await ctx.refreshSteps('fresh');
    assert.deepEqual(freshSteps, []);
    assert.equal(ctx.knownMissing().has('fresh'), false);

    const hugeSteps = await ctx.refreshSteps('huge');
    assert.equal(hugeSteps, null);
    assert.equal(ctx.knownMissing().has('huge'), false);
    assert.equal(ctx.lastStepError?.('huge')?.kind, 'too-large');
    now += 1_000;
    assert.equal(ctx.stepsSnapshot('fresh')?.length, 0);
  });

  it('bounds the steps snapshot cache with LRU eviction', async () => {
    const fake = createFakeHub({
      steps: {
        c1: [step('A')],
        c2: [step('B')],
        c3: [step('C')],
      },
    });
    const ctx = createHubContext({
      discover: () => makeDaemon(),
      transport: fake.transport,
      now: () => 0,
      maxCachedConversations: 2,
    });

    await ctx.refreshSteps('c1');
    await ctx.refreshSteps('c2');
    // Touch c1 via TTL hit so c2 becomes least recently used.
    await ctx.refreshSteps('c1');
    await ctx.refreshSteps('c3');

    assert.ok(ctx.stepsSnapshot('c1') !== null);
    assert.ok(ctx.stepsSnapshot('c3') !== null);
    assert.equal(ctx.stepsSnapshot('c2'), null);
  });

  it('loads tail-first when summary stepCount exceeds initialTailSteps, polls using maxIdx, and backfills full history on demand', async () => {
    let now = 0;
    const all = Array.from({ length: 250 }, (_, index) => explicitStep(index));
    const fake = createFakeHub({
      conversations: [{ id: 'c1' }],
      summaries: { c1: { stepCount: 250 } },
      steps: { c1: all },
    });
    const ctx = createHubContext({
      discover: () => makeDaemon(),
      transport: fake.transport,
      now: () => now,
      initialTailSteps: 50,
    });

    await ctx.refreshHeads();
    const tail = await ctx.refreshSteps('c1', { tail: true });
    assert.equal(tail?.length, 50);
    assert.equal(tail?.[0].idx, 200);
    assert.equal(tail?.[49].idx, 249);
    assert.deepEqual(stepBodies(fake.calls).at(-1), { cascadeId: 'c1', stepOffset: 200 });
    assert.equal(ctx.hasEarlierSteps?.('c1'), true);
    assert.equal(ctx.stepsStartOffset?.('c1'), 200);

    // Incremental poll must anchor from maxIdx + 1 (250 - 20 = 230), NOT previous.length - 20 (30).
    all.push(explicitStep(250));
    fake.state.summaries.c1 = { stepCount: 251 };
    now += 1_000;
    const updated = await ctx.refreshSteps('c1', { tail: true });
    assert.equal(updated?.length, 51);
    assert.equal(updated?.[0].idx, 200);
    assert.equal(updated?.[50].idx, 250);
    assert.deepEqual(stepBodies(fake.calls).at(-1), { cascadeId: 'c1', stepOffset: 230 });
    assert.equal(ctx.hasEarlierSteps?.('c1'), true);

    // Full backfill bypasses TTL, loads from 0, and clears hasEarlierSteps.
    const full = await ctx.refreshSteps('c1', { full: true });
    assert.equal(full?.length, 251);
    assert.equal(full?.[0].idx, 0);
    assert.deepEqual(stepBodies(fake.calls).at(-1), { cascadeId: 'c1', stepOffset: 0 });
    assert.equal(ctx.hasEarlierSteps?.('c1'), false);
    assert.equal(ctx.stepsStartOffset?.('c1'), 0);
  });

  it('falls back to offset 0 if initial tail-first read returns empty due to stale summary stepCount', async () => {
    const all = Array.from({ length: 10 }, (_, index) => explicitStep(index));
    const fake = createFakeHub({
      conversations: [{ id: 'c1' }],
      summaries: { c1: { stepCount: 300 } },
      steps: { c1: all },
    });
    const ctx = createHubContext({
      discover: () => makeDaemon(),
      transport: fake.transport,
      now: () => 0,
      initialTailSteps: 50,
    });

    await ctx.refreshHeads();
    const loaded = await ctx.refreshSteps('c1', { tail: true });
    assert.equal(loaded?.length, 10);
    assert.equal(loaded?.[0].idx, 0);
    assert.equal(ctx.hasEarlierSteps?.('c1'), false);
    assert.deepEqual(stepBodies(fake.calls), [
      { cascadeId: 'c1', stepOffset: 250 },
      { cascadeId: 'c1', stepOffset: 0 },
    ]);
  });

  it('preserves cached tail and marks backfillTooLarge when full backfill hits HubTooLargeError', async () => {
    let now = 0;
    const all = Array.from({ length: 250 }, (_, index) => explicitStep(index));
    const transport: HubTransport = {
      request: async (opts) => {
        const body = JSON.parse(opts.body) as RequestBody;
        if (opts.path === LIST_PATH)
          return { status: 200, body: JSON.stringify({ conversations: [{ id: 'c1' }] }) };
        if (opts.path === TRAJECTORIES_PATH)
          return { status: 200, body: JSON.stringify({ trajectorySummaries: { c1: { stepCount: all.length } } }) };
        if (opts.path === STEPS_PATH) {
          const offset = body.stepOffset ?? 0;
          if (offset === 0)
            throw new HubTooLargeError(STEPS_PATH, 64 * 1024 * 1024);
          return { status: 200, body: JSON.stringify({ steps: all.slice(offset) }) };
        }
        return { status: 404, body: '' };
      },
    };
    const ctx = createHubContext({
      discover: () => makeDaemon(),
      transport,
      now: () => now,
      initialTailSteps: 50,
    });

    await ctx.refreshHeads();
    const tail = await ctx.refreshSteps('c1', { tail: true });
    assert.equal(tail?.length, 50);
    assert.equal(ctx.hasEarlierSteps?.('c1'), true);
    const sigBefore = ctx.signal();

    const backfill = await ctx.refreshSteps('c1', { full: true });
    assert.equal(backfill, null);
    assert.equal(ctx.lastStepError?.('c1')?.kind, 'too-large');
    assert.equal(ctx.stepsSnapshot('c1')?.length, 50, 'cached tail must survive too-large backfill');
    assert.equal(ctx.isBackfillTooLarge?.('c1'), true);
    assert.equal(ctx.hasEarlierSteps?.('c1'), false);
    assert.ok(ctx.signal() > sigBefore);

    // Forced post-command tail refresh keeps cached tail and backfillTooLarge flag intact.
    all.push(explicitStep(250));
    const refreshed = await ctx.refreshSteps('c1', { tail: true, force: true });
    assert.equal(refreshed?.length, 51);
    assert.equal(ctx.isBackfillTooLarge?.('c1'), true);
    assert.equal(ctx.stepsStartOffset?.('c1'), 200);
    now += 100;
  });

  it('force: true bypasses TTL, expires heads TTL, and does not evict full history', async () => {
    const all = Array.from({ length: 60 }, (_, index) => explicitStep(index));
    const fake = createFakeHub({
      conversations: [{ id: 'c1' }],
      summaries: { c1: { stepCount: 60 } },
      steps: { c1: all },
    });
    const ctx = createHubContext({
      discover: () => makeDaemon(),
      transport: fake.transport,
      now: () => 0,
      initialTailSteps: 30,
    });

    await ctx.refreshHeads();
    await ctx.refreshSteps('c1'); // full 0..59
    assert.equal(ctx.stepsSnapshot('c1')?.length, 60);
    assert.equal(ctx.stepsStartOffset?.('c1'), 0);

    // Within TTL (now still 0): force refresh re-reads only tail overlap without truncating 0..59.
    all.push(explicitStep(60));
    const refreshed = await ctx.refreshSteps('c1', { tail: true, force: true });
    assert.equal(refreshed?.length, 61);
    assert.equal(refreshed?.[0].idx, 0);
    assert.deepEqual(stepBodies(fake.calls).at(-1), { cascadeId: 'c1', stepOffset: 40 });

    // Heads TTL was expired by force: true.
    const listsBefore = listCount(fake.calls);
    await ctx.refreshHeads();
    assert.equal(listCount(fake.calls), listsBefore + 1);
  });

  it('retains backfillTooLarge across LRU eviction and cold full-backfill errors', async () => {
    const all = Array.from({ length: 250 }, (_, index) => explicitStep(index));
    const small = [explicitStep(0), explicitStep(1)];
    const transport: HubTransport = {
      request: async (opts) => {
        const body = JSON.parse(opts.body) as RequestBody;
        if (opts.path === LIST_PATH) {
          return {
            status: 200,
            body: JSON.stringify({ conversations: [{ id: 'c1' }, { id: 'c2' }, { id: 'c3' }, { id: 'c4' }] }),
          };
        }
        if (opts.path === TRAJECTORIES_PATH) {
          return {
            status: 200,
            body: JSON.stringify({
              trajectorySummaries: {
                c1: { stepCount: all.length },
                c2: { stepCount: small.length },
                c3: { stepCount: small.length },
                c4: { stepCount: all.length },
              },
            }),
          };
        }
        if (opts.path === STEPS_PATH) {
          const offset = body.stepOffset ?? 0;
          if ((body.cascadeId === 'c1' || body.cascadeId === 'c4') && offset === 0)
            throw new HubTooLargeError(STEPS_PATH, 64 * 1024 * 1024);
          const list = body.cascadeId === 'c1' || body.cascadeId === 'c4' ? all : small;
          return { status: 200, body: JSON.stringify({ steps: list.slice(offset) }) };
        }
        return { status: 404, body: '' };
      },
    };
    const ctx = createHubContext({
      discover: () => makeDaemon(),
      transport,
      now: () => 0,
      initialTailSteps: 50,
      maxCachedConversations: 2,
    });

    await ctx.refreshHeads();
    await ctx.refreshSteps('c1', { tail: true });
    assert.equal(await ctx.refreshSteps('c1', { full: true }), null);
    assert.equal(ctx.isBackfillTooLarge?.('c1'), true);

    // Evict c1 from the 2-entry step LRU by loading c2 and c3.
    await ctx.refreshSteps('c2', { tail: true });
    await ctx.refreshSteps('c3', { tail: true });
    assert.equal(ctx.stepsSnapshot('c1'), null);
    assert.equal(ctx.isBackfillTooLarge?.('c1'), true, 'LRU eviction must not forget backfillTooLarge');

    // Reloading c1 in tail mode preserves backfillTooLarge and keeps hasEarlierSteps false.
    const reloaded = await ctx.refreshSteps('c1', { tail: true });
    assert.equal(reloaded?.length, 50);
    assert.equal(ctx.isBackfillTooLarge?.('c1'), true);
    assert.equal(ctx.hasEarlierSteps?.('c1'), false);

    // Cold full backfill on c4 (never cached) hitting HubTooLargeError also records backfillTooLarge.
    assert.equal(await ctx.refreshSteps('c4', { full: true }), null);
    assert.equal(ctx.isBackfillTooLarge?.('c4'), true);
    const coldTail = await ctx.refreshSteps('c4', { tail: true });
    assert.equal(coldTail?.length, 50);
    assert.equal(ctx.isBackfillTooLarge?.('c4'), true);
    assert.equal(ctx.hasEarlierSteps?.('c4'), false);
  });

  it('filters subagents and paginates deep root conversations in the background without dropping them on hot polls', async () => {
    let now = 0;
    const page2Gate = defer();
    const listBodies: RequestBody[] = [];
    const pages: Record<string, { conversations: Array<Record<string, unknown>>; nextPageToken?: string }> = {
      '': {
        conversations: [
          { id: 'root-1', annotations: { title: 'Root 1' }, metadata: { projectId: 'p1', rootConversationId: 'root-1' } },
          { id: 'sub-1', metadata: { projectId: 'p1', rootConversationId: 'root-1' } },
          { id: 'sub-2', metadata: { projectId: 'p1', parentConversationId: 'root-1', rootConversationId: 'root-1' } },
        ],
        nextPageToken: 'tok-2',
      },
      'tok-2': {
        conversations: [
          { id: 'sub-3', metadata: { projectId: 'p1', rootConversationId: 'root-1' } },
          { id: 'root-2', annotations: { title: 'Root 2' }, metadata: { projectId: 'p2', rootConversationId: 'root-2' } },
        ],
        nextPageToken: 'tok-3',
      },
      'tok-3': {
        conversations: [
          { id: 'root-3', annotations: { title: 'Root 3' }, metadata: { projectId: 'outside-of-project', rootConversationId: 'root-3' } },
        ],
      },
    };
    const transport: HubTransport = {
      request: async (opts) => {
        const body = opts.body.length > 0 ? JSON.parse(opts.body) as RequestBody : {};
        if (opts.path === LIST_PATH) {
          listBodies.push(body);
          const token = typeof body.pageToken === 'string' ? body.pageToken : '';
          if (token === 'tok-2')
            await page2Gate.promise;
          return { status: 200, body: JSON.stringify(pages[token] ?? { conversations: [] }) };
        }
        if (opts.path === TRAJECTORIES_PATH)
          return { status: 200, body: JSON.stringify({ trajectorySummaries: {} }) };
        return { status: 404, body: '' };
      },
    };
    const ctx = createHubContext({
      discover: () => makeDaemon(),
      transport,
      now: () => now,
      deepListTtlMs: 60_000,
      deepPageSize: 50,
    });

    // Hot refresh returns immediately with page 1 roots only (subagents filtered), while deep scan waits on page 2.
    const first = await ctx.refreshHeads();
    assert.deepEqual(first?.conversations.map(c => c.id), ['root-1']);
    const sigAfterPage1 = ctx.signal();

    // Release background deep scan and wait for it to finish and merge roots from pages 2-3.
    page2Gate.resolve();
    for (let i = 0; i < 50 && (ctx.headsSnapshot()?.conversations.length ?? 0) < 3; i++)
      await new Promise(resolve => setTimeout(resolve, 2));

    assert.deepEqual(ctx.headsSnapshot()?.conversations.map(c => c.id), ['root-1', 'root-2', 'root-3']);
    assert.ok(ctx.signal() > sigAfterPage1);
    assert.deepEqual(listBodies.slice(1), [
      { pageToken: 'tok-2', pageSize: 50 },
      { pageToken: 'tok-3', pageSize: 50 },
    ]);

    // Subsequent hot refresh within deepListTtlMs reuses cached deep roots without re-scanning pages 2-3.
    now += 2_000;
    const countBeforeHot = listBodies.length;
    const hot = await ctx.refreshHeads();
    assert.deepEqual(hot?.conversations.map(c => c.id), ['root-1', 'root-2', 'root-3']);
    assert.equal(listBodies.length, countBeforeHot + 1);

    // markMissing removes a deleted deep root and hot refresh does not resurrect it from deep cache.
    ctx.markMissing('root-2');
    now += 2_000;
    const afterMissing = await ctx.refreshHeads();
    assert.deepEqual(afterMissing?.conversations.map(c => c.id), ['root-1', 'root-3']);
    assert.equal(ctx.knownMissing().has('root-2'), true);
  });

  it('stops deep pagination once targetRootConversations is reached', async () => {
    const listTokens: string[] = [];
    const pages: Record<string, { conversations: Array<Record<string, unknown>>; nextPageToken?: string }> = {
      '': {
        conversations: [{ id: 'r1', annotations: { title: 'R1' } }],
        nextPageToken: 'p2',
      },
      'p2': {
        conversations: [{ id: 'r2', annotations: { title: 'R2' } }],
        nextPageToken: 'p3',
      },
      'p3': {
        conversations: [{ id: 'r3', annotations: { title: 'R3' } }],
      },
    };
    const transport: HubTransport = {
      request: async (opts) => {
        const body = opts.body.length > 0 ? JSON.parse(opts.body) as RequestBody : {};
        if (opts.path === LIST_PATH) {
          const token = typeof body.pageToken === 'string' ? body.pageToken : '';
          listTokens.push(token);
          return { status: 200, body: JSON.stringify(pages[token] ?? { conversations: [] }) };
        }
        if (opts.path === TRAJECTORIES_PATH)
          return { status: 200, body: JSON.stringify({ trajectorySummaries: {} }) };
        return { status: 404, body: '' };
      },
    };
    const ctx = createHubContext({
      discover: () => makeDaemon(),
      transport,
      now: () => 0,
      targetRootConversations: 2,
    });

    await ctx.refreshHeads();
    for (let i = 0; i < 50 && (ctx.headsSnapshot()?.conversations.length ?? 0) < 2; i++)
      await new Promise(resolve => setTimeout(resolve, 2));

    assert.deepEqual(ctx.headsSnapshot()?.conversations.map(c => c.id), ['r1', 'r2']);
    assert.deepEqual(listTokens, ['', 'p2']);
  });

  it('discards stale deep scan results after a Hub daemon change mid-scan', async () => {
    let currentDaemon = makeDaemon({ pid: 100 });
    const page2Started = defer();
    const page2Gate = defer();
    let page2Calls = 0;
    const transport: HubTransport = {
      request: async (opts) => {
        const body = opts.body.length > 0 ? JSON.parse(opts.body) as RequestBody : {};
        if (opts.path === LIST_PATH) {
          const token = typeof body.pageToken === 'string' ? body.pageToken : '';
          if (currentDaemon.pid === 100 && token === '') {
            return {
              status: 200,
              body: JSON.stringify({
                conversations: [{ id: 'd1-r1', annotations: { title: 'D1 R1' } }],
                nextPageToken: 'p2',
              }),
            };
          }
          if (token === 'p2') {
            page2Calls++;
            page2Started.resolve();
            await page2Gate.promise;
            return {
              status: 200,
              body: JSON.stringify({
                conversations: [{ id: 'd1-r2', annotations: { title: 'D1 R2' } }],
              }),
            };
          }
          return {
            status: 200,
            body: JSON.stringify({ conversations: [{ id: 'd2-r1', annotations: { title: 'D2 R1' } }] }),
          };
        }
        if (opts.path === TRAJECTORIES_PATH)
          return { status: 200, body: JSON.stringify({ trajectorySummaries: {} }) };
        return { status: 404, body: '' };
      },
    };
    let now = 0;
    const ctx = createHubContext({
      discover: () => currentDaemon,
      transport,
      now: () => now,
    });

    await ctx.refreshHeads();
    await Promise.race([
      page2Started.promise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('deep scan did not start')), 50)),
    ]);
    assert.equal(page2Calls, 1);

    // Switch daemon while deep scan for pid 100 is still in flight.
    now += 10_000;
    currentDaemon = makeDaemon({ pid: 200, httpsPort: 50_999, csrfToken: 'tok-2' });
    await ctx.refreshHeads();
    page2Gate.resolve();
    await new Promise(resolve => setTimeout(resolve, 10));

    // Old daemon's deep scan must not pollute the new daemon's heads.
    assert.deepEqual(ctx.headsSnapshot()?.conversations.map(c => c.id), ['d2-r1']);
  });

  it('keeps partial deep roots on cold scan failure and retries after deepRetryMs', async () => {
    let now = 0;
    let failPage3 = true;
    let page3Calls = 0;
    const firstPage3 = defer();
    const transport: HubTransport = {
      request: async (opts) => {
        const body = opts.body.length > 0 ? JSON.parse(opts.body) as RequestBody : {};
        if (opts.path === LIST_PATH) {
          const token = typeof body.pageToken === 'string' ? body.pageToken : '';
          if (token === '') {
            return {
              status: 200,
              body: JSON.stringify({ conversations: [{ id: 'r1' }], nextPageToken: 'p2' }),
            };
          }
          if (token === 'p2') {
            return {
              status: 200,
              body: JSON.stringify({ conversations: [{ id: 'r2' }], nextPageToken: 'p3' }),
            };
          }
          if (token === 'p3') {
            page3Calls++;
            firstPage3.resolve();
            if (failPage3)
              return { status: 400, body: 'boom' };
            return { status: 200, body: JSON.stringify({ conversations: [{ id: 'r3' }] }) };
          }
        }
        if (opts.path === TRAJECTORIES_PATH)
          return { status: 200, body: JSON.stringify({ trajectorySummaries: {} }) };
        return { status: 404, body: '' };
      },
    };
    const ctx = createHubContext({
      discover: () => makeDaemon(),
      transport,
      now: () => now,
      deepListTtlMs: 60_000,
      deepRetryMs: 5_000,
    });

    await ctx.refreshHeads();
    await firstPage3.promise;
    await new Promise(resolve => setTimeout(resolve, 5));

    // Partial result from p2 is preserved even though p3 failed.
    assert.deepEqual(ctx.headsSnapshot()?.conversations.map(c => c.id), ['r1', 'r2']);

    // Before deepRetryMs expires, hot polls do not re-trigger deep scan.
    now += 2_000;
    await ctx.refreshHeads();
    await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(page3Calls, 1);

    // After deepRetryMs expires, deep scan retries and finishes with r3.
    failPage3 = false;
    now += 5_000;
    await ctx.refreshHeads();
    for (let i = 0; i < 50 && (ctx.headsSnapshot()?.conversations.length ?? 0) < 3; i++)
      await new Promise(resolve => setTimeout(resolve, 2));

    assert.deepEqual(ctx.headsSnapshot()?.conversations.map(c => c.id), ['r1', 'r2', 'r3']);
  });

  it('exposes shared controls and resets catalog/global caches when the Hub daemon changes', async () => {
    let now = 0;
    let currentDaemon = makeDaemon({ pid: 100 });
    const transport: HubTransport = {
      request: async (opts) => {
        if (opts.path.endsWith('/GetCascadeModelConfigData')) {
          return {
            status: 200,
            body: JSON.stringify({
              clientModelConfigs: [{ label: 'Gemini 4 Neon (High)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M532' } }],
              defaultOverrideModelConfig: { modelOrAlias: { model: 'MODEL_PLACEHOLDER_M532' } },
            }),
          };
        }
        if (opts.path.endsWith('/GetPermissionSettings')) {
          return { status: 200, body: JSON.stringify({ globalPreset: 'AGENT_PERMISSION_PRESET_AUTO' }) };
        }
        return { status: 404, body: '' };
      },
    };

    const ctx = createHubContext({
      discover: () => currentDaemon,
      transport,
      now: () => now,
    });
    assert.ok(ctx.controls);
    const client = ctx.client();
    assert.ok(client);

    await ctx.controls.catalog(client);
    await ctx.controls.globalPermission(client);
    ctx.controls.setSelection('c1', { id: 'MODEL_PLACEHOLDER_M532', label: 'Gemini 4 Neon High' });

    assert.equal(ctx.controls.catalogSnapshot()?.defaultModelId, 'MODEL_PLACEHOLDER_M532');
    assert.equal(ctx.controls.globalSnapshot(), 'AGENT_PERMISSION_PRESET_AUTO');

    // Daemon restarts with a new pid/port: caches clear, selection persists.
    now += 10_000;
    currentDaemon = makeDaemon({ pid: 200, httpsPort: 50_999, csrfToken: 'tok-2' });
    ctx.discover();

    assert.equal(ctx.controls.catalogSnapshot(), null);
    assert.equal(ctx.controls.globalSnapshot(), undefined);
    assert.deepEqual(ctx.controls.selectionFor('c1'), { id: 'MODEL_PLACEHOLDER_M532', label: 'Gemini 4 Neon High' });
  });

  it('connects to an HTTP-only Hub 2.43+ daemon over loopback HTTP using the default transport', async () => {
    const seenHeaders: Array<{ codeium?: string; antigravity?: string }> = [];
    const server = createHttpServer((req, res) => {
      seenHeaders.push({
        codeium: typeof req.headers['x-codeium-csrf-token'] === 'string' ? req.headers['x-codeium-csrf-token'] : undefined,
        antigravity: typeof req.headers['x-antigravity-csrf-token'] === 'string' ? req.headers['x-antigravity-csrf-token'] : undefined,
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url === LIST_PATH) {
        res.end(JSON.stringify({ conversations: [{ id: 'c1', annotations: { title: 'HTTP chat' } }] }));
        return;
      }
      if (req.url === TRAJECTORIES_PATH) {
        res.end(JSON.stringify({ trajectorySummaries: { c1: { stepCount: 0 } } }));
        return;
      }
      if (req.url === STEPS_PATH) {
        res.end('{}');
        return;
      }
      res.end('{}');
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');

    const ctx = createHubContext({
      discover: () => makeDaemon({ httpsPort: 0, httpPort: addr.port, version: '2.43.0', csrfToken: 'tok-http' }),
    });
    try {
      const heads = await ctx.refreshHeads();
      assert.equal(heads?.conversations.length, 1);
      assert.equal(heads?.conversations[0]?.annotations?.title, 'HTTP chat');
      const steps = await ctx.refreshSteps('c1');
      assert.deepEqual(steps, []);
      assert.ok(seenHeaders.length >= 3);
      assert.ok(seenHeaders.every(h => h.codeium === 'tok-http' && h.antigravity === 'tok-http'));
    }
    finally {
      ctx.client()?.close();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});
