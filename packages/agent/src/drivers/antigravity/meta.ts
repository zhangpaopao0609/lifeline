import type { HubConversation, HubTrajectorySummary } from './client.js';

/** One session title must not push the tab/census row over the socket budget. */
export const TITLE_MAX_CHARS = 120;
export const UNTITLED_CONVERSATION_TITLE = 'Untitled Conversation';

const BACKGROUND_ROLE_MAX_CHARS = 32;
const RUNNING_STATES = new Set(['RUN_STATE_RUNNING', 'CASCADE_RUN_STATUS_RUNNING']);

/** Structural view of `HubHeads` so `meta.ts` stays free of circular imports with `context.ts`. */
export interface HubHeadsView {
  conversations: HubConversation[];
  summaries: Record<string, HubTrajectorySummary>;
}

export interface RunningSubagentInfo {
  id: string;
  role?: string;
  typeName?: string;
  label?: string;
}

export function isHubRunningStatus(runState: string | undefined): boolean {
  return runState !== undefined && RUNNING_STATES.has(runState);
}

/**
 * Antigravity Hub returns child/subagent runs from both `ListConversations`
 * (often without `parentConversationId`, only `rootConversationId !== id`) and
 * `GetAllCascadeTrajectories` (`nestingDepth > 0`, `parentConversationId`,
 * `rootConversationId !== id`, or `subagentSpec`). Hub's own sidebar hides all
 * of them and only lists top-level conversations.
 */
export function isSubagentConversation(conversation: HubConversation | undefined): boolean {
  if (conversation === undefined)
    return false;
  const parent = conversation.metadata?.parentConversationId?.trim();
  if (parent !== undefined && parent.length > 0)
    return true;
  const root = conversation.metadata?.rootConversationId?.trim();
  return root !== undefined && root.length > 0 && root !== conversation.id;
}

export function isSubagentSummary(id: string, summary: HubTrajectorySummary | undefined): boolean {
  const meta = summary?.trajectoryMetadata;
  if (meta === undefined)
    return false;
  if (typeof meta.nestingDepth === 'number' && meta.nestingDepth > 0)
    return true;
  const parent = meta.parentConversationId?.trim();
  if (parent !== undefined && parent.length > 0)
    return true;
  const root = meta.rootConversationId?.trim();
  if (root !== undefined && root.length > 0 && root !== id)
    return true;
  return meta.subagentSpec !== undefined && meta.subagentSpec !== null;
}

export function isHubSubagent(
  id: string,
  conversation: HubConversation | undefined,
  summary: HubTrajectorySummary | undefined,
): boolean {
  return isSubagentConversation(conversation) || isSubagentSummary(id, summary);
}

/**
 * Aggregate currently running descendant subagents onto each top-level root
 * conversation id. Scans both `heads.summaries` (where Hub keeps live child
 * trajectories even when `ListConversations` omits them) and `heads.conversations`.
 */
export function runningSubagentsByRoot(heads: HubHeadsView | null): Map<string, RunningSubagentInfo[]> {
  const byRoot = new Map<string, RunningSubagentInfo[]>();
  if (heads === null)
    return byRoot;

  const { conversationsById, ids } = collectHeadIds(heads);
  for (const id of ids) {
    const conversation = conversationsById.get(id);
    const summary = heads.summaries[id];
    if (!isHubSubagent(id, conversation, summary))
      continue;
    const runState = conversation?.state?.runState ?? summary?.status;
    if (!isHubRunningStatus(runState))
      continue;
    const rootId = resolveRootConversationId(id, conversationsById, heads.summaries);
    if (rootId === undefined)
      continue;
    const info = subagentInfoOf(id, summary);
    const list = byRoot.get(rootId);
    if (list === undefined)
      byRoot.set(rootId, [info]);
    else
      list.push(info);
  }
  return byRoot;
}

/**
 * Subagent conversation ids that are currently active: every running subagent
 * plus any intermediate (non-root) subagent ancestor waiting on a deeper child.
 */
export function activeSubagentConversationIds(heads: HubHeadsView | null): ReadonlySet<string> {
  const active = new Set<string>();
  if (heads === null)
    return active;

  const { conversationsById, ids } = collectHeadIds(heads);
  for (const id of ids) {
    const conversation = conversationsById.get(id);
    const summary = heads.summaries[id];
    if (!isHubSubagent(id, conversation, summary))
      continue;
    const runState = conversation?.state?.runState ?? summary?.status;
    if (!isHubRunningStatus(runState))
      continue;

    const visited = new Set<string>([id]);
    active.add(id);
    let cur = id;
    for (;;) {
      const parent = parentIdOf(cur, conversationsById, heads.summaries);
      if (parent === undefined || visited.has(parent))
        break;
      visited.add(parent);
      if (!isHubSubagent(parent, conversationsById.get(parent), heads.summaries[parent]))
        break;
      active.add(parent);
      cur = parent;
    }
  }
  return active;
}

