/**
 * Live probe for a running Grok Build desktop (`grok-agents`) local daemon.
 *
 * Default path (100% read-only):
 *   - Discover `~/.grok/agent-host-daemon/daemon.json` + local socket/pipe.
 *   - Print non-sensitive daemon metadata (`pid`, `cursorVersion`, `endpoint.kind`),
 *     `GetDaemonInfo`, `ListModels` + `buildGrokBuildModelCatalog` summary, and
 *     `ListSessions(limit=5)` structural metadata (never private titles/text).
 *   - Attach briefly to the newest root session, fetch + decode its tail turns via
 *     `GrokBuildBlobStore` + `mapGrokTurns`, and print element-type / tool-name
 *     histograms only (never prompt, chat, path, or secret contents).
 *
 * Optional flags:
 *   --json                       Emit a single-line JSON report on stdout (progress on stderr)
 *   --turns <n>                  Max tail turns to decode in read-only mode (default: 20)
 *   --watch-keepalive            Observe `WatchSessions` keepalive cadence within a bounded window
 *   --keepalive-timeout <sec>    Max seconds to wait for keepalives (default: 65)
 *   --keepalive-count <n>        Stop keepalive watch after N keepalive frames (default: 2)
 *   --send "<text>"              Create a throwaway session, send one turn, stream events, then
 *                                ALWAYS delete the session in `finally`
 *   --mode <agent|plan|ask|debug> Send via `SendAction` with the specified `AGENT_MODE_*`
 *   --model <id|auto-param>      Explicit catalog optionId/modelId, or `auto-param` to pick a
 *                                parameterized model entry with `requestedModel.parameters`
 *   --no-workspace               Omit `workspacePaths` in `CreateSession` (tests Spec §2.3 #1)
 *   --workspace <dir>            Explicit workspace path for `CreateSession` (default: cwd)
 *   --test-stop                  In `--send` mode, run a second turn and test `InterruptTurn`
 *   --timeout <sec>              Max seconds to wait per turn in `--send` mode (default: 60)
 *
 * Safety:
 *   - Never reads or prints local secret files (`byok.json`, `hosted-account.json`, etc.).
 *   - Never sends `clientInstanceId` on any RPC.
 *   - Never launches, restarts, or kills `Grok Build.app` or `grok-agents`.
 *
 * Usage:
 *   pnpm exec tsx scripts/probes/probe-grok-build.ts
 *   pnpm exec tsx scripts/probes/probe-grok-build.ts --watch-keepalive
 *   pnpm exec tsx scripts/probes/probe-grok-build.ts --send "Reply with exactly OK and do not call any tools." --mode plan
 */
import type { ChatElement } from '@lifeline/protocol';
import type {
  GrokBuildAttachEvent,
  GrokBuildConversationState,
  GrokBuildDaemonInfo,
  GrokBuildInteractionUpdate,
  GrokBuildRequestedModel,
  GrokBuildSessionSummary,
  GrokBuildWatchSessionsEvent,
} from '../../packages/agent/src/drivers/grok-build/client.js';
import type { GrokBuildDaemon } from '../../packages/agent/src/drivers/grok-build/discovery.js';
import type { GrokBuildCatalogEntry, GrokBuildModelCatalog } from '../../packages/agent/src/drivers/grok-build/model-catalog.js';
import { randomUUID } from 'node:crypto';
import { GrokBuildBlobStore } from '../../packages/agent/src/drivers/grok-build/blobs.js';
import {
  createHttp2SocketTransport,
  GrokBuildClient,
  GrokBuildError,
} from '../../packages/agent/src/drivers/grok-build/client.js';
import { discoverGrokBuildDaemon } from '../../packages/agent/src/drivers/grok-build/discovery.js';
import { agentModeEnumOf, mapGrokTurns } from '../../packages/agent/src/drivers/grok-build/map.js';
import { buildGrokBuildModelCatalog, toRequestedModel } from '../../packages/agent/src/drivers/grok-build/model-catalog.js';

const LIST_LIMIT = 5;
const ATTACH_READ_TIMEOUT_MS = 10_000;
const DEFAULT_TAIL_TURNS = 20;
const DEFAULT_SEND_TIMEOUT_SEC = 60;
const DEFAULT_KEEPALIVE_TIMEOUT_SEC = 65;
const DEFAULT_KEEPALIVE_COUNT = 2;
const REPLY_PREVIEW_MAX = 500;
const STOP_PROMPT = 'Count from 1 to 200, one number per line, with one short sentence on each line. Do not call any tools.';

const KNOWN_DAEMON_INFO_KEYS = new Set([
  'daemonVersion',
  'processPid',
  'runningSessionCount',
  'clientVersion',
  'capabilities',
  'apiSchemaRevision',
  'localLoopEnabled',
]);

const KNOWN_SESSION_SUMMARY_KEYS = new Set([
  'sessionId',
  'status',
  'title',
  'createdAt',
  'updatedAt',
  'workspace',
  'modelId',
  'requestedModel',
  'mode',
  'runningTurnId',
  'queuedTurnIds',
  'parent',
  'unread',
]);

const KNOWN_CONVERSATION_STATE_KEYS = new Set([
  'turns',
  'mode',
  'todos',
  'subagentStates',
]);

const USAGE = [
  'Usage: pnpm exec tsx scripts/probes/probe-grok-build.ts [options]',
  '  --json',
  '  --turns <n>',
  '  --watch-keepalive [--keepalive-timeout <sec>] [--keepalive-count <n>]',
  '  --send "<text>" [--mode <agent|plan|ask|debug>] [--model <id|auto-param>]',
  '                  [--no-workspace | --workspace <dir>] [--test-stop] [--timeout <sec>]',
].join('\n');

interface ParsedArgs {
  wantJson: boolean;
  tailTurns: number;
  watchKeepalive: boolean;
  keepaliveTimeoutSec: number;
  keepaliveCount: number;
  sendText: string | null;
  mode: string | null;
  model: string | null;
  noWorkspace: boolean;
  workspace: string | null;
  testStop: boolean;
  sendTimeoutSec: number;
}

