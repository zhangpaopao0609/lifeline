import type {
  Approval,
  ApprovalAction,
  AssistantMessage,
  ChatElement,
  CodeBlockItem,
  DiffLineKind,
  HubInteraction,
  HumanMessage,
  MessageHeader,
  ModeInfo,
  ModeOption,
  PlanBlock,
  PlanTodo,
  Questionnaire,
  QuestionnaireOption,
  QuestionnaireQuestion,
  ThoughtBlock,
  TodoListBlock,
  ToolCallElement,
} from '@lifeline/protocol';
import type { DecodedTodoItem, DecodedToolCall, DecodedTurn } from './blobs.js';
import type { GrokBuildPendingInteraction } from './client.js';

const ASSISTANT_TEXT_MAX_CHARS = 64 * 1024;
const THOUGHT_DETAIL_MAX_CHARS = 32 * 1024;
const TOOL_DETAILS_MAX_CHARS = 2048;
const RUN_OUTPUT_MAX_CHARS = 4096;
const TOOL_SUMMARY_MAX_CHARS = 200;
const DIFF_MAX_LINES = 200;
const DIFF_MAX_CHARS = 16 * 1024;
const PREVIEW_MAX_CHARS = 200;
const MAX_HUB_INTERACTION_OPTIONS = 64;
const TRUNCATION_MARK = '…[truncated]';

const DIFF_HEADER_RE = /^(?:\+\+\+|---)(?:\s|$)/;

/** Track unseen interaction signatures so we log once instead of spamming every update. */
const warnedInteractionKeys = new Set<string>();

export type GrokModeId = 'agent' | 'plan' | 'ask' | 'debug';

export const GROK_MODE_OPTIONS: readonly ModeOption[] = [
  { id: 'agent', label: 'Agent', icon: 'infinity' },
  { id: 'plan', label: 'Plan', icon: 'todos' },
  { id: 'ask', label: 'Ask', icon: 'chat' },
  { id: 'debug', label: 'Debug', icon: 'bug' },
] as const;

const MODE_OPTION_BY_ID: Record<GrokModeId, ModeOption> = {
  agent: GROK_MODE_OPTIONS[0],
  plan: GROK_MODE_OPTIONS[1],
  ask: GROK_MODE_OPTIONS[2],
  debug: GROK_MODE_OPTIONS[3],
};

const AGENT_MODE_ENUM_BY_ID: Record<GrokModeId, string> = {
  agent: 'AGENT_MODE_AGENT',
  plan: 'AGENT_MODE_PLAN',
  ask: 'AGENT_MODE_ASK',
  debug: 'AGENT_MODE_DEBUG',
};

export interface LiveOverlayTool {
  toolCallId: string;
  toolName?: string;
  status: ToolCallElement['status'];
  action: string;
  details: string;
  summaryText?: string;
  filename?: string;
  additions?: number;
  deletions?: number;
  diffString?: string;
  startedAtMs?: number;
  completedAtMs?: number;
}

export interface LiveTurnOverlay {
  turnId: string;
  baseTurnCount: number;
  userMessageId?: string;
  userText?: string;
  startedAtMs: number;
  thinkingText: string;
  thinkingDurationMs?: number;
  assistantText: string;
  tools: LiveOverlayTool[];
  settled: boolean;
  settledAtMs?: number;
}

export interface MappedGrokSession {
  messages: ChatElement[];
  headers: MessageHeader[];
}

interface MappedQuestionOption extends QuestionnaireOption {
  optionId: string;
}

interface MappedQuestion extends QuestionnaireQuestion {
  options: MappedQuestionOption[];
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return null;
  return value as Record<string, unknown>;
}

function stringField(record: Record<string, unknown> | null | undefined, keys: readonly string[]): string | undefined {
  if (!record)
    return undefined;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.length > 0)
      return value;
  }
  return undefined;
}

function nonNegIntField(record: Record<string, unknown> | null | undefined, keys: readonly string[]): number | undefined {
  if (!record)
    return undefined;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && Number.isSafeInteger(value))
      return value;
    if (typeof value === 'string' && /^\d+$/.test(value)) {
      const parsed = Number(value);
      if (Number.isInteger(parsed) && parsed >= 0 && Number.isSafeInteger(parsed))
        return parsed;
    }
  }
  return undefined;
}

function stringListField(record: Record<string, unknown> | null | undefined, keys: readonly string[]): string[] {
  if (!record)
    return [];
  for (const key of keys) {
    const value = record[key];
    if (Array.isArray(value)) {
      const items = value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
      if (items.length > 0)
        return items;
    }
  }
  return [];
}