/** Compact status copy for a parent conversation whose subagents are running while the parent is idle. */
export function formatBackgroundSubagentText(subagents: readonly RunningSubagentInfo[]): string | undefined {
  if (subagents.length === 0)
    return undefined;
  if (subagents.length > 1)
    return `${subagents.length} 个子 Agent 运行中`;
  const raw = subagents[0].label?.trim();
  if (!raw)
    return '子 Agent 运行中';
  const label = raw.length > BACKGROUND_ROLE_MAX_CHARS
    ? `${raw.slice(0, safeCut(raw, BACKGROUND_ROLE_MAX_CHARS))}…`
    : raw;
  return `子 Agent 运行中 · ${label}`;
}

function collectHeadIds(heads: HubHeadsView): {
  conversationsById: Map<string, HubConversation>;
  ids: string[];
} {
  const conversationsById = new Map<string, HubConversation>();
  const idSet = new Set<string>();
  for (const conversation of heads.conversations) {
    conversationsById.set(conversation.id, conversation);
    idSet.add(conversation.id);
  }
  for (const id of Object.keys(heads.summaries))
    idSet.add(id);
  // Deterministic ordering keeps `StateManager.diff` free of key-order churn.
  return { conversationsById, ids: [...idSet].sort() };
}

function parentIdOf(
  id: string,
  conversationsById: ReadonlyMap<string, HubConversation>,
  summaries: Record<string, HubTrajectorySummary>,
): string | undefined {
  const convParent = conversationsById.get(id)?.metadata?.parentConversationId?.trim();
  if (convParent && convParent !== id)
    return convParent;
  const sumParent = summaries[id]?.trajectoryMetadata?.parentConversationId?.trim();
  if (sumParent && sumParent !== id)
    return sumParent;
  return undefined;
}

function rootIdOf(
  id: string,
  conversationsById: ReadonlyMap<string, HubConversation>,
  summaries: Record<string, HubTrajectorySummary>,
): string | undefined {
  const convRoot = conversationsById.get(id)?.metadata?.rootConversationId?.trim();
  if (convRoot && convRoot !== id)
    return convRoot;
  const sumRoot = summaries[id]?.trajectoryMetadata?.rootConversationId?.trim();
  if (sumRoot && sumRoot !== id)
    return sumRoot;
  return undefined;
}

function resolveRootConversationId(
  id: string,
  conversationsById: ReadonlyMap<string, HubConversation>,
  summaries: Record<string, HubTrajectorySummary>,
): string | undefined {
  const directRoot = rootIdOf(id, conversationsById, summaries);
  if (directRoot !== undefined)
    return directRoot;

  const visited = new Set<string>([id]);
  let cur = id;
  for (;;) {
    const parent = parentIdOf(cur, conversationsById, summaries);
    if (parent === undefined)
      return cur === id ? undefined : cur;
    if (visited.has(parent))
      return undefined;
    visited.add(parent);
    const parentRoot = rootIdOf(parent, conversationsById, summaries);
    if (parentRoot !== undefined && !visited.has(parentRoot))
      return parentRoot;
    cur = parent;
  }
}

function subagentInfoOf(id: string, summary: HubTrajectorySummary | undefined): RunningSubagentInfo {
  const spec = summary?.trajectoryMetadata?.subagentSpec;
  const role = specString(spec, ['role']);
  const typeName = specString(spec, ['typeName', 'type_name']);
  const label = role ?? typeName;
  return {
    id,
    ...(role !== undefined ? { role } : {}),
    ...(typeName !== undefined ? { typeName } : {}),
    ...(label !== undefined ? { label } : {}),
  };
}

function specString(spec: Record<string, unknown> | undefined, keys: string[]): string | undefined {
  if (!spec)
    return undefined;
  for (const key of keys) {
    const raw = spec[key];
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (trimmed.length > 0)
        return trimmed;
    }
  }
  return undefined;
}

/**
 * Resolve a human-readable title for a Hub conversation:
 * `annotations.title` -> first line of `state.summary` -> first line of
 * trajectory `summary.summary` -> `'Untitled Conversation'` (never raw UUID).
 */
export function hubConversationTitle(
  conversation: HubConversation | undefined,
  summary: HubTrajectorySummary | undefined,
): string {
  const annotated = conversation?.annotations?.title?.trim();
  const title = annotated !== undefined && annotated.length > 0
    ? annotated
    : firstLine(conversation?.state?.summary)
      ?? firstLine(summary?.summary)
      ?? UNTITLED_CONVERSATION_TITLE;
  return title.length > TITLE_MAX_CHARS ? title.slice(0, safeCut(title, TITLE_MAX_CHARS)) : title;
}

/** Never end a truncated title between a high and low surrogate. */
function safeCut(value: string, max: number): number {
  let cut = Math.max(0, Math.min(max, value.length));
  if (cut > 0 && cut < value.length) {
    const code = value.charCodeAt(cut - 1);
    if (code >= 0xD800 && code <= 0xDBFF)
      cut--;
  }
  return cut;
}

function firstLine(value: string | undefined): string | undefined {
  if (typeof value !== 'string')
    return undefined;
  const line = value.split(/\r?\n/, 1)[0]?.trim();
  return line !== undefined && line.length > 0 ? line : undefined;
}