interface DaemonMetadata {
  pid: number;
  cursorVersion: string;
  endpointKind: 'unix' | 'pipe';
  commit?: string;
  startTime?: string;
}

interface DaemonInfoSummary {
  daemonVersion: string | null;
  processPid: number | null;
  runningSessionCount: number | null;
  clientVersion: string | null;
  apiSchemaRevision: string | null;
  localLoopEnabled: boolean | null;
  capabilities: string[];
  extraKeys: string[];
}

interface ModelsSummary {
  rawModelCount: number;
  groupCount: number;
  optionCount: number;
  multiOptionGroupCount: number;
  modelsWithParametersCount: number;
  modelsWithVariantsCount: number;
  defaultModelId: string | null;
  defaultOptionId: string | null;
  sampleParameterized: Array<{
    optionId: string;
    modelId: string;
    label: string;
    parameters: Array<{ id: string; value: string }>;
  }>;
}

interface SanitizedSessionRow {
  sessionId: string;
  status: string | null;
  updatedAt: string | null;
  modelId: string | null;
  hasRequestedModel: boolean;
  mode: string | null;
  workspaceCount: number;
  hasParent: boolean;
  hasRunningTurn: boolean;
  queuedCount: number;
  extraKeys: string[];
}

interface DecodeSummary {
  sessionId: string;
  totalTurns: number;
  decodedTurns: number;
  mode: string | null;
  todoCount: number;
  subagentCount: number;
  turnKinds: Record<string, number>;
  degradedTurns: number;
  degradedSteps: number;
  elementCount: number;
  elementTypes: Record<string, number>;
  toolNames: Record<string, number>;
  extraConversationStateKeys: string[];
}

interface KeepaliveSummary {
  observedMs: number;
  timedOut: boolean;
  eventCounts: Record<string, number>;
  keepaliveCount: number;
  keepaliveOffsetsMs: number[];
  keepaliveIntervalsMs: number[];
}

interface StopResult {
  turnId: string | null;
  interrupted: boolean | null;
  settledOutcome: string | null;
  waitedMs: number;
  timedOut: boolean;
  error?: string;
}

interface SendResult {
  sessionId: string;
  workspaceMode: 'none' | 'explicit' | 'cwd';
  createSessionOk: boolean;
  createSessionError?: string;
  rpcUsed?: 'SendAction' | 'SendMessage';
  requestedMode?: string;
  selectedOptionId?: string;
  requestedModel?: GrokBuildRequestedModel;
  turnId?: string | null;
  deliveredAs?: string | null;
  routedModel?: string | null;
  settledOutcome?: string | null;
  settledMode?: string | null;
  thinkingChars?: number;
  reply?: string | null;
  eventCounts?: Record<string, number>;
  waitedMs?: number;
  timedOut?: boolean;
  decodedTurnCount?: number;
  decodedElementTypes?: Record<string, number>;
  deletedOk?: boolean;
  stopTest?: StopResult;
  error?: string;
}

interface ProbeReport {
  daemon: DaemonMetadata;
  daemonInfo: DaemonInfoSummary;
  models: ModelsSummary;
  sessions: SanitizedSessionRow[];
  decodedSession: DecodeSummary | null;
  watchKeepalive?: KeepaliveSummary;
  send?: SendResult;
}

const args = parseArgs(process.argv.slice(2));

async function main(): Promise<void> {
  const daemon = discoverGrokBuildDaemon();
  if (daemon === null) {
    console.error('Grok Build daemon not found (is Grok Build.app running?)');
    process.exit(1);
  }

  const daemonMeta = describeDaemon(daemon);
  if (!args.wantJson) {
    console.log(
      `daemon: pid=${daemonMeta.pid} cursorVersion=${daemonMeta.cursorVersion || '(none)'} endpoint=${daemonMeta.endpointKind}`,
    );
  }

  const transport = createHttp2SocketTransport(daemon.endpoint.path);
  const client = new GrokBuildClient({ daemon, transport });

  try {
    const rawInfo = await client.getDaemonInfo();
    const daemonInfo = summarizeDaemonInfo(rawInfo);

    const rawModels = await client.listModels({ refresh: false });
    const catalog = buildGrokBuildModelCatalog(rawModels, Date.now());
    const models = summarizeModels(rawModels.models, rawModels.defaultModelId, catalog);

    const rawSessions = await client.listSessions({ limit: LIST_LIMIT });
    const sessions = rawSessions.map(sanitizeSessionRow);

    const targetRow = rawSessions.find(s => s.parent === undefined || s.parent === null) ?? rawSessions[0];
    const decodedSession = targetRow !== undefined
      ? await decodeSessionSummary(client, targetRow.sessionId, args.tailTurns)
      : null;

    const report: ProbeReport = {
      daemon: daemonMeta,
      daemonInfo,
      models,
      sessions,
      decodedSession,
    };

    if (args.watchKeepalive) {
      report.watchKeepalive = await runWatchKeepalive(
        client,
        args.keepaliveTimeoutSec * 1000,
        args.keepaliveCount,
      );
    }

    if (args.sendText !== null) {
      const sendRes = await runSend(client, catalog, args);
      report.send = sendRes;
      if (
        !sendRes.createSessionOk
        || sendRes.deletedOk === false
        || sendRes.error
        || sendRes.timedOut
        || sendRes.stopTest?.timedOut
        || sendRes.stopTest?.error
      ) {
        process.exitCode = 1;
      }
    }

    if (args.wantJson) {
      console.log(JSON.stringify(report));
      return;
    }

    printDaemonInfo(daemonInfo);
    printModels(models);
    printSessions(sessions);
    printDecodedSession(decodedSession);
    if (report.watchKeepalive)
      printWatchKeepalive(report.watchKeepalive);
    if (report.send)
      printSendResult(report.send);
  }
  finally {
    client.close();
  }
}

