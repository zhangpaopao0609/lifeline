import type { HubConversation, HubTrajectorySummary } from './client.js';

/** One session title must not push the tab/census row over the socket budget. */
export const TITLE_MAX_CHARS = 120;
export const UNTITLED_CONVERSATION_TITLE = 'Untitled Conversation';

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