/** Never end a slice between a high and low surrogate; keep the pair or drop both. */
function safeCut(value: string, max: number): number {
  let cut = Math.max(0, Math.min(max, value.length));
  if (cut > 0 && cut < value.length) {
    const code = value.charCodeAt(cut - 1);
    if (code >= 0xD800 && code <= 0xDBFF)
      cut--;
  }
  return cut;
}

function truncate(value: string, max: number): string {
  if (value.length <= max)
    return value;
  const cut = safeCut(value, max - TRUNCATION_MARK.length);
  return `${value.slice(0, cut)}${TRUNCATION_MARK}`;
}

function firstLine(value: string | undefined): string | undefined {
  if (typeof value !== 'string')
    return undefined;
  const line = value.split(/\r?\n/, 1)[0]?.trim();
  return line && line.length > 0 ? line : undefined;
}

function createdAtField(ts: number | undefined): { createdAt?: number } {
  return typeof ts === 'number' && Number.isFinite(ts) && ts > 0 ? { createdAt: ts } : {};
}

function previewField(raw: string | undefined): { preview?: string } {
  if (!raw)
    return {};
  const trimmed = raw.trim();
  if (trimmed.length === 0)
    return {};
  return { preview: trimmed.slice(0, safeCut(trimmed, PREVIEW_MAX_CHARS)) };
}

function mapTodoStatus(status: DecodedTodoItem['status']): PlanTodo['status'] {
  if (status === 'completed' || status === 'in_progress' || status === 'pending')
    return status;
  return 'pending';
}

function mapTodos(items: readonly DecodedTodoItem[] | undefined): PlanTodo[] {
  if (!items || items.length === 0)
    return [];
  const out: PlanTodo[] = [];
  for (const item of items) {
    const text = item.content.trim() || item.id.trim();
    if (text.length === 0)
      continue;
    out.push({ text, status: mapTodoStatus(item.status) });
  }
  return out;
}

function isUnifiedDiffMetaLine(line: string): boolean {
  return DIFF_HEADER_RE.test(line)
    || line.startsWith('diff --git ')
    || line.startsWith('index ')
    || line.startsWith('\\ No newline')
    || line.startsWith('old mode ')
    || line.startsWith('new mode ')
    || line.startsWith('new file mode ')
    || line.startsWith('deleted file mode ');
}

function parseUnifiedDiffBlock(
  raw: string | undefined,
  filename: string | undefined,
): { diffBlock: CodeBlockItem; additions: number; deletions: number } | undefined {
  if (!raw || raw.trim().length === 0)
    return undefined;

  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '')
    lines.pop();

  let additions = 0;
  let deletions = 0;
  const diffLines: Array<{ kind: DiffLineKind; text: string }> = [];

  for (const line of lines) {
    let kind: DiffLineKind;
    let text: string;
    if (line.startsWith('@@')) {
      kind = 'hunk';
      text = line;
    }
    else if (isUnifiedDiffMetaLine(line)) {
      kind = 'meta';
      text = line;
    }
    else if (line.startsWith('+')) {
      kind = 'add';
      text = line.slice(1);
      additions++;
    }
    else if (line.startsWith('-')) {
      kind = 'rem';
      text = line.slice(1);
      deletions++;
    }
    else {
      kind = 'ctx';
      text = line.startsWith(' ') ? line.slice(1) : line;
    }
    if (diffLines.length < DIFF_MAX_LINES)
      diffLines.push({ kind, text });
  }

  if (lines.length > DIFF_MAX_LINES)
    diffLines.push({ kind: 'meta', text: `… (${lines.length - DIFF_MAX_LINES} more lines)` });

  return {
    additions,
    deletions,
    diffBlock: {
      blockKind: 'diff',
      ...(filename ? { filename } : {}),
      code: truncate(raw, DIFF_MAX_CHARS),
      diffLines,
    },
  };
}

function formatThinkingDuration(durationMs?: number, startedAtMs?: number, completedAtMs?: number): string {
  if (typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0)
    return `${Math.round(durationMs)}ms`;
  if (
    typeof startedAtMs === 'number'
    && typeof completedAtMs === 'number'
    && Number.isFinite(startedAtMs)
    && Number.isFinite(completedAtMs)
    && completedAtMs > startedAtMs
  ) {
    return `${Math.round(completedAtMs - startedAtMs)}ms`;
  }
  return '';
}