function parseArgs(argv: string[]): ParsedArgs {
  let wantJson = false;
  let tailTurns = DEFAULT_TAIL_TURNS;
  let watchKeepalive = false;
  let keepaliveTimeoutSec = DEFAULT_KEEPALIVE_TIMEOUT_SEC;
  let keepaliveCount = DEFAULT_KEEPALIVE_COUNT;
  let sendText: string | null = null;
  let mode: string | null = null;
  let model: string | null = null;
  let noWorkspace = false;
  let workspace: string | null = null;
  let testStop = false;
  let sendTimeoutSec = DEFAULT_SEND_TIMEOUT_SEC;

  const readValue = (flag: string, idx: number): { value: string; nextIndex: number } => {
    const raw = argv[idx];
    const eq = raw.indexOf('=');
    if (eq !== -1) {
      const val = raw.slice(eq + 1);
      if (val.length === 0)
        failUsage(`${flag} requires a value`);
      return { value: val, nextIndex: idx };
    }
    const next = argv[idx + 1];
    if (next === undefined || next.length === 0 || next.startsWith('--'))
      failUsage(`${flag} requires a value`);
    return { value: next, nextIndex: idx + 1 };
  };

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--help' || token === '-h') {
      console.log(USAGE);
      process.exit(0);
    }
    else if (token === '--json') {
      wantJson = true;
    }
    else if (token === '--watch-keepalive') {
      watchKeepalive = true;
    }
    else if (token === '--no-workspace') {
      noWorkspace = true;
    }
    else if (token === '--test-stop') {
      testStop = true;
    }
    else if (token === '--send' || token.startsWith('--send=')) {
      const parsed = readValue('--send', i);
      sendText = parsed.value;
      i = parsed.nextIndex;
    }
    else if (token === '--mode' || token.startsWith('--mode=')) {
      const parsed = readValue('--mode', i);
      mode = parsed.value.trim().toLowerCase();
      if (agentModeEnumOf(mode) === undefined)
        failUsage(`--mode must be one of agent|plan|ask|debug (got "${parsed.value}")`);
      i = parsed.nextIndex;
    }
    else if (token === '--model' || token.startsWith('--model=')) {
      const parsed = readValue('--model', i);
      model = parsed.value.trim();
      i = parsed.nextIndex;
    }
    else if (token === '--workspace' || token.startsWith('--workspace=')) {
      const parsed = readValue('--workspace', i);
      workspace = parsed.value;
      i = parsed.nextIndex;
    }
    else if (token === '--turns' || token.startsWith('--turns=')) {
      const parsed = readValue('--turns', i);
      tailTurns = parsePositiveInt(parsed.value, '--turns');
      i = parsed.nextIndex;
    }
    else if (token === '--timeout' || token.startsWith('--timeout=')) {
      const parsed = readValue('--timeout', i);
      sendTimeoutSec = parsePositiveInt(parsed.value, '--timeout');
      i = parsed.nextIndex;
    }
    else if (token === '--keepalive-timeout' || token.startsWith('--keepalive-timeout=')) {
      const parsed = readValue('--keepalive-timeout', i);
      keepaliveTimeoutSec = parsePositiveInt(parsed.value, '--keepalive-timeout');
      i = parsed.nextIndex;
    }
    else if (token === '--keepalive-count' || token.startsWith('--keepalive-count=')) {
      const parsed = readValue('--keepalive-count', i);
      keepaliveCount = parsePositiveInt(parsed.value, '--keepalive-count');
      i = parsed.nextIndex;
    }
    else {
      failUsage(`Unknown argument: ${token}`);
    }
  }

  if (noWorkspace && workspace !== null)
    failUsage('--no-workspace and --workspace cannot be combined');

  return {
    wantJson,
    tailTurns,
    watchKeepalive,
    keepaliveTimeoutSec,
    keepaliveCount,
    sendText,
    mode,
    model,
    noWorkspace,
    workspace,
    testStop,
    sendTimeoutSec,
  };
}

function parsePositiveInt(raw: string, flag: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0)
    failUsage(`${flag} must be a positive integer (got "${raw}")`);
  return n;
}

function failUsage(message: string): never {
  console.error(`${message}\n${USAGE}`);
  process.exit(1);
}

function describeDaemon(daemon: GrokBuildDaemon): DaemonMetadata {
  return {
    pid: daemon.pid,
    cursorVersion: daemon.cursorVersion,
    endpointKind: daemon.endpoint.kind,
    ...(daemon.commit ? { commit: daemon.commit } : {}),
    ...(daemon.startTime ? { startTime: daemon.startTime } : {}),
  };
}

function extraKeysOf(obj: Record<string, unknown>, known: ReadonlySet<string>): string[] {
  return Object.keys(obj).filter(k => !known.has(k)).sort();
}

function summarizeDaemonInfo(info: GrokBuildDaemonInfo): DaemonInfoSummary {
  const caps = Array.isArray(info.capabilities)
    ? info.capabilities.filter((c): c is string => typeof c === 'string')
    : [];
  return {
    daemonVersion: typeof info.daemonVersion === 'string' ? info.daemonVersion : null,
    processPid: typeof info.processPid === 'number' ? info.processPid : null,
    runningSessionCount: typeof info.runningSessionCount === 'number' ? info.runningSessionCount : null,
    clientVersion: typeof info.clientVersion === 'string' ? info.clientVersion : null,
    apiSchemaRevision: typeof info.apiSchemaRevision === 'string' ? info.apiSchemaRevision : null,
    localLoopEnabled: typeof info.localLoopEnabled === 'boolean' ? info.localLoopEnabled : null,
    capabilities: caps,
    extraKeys: extraKeysOf(info, KNOWN_DAEMON_INFO_KEYS),
  };
}

