/**
 * Read-only probe for a running Antigravity Hub.
 *
 * Default path: discover the daemon, print pid / httpsPort / httpPort / version
 * (never the CSRF token), list the first five conversations of page one, and
 * print the step-type histogram of the newest one. It never writes to the Hub.
 *
 * `--send "<text>"` additionally creates a throwaway conversation, sends one
 * message, polls its steps for up to 60s, then deletes the conversation in a
 * `finally`. The temporary conversation is the only Hub write.
 *
 * Usage:
 *   pnpm exec tsx scripts/probes/probe-antigravity-hub.ts
 *   pnpm exec tsx scripts/probes/probe-antigravity-hub.ts --json
 *   pnpm exec tsx scripts/probes/probe-antigravity-hub.ts --send "只回复 OK"
 */
import type { HubConversation, HubStep } from '../../packages/agent/src/drivers/antigravity/client.js';
import type { HubDaemon } from '../../packages/agent/src/drivers/antigravity/discovery.js';
import { createHubTransport, HubClient } from '../../packages/agent/src/drivers/antigravity/client.js';
import { discoverAntigravityHub } from '../../packages/agent/src/drivers/antigravity/discovery.js';

const LIST_LIMIT = 5;
const SEND_TIMEOUT_MS = 60_000;
const SEND_POLL_INTERVAL_MS = 1_000;
const REPLY_PREVIEW_MAX = 500;
const PLANNER_STEP = 'CORTEX_STEP_TYPE_PLANNER_RESPONSE';
const IDLE_STATES = new Set(['RUN_STATE_IDLE', 'CASCADE_RUN_STATUS_IDLE']);
const USAGE = 'Usage: pnpm exec tsx scripts/probes/probe-antigravity-hub.ts [--json] [--send "<text>"]';

const argv = process.argv.slice(2);
const wantJson = argv.includes('--json');

/** Only pid / ports / version leave this process; `csrfToken` must never be printed. */
interface DaemonInfo {
  pid: number;
  httpsPort: number;
  httpPort: number;
  version: string;
}

interface ConversationRow {
  id: string;
  title: string;
  runState: string | null;
  updateTime: string | null;
}

interface SendResult {
  conversationId: string;
  reply: string | null;
  runState: string | null;
  stepCount: number;
  waitedMs: number;
  timedOut: boolean;
}

interface ProbeReport {
  daemon: DaemonInfo;
  conversations: ConversationRow[];
  stepCount: number;
  stepTypes: Record<string, number>;
  send?: SendResult;
}

function main(): Promise<void> {
  return run();
}

async function run(): Promise<void> {
  const sendText = sendTextFromArgv(argv);

  const daemon = discoverAntigravityHub();
  if (daemon === null) {
    console.error('Antigravity Hub daemon not found');
    process.exit(1);
  }

  const info = describeDaemon(daemon);
  if (!wantJson)
    console.log(`daemon: pid=${info.pid} httpsPort=${info.httpsPort} httpPort=${info.httpPort} version=${info.version}`);

  const client = new HubClient({ daemon, transport: createHubTransport() });
  let rows: ConversationRow[];
  let first: ConversationRow | undefined;
  let steps: HubStep[];
  let stepTypes: Record<string, number>;
  let report: ProbeReport;
  try {
    const { conversations } = await client.listConversations();
    rows = conversations.slice(0, LIST_LIMIT).map(toConversationRow);

    first = rows[0];
    steps = first === undefined ? [] : await client.getSteps(first.id);
    stepTypes = countStepTypes(steps);

    report = {
      daemon: info,
      conversations: rows,
      stepCount: steps.length,
      stepTypes,
    };

    if (sendText !== null) {
      const result = await runSend(client, sendText);
      report.send = result;
      if (result.timedOut)
        process.exitCode = 1;
    }
  }
  finally {
    client.close();
  }

  if (wantJson) {
    // Single line so `--json | head -40` stays parseable. The daemon fields were
    // rebuilt above, so no CSRF token can reach stdout.
    console.log(JSON.stringify(report));
    return;
  }

  printConversations(rows);
  printSteps(first?.id ?? null, steps, stepTypes);
  if (report.send !== undefined)
    printSendResult(report.send);
}

/** `--send` needs a value; every other argument is ignored. */
function sendTextFromArgv(args: string[]): string | null {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--send') {
      const value = args[i + 1];
      if (value === undefined || value.length === 0 || value.startsWith('--')) {
        console.error(`--send needs a message\n${USAGE}`);
        process.exit(1);
      }
      return value;
    }
    if (args[i].startsWith('--send=')) {
      const value = args[i].slice('--send='.length);
      if (value.length === 0) {
        console.error(`--send needs a message\n${USAGE}`);
        process.exit(1);
      }
      return value;
    }
  }
  return null;
}

function describeDaemon(daemon: HubDaemon): DaemonInfo {
  // Field by field on purpose: spreading `daemon` would leak `csrfToken`.
  return {
    pid: daemon.pid,
    httpsPort: daemon.httpsPort,
    httpPort: daemon.httpPort,
    version: daemon.version,
  };
}