function normalizeModeId(raw: string | undefined): GrokModeId | undefined {
  if (!raw)
    return undefined;
  const normalized = raw.trim().toLowerCase().replace(/^agent_mode_/, '');
  if (normalized === 'agent' || normalized === 'plan' || normalized === 'ask' || normalized === 'debug')
    return normalized;
  return undefined;
}

/**
 * Map a canonical Lifeline mode id (`agent` | `plan` | `ask` | `debug`) to its
 * Grok Build `AGENT_MODE_*` proto enum, or `undefined` if unrecognized.
 */
export function agentModeEnumOf(modeId: string): string | undefined {
  const key = modeId.trim().toLowerCase();
  if (key === 'agent' || key === 'plan' || key === 'ask' || key === 'debug')
    return AGENT_MODE_ENUM_BY_ID[key];
  return undefined;
}

/**
 * Build a `ModeInfo` from Grok Build's `AGENT_MODE_*` string and an optional
 * session-level mode override.
 *
 * `ModeInfo.current` is always set to the display label (`'Agent' | 'Plan' |
 * 'Ask' | 'Debug'`) because `ModeModelPicker.tsx` matches `m.label === mode.current`,
 * alongside canonical `currentId`.
 */
export function modeInfoFromAgentMode(rawMode: string | undefined, overrideId?: string): ModeInfo {
  const resolvedId = normalizeModeId(overrideId) ?? normalizeModeId(rawMode) ?? 'agent';
  const option = MODE_OPTION_BY_ID[resolvedId];
  return {
    current: option.label,
    currentId: option.id,
    available: GROK_MODE_OPTIONS.map(opt => ({ ...opt })),
  };
}

function buildToolElement(
  id: string,
  flatIndex: number,
  tool: Pick<
    DecodedToolCall,
    'toolCallId' | 'status' | 'action' | 'details' | 'summaryText' | 'filename' | 'additions' | 'deletions' | 'diffString' | 'startedAtMs' | 'completedAtMs'
  > & { toolName?: string },
  fallbackCreatedAt?: number,
): { element: ToolCallElement; createdAt: number | undefined; preview: string } {
  const toolCallId = tool.toolCallId.trim().length > 0 ? tool.toolCallId : id;
  const diffInfo = parseUnifiedDiffBlock(tool.diffString, tool.filename);
  const additions = tool.additions ?? diffInfo?.additions;
  const deletions = tool.deletions ?? diffInfo?.deletions;
  const detailsLimit = tool.toolName === 'shell' ? RUN_OUTPUT_MAX_CHARS : TOOL_DETAILS_MAX_CHARS;
  const details = truncate(tool.details, detailsLimit);
  const summaryText = tool.summaryText && tool.summaryText.trim().length > 0
    ? truncate(tool.summaryText.trim(), TOOL_SUMMARY_MAX_CHARS)
    : undefined;
  const createdAt = tool.startedAtMs ?? tool.completedAtMs ?? fallbackCreatedAt;

  const element: ToolCallElement = {
    type: 'tool',
    id,
    flatIndex,
    toolCallId,
    status: tool.status,
    action: tool.action,
    ...(tool.toolName ? { toolName: tool.toolName } : {}),
    details,
    ...(tool.filename ? { filename: tool.filename } : {}),
    ...(summaryText ? { summaryText } : {}),
    ...(additions !== undefined ? { additions } : {}),
    ...(deletions !== undefined ? { deletions } : {}),
    ...(diffInfo ? { diffBlock: diffInfo.diffBlock } : {}),
    ...createdAtField(createdAt),
  };

  return {
    element,
    createdAt,
    preview: summaryText || tool.filename || details || tool.action,
  };
}

/**
 * Project decoded Grok Build turns plus active/settled streaming overlays into
 * Lifeline's timeline `ChatElement[]` and aligned `MessageHeader[]`.
 */