function summarizeModels(
  rawModels: ReadonlyArray<{ parameters?: unknown[]; variants?: unknown[] }>,
  defaultModelId: string | undefined,
  catalog: GrokBuildModelCatalog,
): ModelsSummary {
  let modelsWithParametersCount = 0;
  let modelsWithVariantsCount = 0;
  for (const m of rawModels) {
    if (Array.isArray(m.parameters) && m.parameters.length > 0)
      modelsWithParametersCount++;
    if (Array.isArray(m.variants) && m.variants.length > 0)
      modelsWithVariantsCount++;
  }

  const multiOptionGroupCount = catalog.groups.filter(g => g.options.length > 1).length;
  const sampleParameterized: ModelsSummary['sampleParameterized'] = [];
  for (const entry of catalog.byId.values()) {
    if (entry.parameters.length > 0) {
      sampleParameterized.push({
        optionId: entry.id,
        modelId: entry.modelId,
        label: entry.label,
        parameters: entry.parameters.map(p => ({ id: p.id, value: p.value })),
      });
      if (sampleParameterized.length >= 5)
        break;
    }
  }

  return {
    rawModelCount: rawModels.length,
    groupCount: catalog.groups.length,
    optionCount: catalog.options.length,
    multiOptionGroupCount,
    modelsWithParametersCount,
    modelsWithVariantsCount,
    defaultModelId: defaultModelId ?? null,
    defaultOptionId: catalog.defaultOptionId ?? null,
    sampleParameterized,
  };
}

function sanitizeSessionRow(session: GrokBuildSessionSummary): SanitizedSessionRow {
  const wsPaths = Array.isArray(session.workspace?.workspacePaths)
    ? session.workspace.workspacePaths.filter(p => typeof p === 'string' && p.trim().length > 0)
    : [];
  const queued = Array.isArray(session.queuedTurnIds) ? session.queuedTurnIds.length : 0;
  return {
    sessionId: session.sessionId,
    status: typeof session.status === 'string' ? session.status : null,
    updatedAt: typeof session.updatedAt === 'string' ? session.updatedAt : null,
    modelId: typeof session.modelId === 'string' ? session.modelId : null,
    hasRequestedModel: session.requestedModel !== undefined && session.requestedModel !== null,
    mode: typeof session.mode === 'string' ? session.mode : null,
    workspaceCount: wsPaths.length,
    hasParent: session.parent !== undefined && session.parent !== null,
    hasRunningTurn: typeof session.runningTurnId === 'string' && session.runningTurnId.length > 0,
    queuedCount: queued,
    extraKeys: extraKeysOf(session, KNOWN_SESSION_SUMMARY_KEYS),
  };
}

async function fetchInitialConversationState(
  client: GrokBuildClient,
  sessionId: string,
  timeoutMs: number,
): Promise<GrokBuildConversationState | null> {
  return await new Promise<GrokBuildConversationState | null>((resolve, reject) => {
    let settled = false;
    let streamHandle: { close: () => void } | null = null;
    const timer = setTimeout(() => {
      if (settled)
        return;
      settled = true;
      streamHandle?.close();
      reject(new Error(`AttachSession(${sessionId}) timed out after ${timeoutMs}ms waiting for conversationState`));
    }, timeoutMs);

    const finish = (err: Error | null, state: GrokBuildConversationState | null): void => {
      if (settled)
        return;
      settled = true;
      clearTimeout(timer);
      streamHandle?.close();
      if (err)
        reject(err);
      else
        resolve(state);
    };

    streamHandle = client.attachSession(sessionId, {
      onMessage(event: GrokBuildAttachEvent) {
        if (event.conversationState)
          finish(null, event.conversationState);
      },
      onError(err: Error) {
        finish(err, null);
      },
      onClose() {
        finish(null, null);
      },
    });
  });
}

async function decodeSessionSummary(
  client: GrokBuildClient,
  sessionId: string,
  tailLimit: number,
): Promise<DecodeSummary> {
  const convState = await fetchInitialConversationState(client, sessionId, ATTACH_READ_TIMEOUT_MS);
  const allTurnIds = Array.isArray(convState?.turns)
    ? convState.turns.filter((t): t is string => typeof t === 'string' && t.length > 0)
    : [];
  const startOffset = Math.max(0, allTurnIds.length - tailLimit);
  const tailIds = allTurnIds.slice(startOffset);

  const blobStore = new GrokBuildBlobStore();
  const decoded = tailIds.length > 0
    ? await blobStore.loadTurns(client, sessionId, tailIds)
    : [];
  const mapped = mapGrokTurns(decoded, [], { includeProcess: true, startTurnOffset: startOffset });

  const turnKinds: Record<string, number> = {};
  let degradedTurns = 0;
  let degradedSteps = 0;
  for (const turn of decoded) {
    turnKinds[turn.kind] = (turnKinds[turn.kind] ?? 0) + 1;
    if (turn.degraded)
      degradedTurns++;
    if (turn.kind === 'agent') {
      if (turn.userMessage?.degraded)
        degradedSteps++;
      for (const step of turn.steps) {
        if ('degraded' in step && step.degraded)
          degradedSteps++;
      }
    }
  }

  const { elementTypes, toolNames } = summarizeElements(mapped.messages);
  const subagentCount = convState?.subagentStates && typeof convState.subagentStates === 'object'
    ? Object.keys(convState.subagentStates).length
    : 0;

  return {
    sessionId,
    totalTurns: allTurnIds.length,
    decodedTurns: decoded.length,
    mode: typeof convState?.mode === 'string' ? convState.mode : null,
    todoCount: Array.isArray(convState?.todos) ? convState.todos.length : 0,
    subagentCount,
    turnKinds,
    degradedTurns,
    degradedSteps,
    elementCount: mapped.messages.length,
    elementTypes,
    toolNames,
    extraConversationStateKeys: convState ? extraKeysOf(convState, KNOWN_CONVERSATION_STATE_KEYS) : [],
  };
}

function summarizeElements(messages: readonly ChatElement[]): {
  elementTypes: Record<string, number>;
  toolNames: Record<string, number>;
} {
  const elementTypes: Record<string, number> = {};
  const toolNames: Record<string, number> = {};
  for (const el of messages) {
    elementTypes[el.type] = (elementTypes[el.type] ?? 0) + 1;
    if (el.type === 'tool') {
      const name = el.toolName && el.toolName.length > 0 ? el.toolName : '(unnamed)';
      toolNames[name] = (toolNames[name] ?? 0) + 1;
    }
  }
  return { elementTypes, toolNames };
}