function toConversationRow(conversation: HubConversation): ConversationRow {
  return {
    id: conversation.id,
    title: titleOf(conversation),
    runState: conversation.state?.runState ?? null,
    updateTime: conversation.state?.updateTime ?? null,
  };
}

function titleOf(conversation: HubConversation): string {
  const annotated = conversation.annotations?.title?.trim();
  if (annotated !== undefined && annotated.length > 0)
    return annotated;
  const summary = conversation.state?.summary ?? '';
  const firstLine = summary.split(/\r?\n/, 1)[0]?.trim() ?? '';
  return firstLine.length > 0 ? firstLine : '(untitled)';
}

function countStepTypes(steps: HubStep[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const step of steps) {
    const type = typeof step.type === 'string' && step.type.length > 0 ? step.type : '(unknown)';
    counts[type] = (counts[type] ?? 0) + 1;
  }
  return counts;
}

function printConversations(rows: ConversationRow[]): void {
  if (rows.length === 0) {
    console.log('conversations: (none)');
    return;
  }
  console.log(`conversations (page 1, first ${rows.length}):`);
  rows.forEach((row, index) => {
    console.log(`  ${index + 1}. id=${row.id} runState=${row.runState ?? '(none)'} updateTime=${row.updateTime ?? '(none)'}`);
    console.log(`     title: ${row.title}`);
  });
}

function printSteps(conversationId: string | null, steps: HubStep[], stepTypes: Record<string, number>): void {
  if (conversationId === null) {
    console.log('steps: (skipped — no conversations)');
    return;
  }
  console.log(`steps for ${conversationId}: total=${steps.length}`);
  if (steps.length === 0) {
    console.log('  (no steps)');
    return;
  }
  for (const [type, count] of sortedStepTypes(stepTypes))
    console.log(`  ${type}  ${count}`);
}

function sortedStepTypes(stepTypes: Record<string, number>): Array<[string, number]> {
  return Object.entries(stepTypes).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

async function runSend(client: HubClient, text: string): Promise<SendResult> {
  const conversationId = await client.createConversation();
  note(`[send] created conversation ${conversationId}`);
  try {
    await client.sendMessage(conversationId, text);
    note(`[send] sent: ${text}`);
    note(`[send] polling steps for up to ${SEND_TIMEOUT_MS / 1000}s...`);
    const result = await waitForReply(client, conversationId);
    note(`[send] runState=${result.runState ?? '(none)'} steps=${result.stepCount} waited=${(result.waitedMs / 1000).toFixed(1)}s`);
    return result;
  }
  finally {
    try {
      await client.deleteConversation(conversationId);
      note(`[send] deleted conversation ${conversationId}`);
    }
    catch (err) {
      console.error(`[send] failed to delete conversation ${conversationId}: ${errorMessage(err)}`);
    }
  }
}

/** Poll `getSteps` + `getConversation` once a second until reply text or idle. */
async function waitForReply(client: HubClient, conversationId: string): Promise<SendResult> {
  const startedAt = Date.now();
  const deadline = startedAt + SEND_TIMEOUT_MS;
  let steps: HubStep[] = [];
  let reply: string | null = null;
  let runState: string | null = null;
  let idle = false;

  for (;;) {
    steps = await client.getSteps(conversationId);
    reply = latestPlannerText(steps);
    runState = (await client.getConversation(conversationId))?.state?.runState ?? null;
    idle = runState !== null && IDLE_STATES.has(runState);

    const now = Date.now();
    if (reply !== null || idle || now >= deadline)
      break;
    await delay(Math.min(SEND_POLL_INTERVAL_MS, deadline - now));
  }

  return {
    conversationId,
    reply,
    runState,
    stepCount: steps.length,
    waitedMs: Date.now() - startedAt,
    timedOut: reply === null && !idle,
  };
}

/** Latest `PLANNER_RESPONSE` text, preferring `modifiedResponse` over `response`. */
function latestPlannerText(steps: HubStep[]): string | null {
  for (let index = steps.length - 1; index >= 0; index--) {
    const step = steps[index];
    if (step.type !== PLANNER_STEP)
      continue;
    const payload = asRecord(step.plannerResponse);
    if (payload === null)
      continue;
    for (const key of ['modifiedResponse', 'response']) {
      const value = payload[key];
      if (typeof value === 'string' && value.trim().length > 0)
        return value;
    }
  }
  return null;
}

function printSendResult(result: SendResult): void {
  if (result.timedOut) {
    console.error(`[send] timed out after ${SEND_TIMEOUT_MS / 1000}s without a reply`);
    return;
  }
  if (result.reply === null) {
    console.log('[send] run went idle without PLANNER_RESPONSE text');
    return;
  }
  const reply = result.reply.length > REPLY_PREVIEW_MAX
    ? `${result.reply.slice(0, REPLY_PREVIEW_MAX)}…`
    : result.reply;
  console.log(`[send] reply:\n${reply}`);
}

/** Progress goes to stderr in `--json` mode so stdout stays pure JSON. */
function note(message: string): void {
  if (wantJson)
    console.error(message);
  else
    console.log(message);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return null;
  return value as Record<string, unknown>;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

main().catch((err) => {
  console.error('probe failed:', errorMessage(err));
  process.exit(1);
});