export function mapGrokTurns(
  turns: readonly DecodedTurn[],
  overlays: readonly LiveTurnOverlay[] = [],
  opts?: { includeProcess?: boolean; startTurnOffset?: number },
): MappedGrokSession {
  const includeProcess = opts?.includeProcess !== false;
  const startTurnOffset = typeof opts?.startTurnOffset === 'number' && Number.isFinite(opts.startTurnOffset)
    ? Math.max(0, Math.floor(opts.startTurnOffset))
    : 0;

  const messages: ChatElement[] = [];
  const headers: MessageHeader[] = [];
  const seenIds = new Set<string>();
  const decodedUserMessageIds = new Set<string>();

  const uniqueId = (raw: string): string => {
    const base = raw.length > 0 ? raw : `item:${messages.length}`;
    if (!seenIds.has(base)) {
      seenIds.add(base);
      return base;
    }
    let suffix = 2;
    while (seenIds.has(`${base}:${suffix}`))
      suffix++;
    const resolved = `${base}:${suffix}`;
    seenIds.add(resolved);
    return resolved;
  };

  const push = (
    element: ChatElement,
    role: MessageHeader['role'],
    createdAt: number | undefined,
    preview: string | undefined,
    complete: boolean,
    thinkingDurationMs?: number,
  ): void => {
    messages.push(element);
    headers.push({
      messageId: element.id,
      role,
      createdAt: typeof createdAt === 'number' && Number.isFinite(createdAt) && createdAt > 0 ? createdAt : 0,
      ...previewField(preview),
      ...(typeof thinkingDurationMs === 'number' && Number.isFinite(thinkingDurationMs) && thinkingDurationMs > 0
        ? { thinkingDurationMs }
        : {}),
      complete,
    });
  };

  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i];
    const turnIdx = startTurnOffset + i;

    if (turn.kind === 'shell') {
      if (!includeProcess)
        continue;
      const command = turn.command.trim();
      const output = turn.output.trim();
      if (command.length === 0 && output.length === 0)
        continue;
      const id = uniqueId(`t:${turnIdx}:shell`);
      const action = turn.exitCode !== undefined && turn.exitCode !== 0
        ? `Run command (exit ${turn.exitCode})`
        : 'Run command';
      const status: ToolCallElement['status'] = turn.degraded || (turn.exitCode !== undefined && turn.exitCode !== 0)
        ? 'error'
        : 'completed';
      const rawDetails = command && output
        ? `$ ${command}\n\n${output}`
        : command
          ? `$ ${command}`
          : output;
      const summaryText = firstLine(command);
      const { element, preview } = buildToolElement(id, messages.length, {
        toolCallId: id,
        toolName: 'shell',
        status,
        action,
        details: rawDetails,
        ...(summaryText ? { summaryText } : {}),
      });
      push(element, 'tool', undefined, preview, true);
      continue;
    }

    const userMsgId = turn.userMessage?.messageId || turn.userMessageId || '';
    if (userMsgId.length > 0)
      decodedUserMessageIds.add(userMsgId);

    if (turn.userMessage && turn.userMessage.text.trim().length > 0) {
      const id = uniqueId(userMsgId.length > 0 ? `user:${userMsgId}` : `t:${turnIdx}:user`);
      const ts = turn.userMessage.startedAtMs;
      const human: HumanMessage = {
        type: 'human',
        id,
        flatIndex: messages.length,
        text: turn.userMessage.text,
        mentions: [],
        ...createdAtField(ts),
      };
      push(human, 'human', ts, human.text, true);
    }

    for (let s = 0; s < turn.steps.length; s++) {
      const step = turn.steps[s];

      if (step.kind === 'thinking') {
        if (!includeProcess)
          continue;
        const detail = step.text.trim();
        const duration = formatThinkingDuration(step.durationMs, step.startedAtMs, step.completedAtMs);
        if (detail.length === 0 && duration.length === 0)
          continue;
        // Never suffix with `:think` — ContentLiveRuntime.elementBubbleId strips `:think`.
        const id = uniqueId(`t:${turnIdx}:s:${s}:thought`);
        const ts = step.startedAtMs ?? step.completedAtMs;
        const thought: ThoughtBlock = {
          type: 'thought',
          id,
          flatIndex: messages.length,
          duration,
          ...(detail.length > 0 ? { detail: truncate(detail, THOUGHT_DETAIL_MAX_CHARS) } : {}),
          thoughtKind: 'thinking_step',
          ...createdAtField(ts),
        };
        push(thought, 'assistant', ts, detail || 'Thought', true, step.durationMs);
        continue;
      }

      if (step.kind === 'assistant') {
        if (step.text.trim().length === 0)
          continue;
        const id = uniqueId(`t:${turnIdx}:s:${s}:assistant`);
        const ts = step.startedAtMs ?? step.completedAtMs;
        const text = truncate(step.text, ASSISTANT_TEXT_MAX_CHARS);
        const assistant: AssistantMessage = {
          type: 'assistant',
          id,
          flatIndex: messages.length,
          text,
          ...createdAtField(ts),
        };
        push(assistant, 'assistant', ts, text, true);
        continue;
      }

      // step.kind === 'tool'
      const toolCall = step.toolCall;
      const ts = toolCall.startedAtMs ?? toolCall.completedAtMs;

      const isTerminalFailure = toolCall.status === 'error' || toolCall.status === 'cancelled';

      const hasPlanContent = Boolean(
        toolCall.plan
        && (
          toolCall.plan.name?.trim()
          || toolCall.plan.overview?.trim()
          || toolCall.plan.plan.trim()
          || (toolCall.plan.todos && toolCall.plan.todos.length > 0)
        ),
      );
      if (toolCall.toolName === 'create_plan' && !isTerminalFailure && toolCall.plan && hasPlanContent) {
        const id = uniqueId(toolCall.toolCallId ? `plan:${toolCall.toolCallId}` : `t:${turnIdx}:s:${s}:plan`);
        const todos = mapTodos(toolCall.plan.todos ?? toolCall.todos);
        const todosCompleted = todos.filter(t => t.status === 'completed').length;
        const title = toolCall.plan.name?.trim()
          || firstLine(toolCall.plan.overview)
          || firstLine(toolCall.plan.plan)
          || 'Plan';
        const rawDesc = toolCall.plan.overview?.trim() || toolCall.plan.plan.trim();
        const description = rawDesc.length > 0 ? truncate(rawDesc, TOOL_DETAILS_MAX_CHARS) : undefined;
        const plan: PlanBlock = {
          type: 'plan',
          id,
          flatIndex: messages.length,
          label: 'Plan',
          title,
          todosCompleted,
          todosTotal: todos.length,
          ...(description ? { description } : {}),
          ...(todos.length > 0 ? { todos } : {}),
        };
        push(plan, 'assistant', ts, title, toolCall.status !== 'loading');
        continue;
      }

      if (toolCall.toolName === 'update_todos' && !isTerminalFailure) {
        const todos = mapTodos(toolCall.todos);
        if (todos.length > 0) {
          const id = uniqueId(toolCall.toolCallId ? `todos:${toolCall.toolCallId}` : `t:${turnIdx}:s:${s}:todos`);
          const todosCompleted = todos.filter(t => t.status === 'completed').length;
          const todoList: TodoListBlock = {
            type: 'todo_list',
            id,
            flatIndex: messages.length,
            title: 'To-dos',
            todosCompleted,
            todosTotal: todos.length,
            todos,
          };
          push(todoList, 'assistant', ts, `To-dos (${todosCompleted}/${todos.length})`, toolCall.status !== 'loading');
          continue;
        }
        continue;
      }

      if (!includeProcess)
        continue;

      const id = uniqueId(toolCall.toolCallId || `t:${turnIdx}:s:${s}:tool`);
      const { element, createdAt, preview } = buildToolElement(id, messages.length, toolCall);
      push(element, 'tool', createdAt, preview, toolCall.status !== 'loading');
    }
  }

  // Append active & settled LiveTurnOverlay items in order without dropping queued turns.
  for (let o = 0; o < overlays.length; o++) {
    const overlay = overlays[o];
    if (overlay.userMessageId && decodedUserMessageIds.has(overlay.userMessageId))
      continue;

    const turnKey = overlay.turnId.trim().length > 0 ? overlay.turnId.trim() : String(o);
    const ts = overlay.startedAtMs > 0 ? overlay.startedAtMs : undefined;
    const overlayComplete = overlay.settled === true;

    if (overlay.userText && overlay.userText.trim().length > 0) {
      const id = uniqueId(overlay.userMessageId ? `user:${overlay.userMessageId}` : `live:${turnKey}:user`);
      const human: HumanMessage = {
        type: 'human',
        id,
        flatIndex: messages.length,
        text: overlay.userText,
        mentions: [],
        ...createdAtField(ts),
      };
      push(human, 'human', ts, human.text, true);
    }

    if (includeProcess && overlay.thinkingText.trim().length > 0) {
      const id = uniqueId(`live:${turnKey}:thought`);
      const detail = overlay.thinkingText.trim();
      const duration = formatThinkingDuration(overlay.thinkingDurationMs);
      const thought: ThoughtBlock = {
        type: 'thought',
        id,
        flatIndex: messages.length,
        duration,
        detail: truncate(detail, THOUGHT_DETAIL_MAX_CHARS),
        thoughtKind: 'thinking_step',
        ...createdAtField(ts),
      };
      push(thought, 'assistant', ts, detail, overlayComplete, overlay.thinkingDurationMs);
    }

    if (includeProcess) {
      for (let ti = 0; ti < overlay.tools.length; ti++) {
        const tool = overlay.tools[ti];
        const id = uniqueId(tool.toolCallId || `live:${turnKey}:tool:${ti}`);
        const { element, createdAt, preview } = buildToolElement(id, messages.length, tool, ts);
        push(element, 'tool', createdAt, preview, tool.status !== 'loading');
      }
    }

    if (overlay.assistantText.trim().length > 0) {
      const id = uniqueId(`live:${turnKey}:assistant`);
      const text = truncate(overlay.assistantText, ASSISTANT_TEXT_MAX_CHARS);
      const assistantTs = overlay.settledAtMs ?? ts;
      const assistant: AssistantMessage = {
        type: 'assistant',
        id,
        flatIndex: messages.length,
        text,
        ...createdAtField(assistantTs),
      };
      push(assistant, 'assistant', assistantTs, text, overlayComplete);
    }
  }

  return { messages, headers };
}