function classifyWatchEvent(event: GrokBuildWatchSessionsEvent): string {
  if (event.keepalive !== undefined)
    return 'keepalive';
  if (event.snapshot !== undefined)
    return 'snapshot';
  if (event.added !== undefined)
    return 'added';
  if (event.updated !== undefined)
    return 'updated';
  if (event.deleted !== undefined)
    return 'deleted';
  const keys = Object.keys(event);
  return keys.length > 0 ? `other:${keys.join(',')}` : 'empty';
}

async function runWatchKeepalive(
  client: GrokBuildClient,
  timeoutMs: number,
  targetCount: number,
): Promise<KeepaliveSummary> {
  const startedAt = Date.now();
  const eventCounts: Record<string, number> = {};
  const keepaliveOffsetsMs: number[] = [];

  note(`[keepalive] observing WatchSessions (up to ${targetCount} keepalives or ${Math.round(timeoutMs / 1000)}s)...`);

  return await new Promise<KeepaliveSummary>((resolve, reject) => {
    let finished = false;
    let streamHandle: { close: () => void } | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const complete = (timedOut: boolean, err?: Error): void => {
      if (finished)
        return;
      finished = true;
      if (timer !== undefined)
        clearTimeout(timer);
      streamHandle?.close();
      if (err) {
        reject(err);
        return;
      }
      const keepaliveIntervalsMs: number[] = [];
      for (let i = 1; i < keepaliveOffsetsMs.length; i++)
        keepaliveIntervalsMs.push(keepaliveOffsetsMs[i] - keepaliveOffsetsMs[i - 1]);
      resolve({
        observedMs: Date.now() - startedAt,
        timedOut,
        eventCounts,
        keepaliveCount: keepaliveOffsetsMs.length,
        keepaliveOffsetsMs,
        keepaliveIntervalsMs,
      });
    };

    timer = setTimeout(complete, timeoutMs, true);

    streamHandle = client.watchSessions({
      onMessage(event: GrokBuildWatchSessionsEvent) {
        const kind = classifyWatchEvent(event);
        const offsetMs = Date.now() - startedAt;
        eventCounts[kind] = (eventCounts[kind] ?? 0) + 1;
        note(`[keepalive] +${(offsetMs / 1000).toFixed(2)}s event=${kind}`);
        if (kind === 'keepalive') {
          keepaliveOffsetsMs.push(offsetMs);
          if (keepaliveOffsetsMs.length >= targetCount)
            complete(false);
        }
      },
      onError(err: Error) {
        complete(false, err);
      },
      onClose() {
        complete(false);
      },
    });
  });
}

function resolveModelEntry(
  catalog: GrokBuildModelCatalog,
  requested: string | null,
): GrokBuildCatalogEntry | undefined {
  if (requested === null)
    return undefined;
  if (requested === 'auto-param') {
    // Prefer a non-default parameterized option so parameters[] is demonstrably exercised.
    for (const entry of catalog.byId.values()) {
      if (entry.parameters.length > 0 && !entry.isDefaultForModel)
        return entry;
    }
    for (const entry of catalog.byId.values()) {
      if (entry.parameters.length > 0)
        return entry;
    }
    return undefined;
  }
  const direct = catalog.byId.get(requested);
  if (direct)
    return direct;
  const defId = catalog.defaultByModelId.get(requested);
  if (defId)
    return catalog.byId.get(defId);
  return undefined;
}

function classifyAttachEvent(event: GrokBuildAttachEvent): string[] {
  const tags: string[] = [];
  if (event.conversationState !== undefined)
    tags.push('conversationState');
  if (event.turnStarted !== undefined)
    tags.push('turnStarted');
  if (event.interactionUpdate !== undefined) {
    const update = event.interactionUpdate as GrokBuildInteractionUpdate;
    const subKeys = Object.keys(update);
    if (subKeys.length === 0) {
      tags.push('interactionUpdate.empty');
    }
    else {
      for (const k of subKeys)
        tags.push(`interactionUpdate.${k}`);
    }
  }
  if (event.turnAwaitingInput !== undefined)
    tags.push('turnAwaitingInput');
  if (event.turnSettled !== undefined)
    tags.push('turnSettled');
  if (event.interactionResolved !== undefined)
    tags.push('interactionResolved');
  if (event.keepalive !== undefined)
    tags.push('keepalive');
  if (tags.length === 0)
    tags.push(`other:${Object.keys(event).join(',') || 'empty'}`);
  return tags;
}

function extractRoutedModel(raw: Record<string, unknown> | undefined): string | null {
  if (!raw)
    return null;
  for (const k of ['displayName', 'display_name', 'modelDisplayName', 'model_display_name', 'name', 'modelId', 'model_id']) {
    const v = raw[k];
    if (typeof v === 'string' && v.length > 0)
      return v;
  }
  return null;
}

function deltaChunk(raw: { text?: string; delta?: string } | undefined): string {
  if (!raw)
    return '';
  if (typeof raw.delta === 'string')
    return raw.delta;
  if (typeof raw.text === 'string')
    return raw.text;
  return '';
}

async function runSend(
  client: GrokBuildClient,
  catalog: GrokBuildModelCatalog,
  parsedArgs: ParsedArgs,
): Promise<SendResult> {
  const sessionId = randomUUID();
  const workspaceMode: SendResult['workspaceMode'] = parsedArgs.noWorkspace
    ? 'none'
    : parsedArgs.workspace !== null
      ? 'explicit'
      : 'cwd';
  const workspacePaths = workspaceMode === 'none'
    ? undefined
    : workspaceMode === 'explicit'
      ? [parsedArgs.workspace!]
      : [process.cwd()];

  note(`[send] creating throwaway session ${sessionId} (workspace=${workspaceMode})`);
  try {
    await client.createSession(sessionId, workspacePaths);
  }
  catch (err) {
    const msg = formatError(err);
    note(`[send] CreateSession failed: ${msg}`);
    return {
      sessionId,
      workspaceMode,
      createSessionOk: false,
      createSessionError: msg,
    };
  }

  let result: SendResult = {
    sessionId,
    workspaceMode,
    createSessionOk: true,
    deletedOk: false,
  };
  let attachHandle: { close: () => void } | null = null;

  try {
    const selectedEntry = resolveModelEntry(catalog, parsedArgs.model);
    if (parsedArgs.model !== null && !selectedEntry && parsedArgs.model !== 'auto-param')
      throw new Error(`Model "${parsedArgs.model}" not found in ListModels catalog`);

    const converted = selectedEntry ? toRequestedModel(selectedEntry) : undefined;
    const requestedModel = converted?.requestedModel;
    const modelId = converted?.modelId;
    const requestedMode = parsedArgs.mode ? agentModeEnumOf(parsedArgs.mode) : undefined;
    const hasModelParams = Boolean(
      requestedModel && ((requestedModel.parameters?.length ?? 0) > 0 || requestedModel.maxMode !== undefined),
    );
    const useSendAction = requestedMode !== undefined || hasModelParams;

    const eventCounts: Record<string, number> = {};
    const latestStateRef: { current: GrokBuildConversationState | null } = { current: null };
    let activeTurnListener: ((event: GrokBuildAttachEvent) => void) | null = null;
    let streamError: Error | null = null;

    attachHandle = client.attachSession(sessionId, {
      onMessage(event: GrokBuildAttachEvent) {
        for (const tag of classifyAttachEvent(event))
          eventCounts[tag] = (eventCounts[tag] ?? 0) + 1;
        if (event.conversationState)
          latestStateRef.current = event.conversationState;
        activeTurnListener?.(event);
      },
      onError(err: Error) {
        streamError = err;
        activeTurnListener?.({ turnSettled: { outcome: `STREAM_ERROR:${err.message}` } });
      },
    });

    // Wait briefly for AttachSession initial frame so live events aren't missed.
    await delay(250);

    const turn1 = await runSingleTurn({
      client,
      sessionId,
      text: parsedArgs.sendText!,
      useSendAction,
      modeEnum: requestedMode ?? 'AGENT_MODE_AGENT',
      modelId,
      requestedModel,
      timeoutMs: parsedArgs.sendTimeoutSec * 1000,
      setListener: (fn) => { activeTurnListener = fn; },
      getStreamError: () => streamError,
    });

    // Allow final conversationState update carrying the persisted turn blob to land.
    await delay(400);
    const latestTurns = latestStateRef.current?.turns;
    const persistedTurnIds = Array.isArray(latestTurns)
      ? latestTurns.filter((t): t is string => typeof t === 'string' && t.length > 0)
      : [];
    let decodedTurnCount = 0;
    let decodedElementTypes: Record<string, number> = {};
    if (persistedTurnIds.length > 0) {
      const store = new GrokBuildBlobStore();
      const decoded = await store.loadTurns(client, sessionId, persistedTurnIds);
      const mapped = mapGrokTurns(decoded, [], { includeProcess: true });
      decodedTurnCount = decoded.length;
      decodedElementTypes = summarizeElements(mapped.messages).elementTypes;
    }

    let stopTest: StopResult | undefined;
    if (parsedArgs.testStop && !turn1.timedOut) {
      stopTest = await runStopTest({
        client,
        sessionId,
        timeoutMs: parsedArgs.sendTimeoutSec * 1000,
        setListener: (fn) => { activeTurnListener = fn; },
        getStreamError: () => streamError,
      });
    }

    result = {
      sessionId,
      workspaceMode,
      createSessionOk: true,
      rpcUsed: useSendAction ? 'SendAction' : 'SendMessage',
      ...(requestedMode ? { requestedMode } : {}),
      ...(selectedEntry ? { selectedOptionId: selectedEntry.id } : {}),
      ...(requestedModel ? { requestedModel } : {}),
      turnId: turn1.turnId,
      deliveredAs: turn1.deliveredAs,
      routedModel: turn1.routedModel,
      settledOutcome: turn1.settledOutcome,
      settledMode: typeof latestStateRef.current?.mode === 'string' ? latestStateRef.current.mode : null,
      thinkingChars: turn1.thinkingChars,
      reply: turn1.reply,
      eventCounts,
      waitedMs: turn1.waitedMs,
      timedOut: turn1.timedOut,
      decodedTurnCount,
      decodedElementTypes,
      ...(stopTest ? { stopTest } : {}),
      deletedOk: false,
    };
  }
  catch (err) {
    result = {
      sessionId,
      workspaceMode,
      createSessionOk: true,
      error: formatError(err),
      deletedOk: false,
    };
  }
  finally {
    attachHandle?.close();
    try {
      await client.deleteSession(sessionId);
      result.deletedOk = true;
      note(`[send] deleted throwaway session ${sessionId}`);
    }
    catch (err) {
      console.error(`[send] failed to delete throwaway session ${sessionId}: ${formatError(err)}`);
    }
  }

  return result;
}