function approvalActions(): ApprovalAction[] {
  return [
    { label: '允许', type: 'approve', selectorPath: 'hub:allow' },
    { label: '拒绝', type: 'reject', selectorPath: 'hub:deny' },
  ];
}

function warnUnhandledInteractionOnce(signature: string): void {
  if (warnedInteractionKeys.has(signature))
    return;
  warnedInteractionKeys.add(signature);
  console.warn(`[grok-build] Unhandled pending interaction (${signature}); skipping`);
}

function normalizeExecOperationType(
  op: Record<string, unknown> | null,
): 'SHELL' | 'WRITE' | 'DELETE' | 'READ' | 'MCP' | undefined {
  if (!op)
    return undefined;
  const raw = stringField(op, ['type', 'operationType', 'operation_type']);
  if (raw) {
    const upper = raw.trim().toUpperCase();
    if (upper === 'SHELL' || upper.endsWith('_SHELL'))
      return 'SHELL';
    if (upper === 'WRITE' || upper.endsWith('_WRITE'))
      return 'WRITE';
    if (upper === 'DELETE' || upper.endsWith('_DELETE'))
      return 'DELETE';
    if (upper === 'READ' || upper.endsWith('_READ'))
      return 'READ';
    if (upper === 'MCP' || upper.endsWith('_MCP'))
      return 'MCP';
  }
  if (asRecord(op.shell))
    return 'SHELL';
  if (asRecord(op.write))
    return 'WRITE';
  if (asRecord(op.delete))
    return 'DELETE';
  if (asRecord(op.read))
    return 'READ';
  if (asRecord(op.mcp))
    return 'MCP';
  return undefined;
}