async function runSingleTurn(opts: {
  client: GrokBuildClient;
  sessionId: string;
  text: string;
  useSendAction: boolean;
  modeEnum: string;
  modelId?: string;
  requestedModel?: GrokBuildRequestedModel;
  timeoutMs: number;
  setListener: (fn: ((event: GrokBuildAttachEvent) => void) | null) => void;
  getStreamError: () => Error | null;
}): Promise<{
  turnId: string | null;
  deliveredAs: string | null;
  routedModel: string | null;
  settledOutcome: string | null;
  thinkingChars: number;
  reply: string | null;
  waitedMs: number;
  timedOut: boolean;
}> {
  const startedAt = Date.now();
  let routedModel: string | null = null;
  let thinkingChars = 0;
  let replyText = '';
  let settledOutcome: string | null = null;
  let expectedTurnId: string | null = null;

  let resolveSettled: (() => void) | null = null;
  const settledPromise = new Promise<void>((resolve) => {
    resolveSettled = resolve;
  });

  opts.setListener((event: GrokBuildAttachEvent) => {
    if (event.interactionUpdate) {
      const u = event.interactionUpdate;
      const routed = extractRoutedModel(u.routedModel);
      if (routed)
        routedModel = routed;
      thinkingChars += deltaChunk(u.thinkingDelta).length;
      replyText += deltaChunk(u.textDelta);
    }
    if (event.turnSettled) {
      const tid = typeof event.turnSettled.turnId === 'string' ? event.turnSettled.turnId : null;
      if (expectedTurnId === null || tid === null || tid === expectedTurnId) {
        settledOutcome = typeof event.turnSettled.outcome === 'string'
          ? event.turnSettled.outcome
          : '(settled)';
        resolveSettled?.();
      }
    }
  });

  const messageId = randomUUID();
  note(`[send] calling ${opts.useSendAction ? 'SendAction' : 'SendMessage'} (mode=${opts.modeEnum}${opts.requestedModel ? `, model=${opts.requestedModel.modelId}` : ''})...`);
  const sendRes = opts.useSendAction
    ? await opts.client.sendAction({
        sessionId: opts.sessionId,
        text: opts.text,
        mode: opts.modeEnum,
        messageId,
        ...(opts.modelId ? { modelId: opts.modelId } : {}),
        ...(opts.requestedModel ? { requestedModel: opts.requestedModel } : {}),
      })
    : await opts.client.sendMessage({
        sessionId: opts.sessionId,
        text: opts.text,
        messageId,
        ...(opts.modelId ? { modelId: opts.modelId } : {}),
      });

  expectedTurnId = typeof sendRes.turnId === 'string' && sendRes.turnId.length > 0 ? sendRes.turnId : null;
  const deliveredAs = typeof sendRes.deliveredAs === 'string' ? sendRes.deliveredAs : null;
  note(`[send] accepted turnId=${expectedTurnId ?? '(none)'} deliveredAs=${deliveredAs ?? '(none)'}`);

  let timedOut = false;
  if (settledOutcome === null) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        resolve();
      }, opts.timeoutMs);
    });
    await Promise.race([settledPromise, timeoutPromise]);
    if (timer !== undefined)
      clearTimeout(timer);
  }

  opts.setListener(null);
  const streamErr = opts.getStreamError();
  if (streamErr)
    throw streamErr;

  return {
    turnId: expectedTurnId,
    deliveredAs,
    routedModel,
    settledOutcome,
    thinkingChars,
    reply: replyText.trim().length > 0 ? replyText.trim() : null,
    waitedMs: Date.now() - startedAt,
    timedOut,
  };
}

async function runStopTest(opts: {
  client: GrokBuildClient;
  sessionId: string;
  timeoutMs: number;
  setListener: (fn: ((event: GrokBuildAttachEvent) => void) | null) => void;
  getStreamError: () => Error | null;
}): Promise<StopResult> {
  const startedAt = Date.now();
  let turnId: string | null = null;
  let settledOutcome: string | null = null;
  const interruptState: {
    promise: Promise<void> | null;
    interrupted: boolean | null;
    error?: string;
  } = {
    promise: null,
    interrupted: null,
  };

  let resolveSettled: (() => void) | null = null;
  const settledPromise = new Promise<void>((resolve) => {
    resolveSettled = resolve;
  });

  const triggerInterrupt = (): Promise<void> => {
    if (interruptState.promise !== null)
      return interruptState.promise;
    if (!turnId)
      return Promise.resolve();
    const targetTurnId = turnId;
    interruptState.promise = (async () => {
      try {
        note(`[stop] calling InterruptTurn(turnId=${targetTurnId})...`);
        const res = await opts.client.interruptTurn(opts.sessionId, targetTurnId, 'Probe interrupt verification');
        interruptState.interrupted = typeof res.interrupted === 'boolean' ? res.interrupted : null;
        note(`[stop] InterruptTurn returned interrupted=${String(interruptState.interrupted)}`);
      }
      catch (err) {
        interruptState.error = formatError(err);
        resolveSettled?.();
      }
    })();
    return interruptState.promise;
  };

  opts.setListener((event: GrokBuildAttachEvent) => {
    if (event.turnStarted?.turnId && !turnId)
      turnId = event.turnStarted.turnId;
    if (event.interactionUpdate && (event.interactionUpdate.textDelta || event.interactionUpdate.thinkingDelta))
      void triggerInterrupt();
    if (event.turnSettled) {
      const tid = typeof event.turnSettled.turnId === 'string' ? event.turnSettled.turnId : null;
      if (turnId === null || tid === null || tid === turnId) {
        settledOutcome = typeof event.turnSettled.outcome === 'string'
          ? event.turnSettled.outcome
          : '(settled)';
        resolveSettled?.();
      }
    }
  });

  note('[stop] sending second turn to verify InterruptTurn...');
  const sendRes = await opts.client.sendMessage({
    sessionId: opts.sessionId,
    text: STOP_PROMPT,
    messageId: randomUUID(),
  });
  if (typeof sendRes.turnId === 'string' && sendRes.turnId.length > 0)
    turnId = sendRes.turnId;

  // Fallback: if no delta arrives within 1.5s, trigger interrupt anyway.
  const fallbackTimer = setTimeout(() => {
    void triggerInterrupt();
  }, 1_500);

  let timedOut = false;
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<void>((resolve) => {
    timeoutTimer = setTimeout(() => {
      timedOut = true;
      resolve();
    }, opts.timeoutMs);
  });

  if (settledOutcome === null)
    await Promise.race([settledPromise, timeoutPromise]);

  clearTimeout(fallbackTimer);

  // Wait for any in-flight InterruptTurn RPC to settle (still bounded by timeoutPromise)
  // before returning so callers never delete the session or tear down HTTP/2 mid-call.
  if (interruptState.promise !== null && !timedOut)
    await Promise.race([interruptState.promise, timeoutPromise]);

  if (timeoutTimer !== undefined)
    clearTimeout(timeoutTimer);
  opts.setListener(null);

  const streamErr = opts.getStreamError();
  return {
    turnId,
    interrupted: interruptState.interrupted,
    settledOutcome,
    waitedMs: Date.now() - startedAt,
    timedOut,
    ...(interruptState.error ? { error: interruptState.error } : streamErr ? { error: formatError(streamErr) } : {}),
  };
}

function printDaemonInfo(info: DaemonInfoSummary): void {
  console.log(
    `daemonInfo: version=${info.daemonVersion ?? '(none)'} processPid=${info.processPid ?? '(none)'} runningSessions=${info.runningSessionCount ?? '(none)'} clientVersion=${info.clientVersion ?? '(none)'} capabilities=${info.capabilities.length}`,
  );
  if (info.extraKeys.length > 0)
    console.log(`  extraKeys: ${info.extraKeys.join(', ')}`);
}

function printModels(models: ModelsSummary): void {
  console.log(
    `models: raw=${models.rawModelCount} groups=${models.groupCount} options=${models.optionCount} multiOptionGroups=${models.multiOptionGroupCount} withParams=${models.modelsWithParametersCount} withVariants=${models.modelsWithVariantsCount} defaultModelId=${models.defaultModelId ?? '(none)'} defaultOptionId=${models.defaultOptionId ?? '(none)'}`,
  );
  if (models.sampleParameterized.length > 0) {
    console.log('  sample parameterized entries:');
    for (const s of models.sampleParameterized) {
      const pStr = s.parameters.map(p => `${p.id}=${p.value}`).join(', ');
      console.log(`    - ${s.optionId} (${s.label}) [${pStr}]`);
    }
  }
}

function printSessions(rows: readonly SanitizedSessionRow[]): void {
  if (rows.length === 0) {
    console.log('sessions: (none)');
    return;
  }
  console.log(`sessions (first ${rows.length}, sanitized — titles omitted):`);
  rows.forEach((row, idx) => {
    const extra = row.extraKeys.length > 0 ? ` extraKeys=[${row.extraKeys.join(',')}]` : '';
    console.log(
      `  ${idx + 1}. id=${row.sessionId} status=${row.status ?? '(none)'} mode=${row.mode ?? '(none)'} model=${row.modelId ?? '(none)'} workspaces=${row.workspaceCount} parent=${row.hasParent} queued=${row.queuedCount} updatedAt=${row.updatedAt ?? '(none)'}${extra}`,
    );
  });
}

function printDecodedSession(summary: DecodeSummary | null): void {
  if (!summary) {
    console.log('decodedSession: (skipped — no sessions)');
    return;
  }
  console.log(
    `decodedSession ${summary.sessionId}: totalTurns=${summary.totalTurns} decodedTurns=${summary.decodedTurns} mode=${summary.mode ?? '(none)'} todos=${summary.todoCount} subagents=${summary.subagentCount} degradedTurns=${summary.degradedTurns} degradedSteps=${summary.degradedSteps}`,
  );
  if (summary.extraConversationStateKeys.length > 0)
    console.log(`  extraConversationStateKeys: ${summary.extraConversationStateKeys.join(', ')}`);
  console.log(`  elements (total=${summary.elementCount}):`);
  for (const [type, count] of sortedEntries(summary.elementTypes))
    console.log(`    ${type}  ${count}`);
  const tools = sortedEntries(summary.toolNames);
  if (tools.length > 0) {
    console.log('  toolNames:');
    for (const [name, count] of tools)
      console.log(`    ${name}  ${count}`);
  }
}

function printWatchKeepalive(summary: KeepaliveSummary): void {
  console.log(
    `watchKeepalive: observed=${(summary.observedMs / 1000).toFixed(2)}s keepalives=${summary.keepaliveCount} timedOut=${summary.timedOut}`,
  );
  console.log(`  offsetsMs: [${summary.keepaliveOffsetsMs.join(', ')}]`);
  console.log(`  intervalsMs: [${summary.keepaliveIntervalsMs.join(', ')}]`);
  console.log(`  eventCounts: ${JSON.stringify(summary.eventCounts)}`);
}

function printSendResult(result: SendResult): void {
  if (!result.createSessionOk) {
    console.error(`[send] CreateSession FAILED (workspace=${result.workspaceMode}): ${result.createSessionError}`);
    return;
  }
  if (result.error) {
    console.error(`[send] FAILED: ${result.error}`);
    return;
  }
  console.log(
    `[send] ok rpc=${result.rpcUsed} workspace=${result.workspaceMode} mode=${result.requestedMode ?? '(default)'} settledMode=${result.settledMode ?? '(none)'} routedModel=${result.routedModel ?? '(none)'} outcome=${result.settledOutcome ?? '(none)'} waited=${((result.waitedMs ?? 0) / 1000).toFixed(2)}s timedOut=${Boolean(result.timedOut)}`,
  );
  if (result.requestedModel)
    console.log(`[send] requestedModel: ${JSON.stringify(result.requestedModel)}`);
  if (result.eventCounts)
    console.log(`[send] events: ${JSON.stringify(result.eventCounts)}`);
  if (result.decodedTurnCount !== undefined)
    console.log(`[send] decodedTurns=${result.decodedTurnCount} elementTypes=${JSON.stringify(result.decodedElementTypes ?? {})}`);
  if (result.reply !== undefined && result.reply !== null) {
    const preview = result.reply.length > REPLY_PREVIEW_MAX
      ? `${result.reply.slice(0, REPLY_PREVIEW_MAX)}…`
      : result.reply;
    console.log(`[send] reply: ${preview}`);
  }
  if (result.stopTest) {
    console.log(
      `[stop] turnId=${result.stopTest.turnId ?? '(none)'} interrupted=${String(result.stopTest.interrupted)} outcome=${result.stopTest.settledOutcome ?? '(none)'} waited=${(result.stopTest.waitedMs / 1000).toFixed(2)}s timedOut=${result.stopTest.timedOut}${result.stopTest.error ? ` error=${result.stopTest.error}` : ''}`,
    );
  }
}

function sortedEntries(counts: Record<string, number>): Array<[string, number]> {
  return Object.entries(counts).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

function note(message: string): void {
  if (args.wantJson)
    console.error(message);
  else
    console.log(message);
}

function formatError(err: unknown): string {
  if (err instanceof GrokBuildError) {
    const parts = [err.message];
    if (err.code)
      parts.push(`code=${err.code}`);
    if (err.status !== undefined)
      parts.push(`status=${err.status}`);
    return parts.join(' ');
  }
  return err instanceof Error ? err.message : String(err);
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

main().catch((err) => {
  console.error('probe failed:', formatError(err));
  process.exit(1);
});