function joinWithReason(head: string, reason: string | undefined): string {
  if (!reason || reason === head)
    return head;
  if (!head)
    return reason;
  return `${head}\n${reason}`;
}

function formatExecApproval(
  sessionId: string,
  interactionId: string,
  execApproval: Record<string, unknown>,
): Approval {
  const op = asRecord(execApproval.operation);
  const opType = normalizeExecOperationType(op);
  const nestedOp = opType ? asRecord(op?.[opType.toLowerCase()]) : null;
  const reason = stringField(op, ['reason', 'description'])
    ?? stringField(nestedOp, ['reason', 'description'])
    ?? stringField(execApproval, ['reason', 'description']);

  const singlePath = stringField(op, ['path', 'filePath', 'file_path'])
    ?? stringField(nestedOp, ['path', 'filePath', 'file_path']);
  const multiPaths = stringListField(op, ['paths', 'filePaths', 'file_paths']);
  const nestedPaths = stringListField(nestedOp, ['paths', 'filePaths', 'file_paths']);
  const pathList = singlePath ?? (multiPaths.length > 0 ? multiPaths.join(', ') : nestedPaths.join(', '));

  let description: string;
  switch (opType) {
    case 'SHELL': {
      const command = stringField(op, ['command', 'commandLine', 'command_line'])
        ?? stringField(nestedOp, ['command', 'commandLine', 'command_line']);
      description = joinWithReason(command ? `$ ${command}` : 'Run command', reason);
      break;
    }
    case 'WRITE':
      description = joinWithReason(pathList ? `Write ${pathList}` : 'Write file', reason);
      break;
    case 'DELETE':
      description = joinWithReason(pathList ? `Delete ${pathList}` : 'Delete file', reason);
      break;
    case 'READ':
      description = joinWithReason(pathList ? `Read ${pathList}` : 'Read file', reason);
      break;
    case 'MCP': {
      const serverName = stringField(op, ['serverName', 'server_name', 'serverId', 'server_id'])
        ?? stringField(nestedOp, ['serverName', 'server_name', 'serverId', 'server_id']);
      const toolName = stringField(op, ['toolName', 'tool_name', 'name'])
        ?? stringField(nestedOp, ['toolName', 'tool_name', 'name']);
      const target = serverName && toolName ? `${serverName}/${toolName}` : (toolName ?? serverName);
      description = joinWithReason(target ? `MCP ${target}` : 'MCP tool', reason);
      break;
    }
    default:
      description = reason ?? '需要授权';
      break;
  }

  return {
    id: interactionId,
    description,
    actions: approvalActions(),
    interaction: {
      transport: 'hub',
      conversationId: sessionId,
      trajectoryId: interactionId,
      stepIndex: 0,
      kind: opType === 'SHELL' ? 'run_command' : 'permission',
    },
  };
}

function formatAskQuestion(
  sessionId: string,
  interactionId: string,
  stepIndex: number,
  rawAsk: Record<string, unknown>,
): Questionnaire | null {
  const payload = asRecord(rawAsk.args) ?? rawAsk;
  const rawQuestions = Array.isArray(payload.questions) ? payload.questions : [];
  if (rawQuestions.length === 0)
    return null;

  const title = stringField(payload, ['title']);
  const questions: MappedQuestion[] = rawQuestions.map((rawQuestion, questionIndex) => {
    const q = asRecord(rawQuestion) ?? {};
    const rawOptions = Array.isArray(q.options) ? q.options : [];
    const options: MappedQuestionOption[] = rawOptions.map((rawOption, optionIndex) => {
      const opt = asRecord(rawOption) ?? {};
      const optionId = stringField(opt, ['id', 'optionId', 'option_id']) ?? String(optionIndex + 1);
      const label = stringField(opt, ['label', 'text', 'title']) ?? optionId;
      return {
        letter: String(optionIndex + 1),
        label,
        isFreeform: opt.isFreeform === true || opt.is_freeform === true,
        selectorPath: `hub:${questionIndex}:${optionId}`,
        optionId,
      };
    });
    const text = stringField(q, ['prompt', 'question', 'text']) ?? title ?? '';
    const multiSelect = q.allowMultiple === true
      || q.allow_multiple === true
      || q.isMultiSelect === true
      || q.is_multi_select === true;
    return {
      number: String(questionIndex + 1),
      text,
      options,
      isActive: true,
      multiSelect,
    };
  });

  const interaction: HubInteraction = {
    transport: 'hub',
    conversationId: sessionId,
    trajectoryId: interactionId,
    stepIndex,
    kind: 'ask_question',
  };
  if (questions.length === 1) {
    const first = questions[0];
    interaction.question = first.text;
    interaction.options = first.options
      .slice(0, MAX_HUB_INTERACTION_OPTIONS)
      .map(opt => ({ id: opt.optionId, text: opt.label }));
    interaction.multiSelect = first.multiSelect === true;
  }

  return {
    composerId: sessionId,
    questions,
    activeIndex: 0,
    totalLabel: '',
    skipSelectorPath: 'hub:skip',
    continueSelectorPath: 'hub:submit',
    continueDisabled: false,
    skipLabel: '取消',
    continueLabel: '提交',
    interaction,
  };
}

function formatQueryApproval(
  sessionId: string,
  interactionId: string,
  stepIndex: number,
  description: string,
): Approval {
  return {
    id: interactionId,
    description,
    actions: approvalActions(),
    interaction: {
      transport: 'hub',
      conversationId: sessionId,
      trajectoryId: interactionId,
      stepIndex,
      kind: 'approval',
    },
  };
}

function formatSwitchModeDescription(raw: Record<string, unknown>): string {
  const payload = asRecord(raw.args) ?? raw;
  const target = stringField(payload, ['toModeId', 'to_mode_id', 'targetMode', 'target_mode', 'mode', 'modeId', 'mode_id']);
  const reason = stringField(payload, ['explanation', 'reason', 'description', 'message']);
  const modeId = normalizeModeId(target);
  const label = modeId ? MODE_OPTION_BY_ID[modeId].label : target;
  return joinWithReason(label ? `Switch mode to ${label}` : 'Switch mode', reason);
}

function formatWebSearchDescription(raw: Record<string, unknown>): string {
  const payload = asRecord(raw.args) ?? raw;
  const query = stringField(payload, ['searchTerm', 'search_term', 'query', 'q']);
  const reason = stringField(payload, ['reason', 'explanation', 'description']);
  return joinWithReason(query ? `Web search: ${query}` : 'Web search', reason);
}

function formatWebFetchDescription(raw: Record<string, unknown>): string {
  const payload = asRecord(raw.args) ?? raw;
  const url = stringField(payload, ['url', 'uri']);
  const reason = stringField(payload, ['reason', 'explanation', 'description']);
  return joinWithReason(url ? `Web fetch: ${url}` : 'Web fetch', reason);
}

/**
 * Map Grok Build pending interactions onto Lifeline `Approval[]` and `Questionnaire | null`.
 *
 * Strictly allowlisted: only `exec_approval`, `ask_question_interaction_query`,
 * `switch_mode_request_query`, `web_search_request_query`, and `web_fetch_request_query`
 * emit interactive cards. Unhandled types (`create_plan_request_query`, `mcp_elicitation`,
 * unknown query cases) are warned once and skipped so unanswerable cards are never rendered.
 */
export function mapGrokInteractions(
  sessionId: string,
  interactions: readonly GrokBuildPendingInteraction[],
): { approvals: Approval[]; questionnaire: Questionnaire | null } {
  const approvals: Approval[] = [];
  const seenApprovalIds = new Set<string>();
  let questionnaire: Questionnaire | null = null;

  for (const item of interactions) {
    const rec = asRecord(item);
    if (!rec)
      continue;
    const interactionId = stringField(rec, ['interactionId', 'interaction_id']);
    if (!interactionId)
      continue;

    const execApproval = asRecord(rec.execApproval) ?? asRecord(rec.exec_approval);
    if (execApproval) {
      if (!seenApprovalIds.has(interactionId)) {
        seenApprovalIds.add(interactionId);
        approvals.push(formatExecApproval(sessionId, interactionId, execApproval));
      }
      continue;
    }

    const query = asRecord(rec.interactionQuery) ?? asRecord(rec.interaction_query);
    if (query) {
      const stepIndex = nonNegIntField(query, ['id', 'queryId', 'query_id']) ?? 0;

      const ask = asRecord(query.askQuestionInteractionQuery) ?? asRecord(query.ask_question_interaction_query);
      if (ask) {
        if (questionnaire === null)
          questionnaire = formatAskQuestion(sessionId, interactionId, stepIndex, ask);
        continue;
      }

      const switchMode = asRecord(query.switchModeRequestQuery) ?? asRecord(query.switch_mode_request_query);
      if (switchMode) {
        if (!seenApprovalIds.has(interactionId)) {
          seenApprovalIds.add(interactionId);
          approvals.push(formatQueryApproval(sessionId, interactionId, stepIndex, formatSwitchModeDescription(switchMode)));
        }
        continue;
      }

      const webSearch = asRecord(query.webSearchRequestQuery) ?? asRecord(query.web_search_request_query);
      if (webSearch) {
        if (!seenApprovalIds.has(interactionId)) {
          seenApprovalIds.add(interactionId);
          approvals.push(formatQueryApproval(sessionId, interactionId, stepIndex, formatWebSearchDescription(webSearch)));
        }
        continue;
      }

      const webFetch = asRecord(query.webFetchRequestQuery) ?? asRecord(query.web_fetch_request_query);
      if (webFetch) {
        if (!seenApprovalIds.has(interactionId)) {
          seenApprovalIds.add(interactionId);
          approvals.push(formatQueryApproval(sessionId, interactionId, stepIndex, formatWebFetchDescription(webFetch)));
        }
        continue;
      }

      const queryKeys = Object.keys(query).filter(k => k !== 'id' && k !== 'queryId' && k !== 'query_id').sort();
      warnUnhandledInteractionOnce(`interaction_query:${queryKeys.join(',') || 'empty'}`);
      continue;
    }

    const topKeys = Object.keys(rec)
      .filter(k => k !== 'interactionId' && k !== 'interaction_id' && k !== 'sessionId' && k !== 'session_id' && k !== 'turnId' && k !== 'turn_id' && k !== 'toolCallId' && k !== 'tool_call_id')
      .sort();
    warnUnhandledInteractionOnce(`top:${topKeys.join(',') || 'empty'}`);
  }

  return { approvals, questionnaire };
}
