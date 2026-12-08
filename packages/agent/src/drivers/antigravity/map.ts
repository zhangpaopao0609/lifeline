import type {
  Approval,
  AssistantMessage,
  ChatElement,
  CodeBlockItem,
  ComposerQueueItem,
  DiffLineKind,
  HubInteraction,
  HumanMessage,
  MessageHeader,
  NotificationElement,
  Questionnaire,
  QuestionnaireOption,
  QuestionnaireQuestion,
  ToolCallElement,
} from '@lifeline/protocol';
import type { HubStep } from './client.js';

/** Assistant text is kept in full for reading, but one step must not blow the socket budget. */
const ASSISTANT_TEXT_MAX_CHARS = 64 * 1024;
const TOOL_DETAILS_MAX_CHARS = 2048;
const TOOL_SUMMARY_MAX_CHARS = 200;
const DIFF_MAX_LINES = 200;
const DIFF_MAX_CHARS = 16 * 1024;
const RUN_OUTPUT_MAX_CHARS = 4096;
const ERROR_TITLE_MAX_CHARS = 2000;
const PREVIEW_MAX_CHARS = 200;
const TRUNCATION_MARK = '…[truncated]';

const STATUS_WAITING = 'CORTEX_STEP_STATUS_WAITING';
const STATUS_RUNNING = 'CORTEX_STEP_STATUS_RUNNING';
const QUEUED_USER_STATUSES = new Set([
  STATUS_WAITING,
  'CORTEX_STEP_STATUS_PENDING',
]);

const SKIPPED_STEP_TYPES = new Set([
  'CORTEX_STEP_TYPE_SYSTEM_MESSAGE',
  'CORTEX_STEP_TYPE_CHECKPOINT',
  'CORTEX_STEP_TYPE_EPHEMERAL_MESSAGE',
]);

/** Internal UI-status tools (Hub's live pill / checklist) that never render as timeline rows. */
const SKIPPED_GENERIC_TOOLS = new Set([
  'update_focus',
  'update_steps',
]);

const FILE_PATH_KEYS = [
  'absolutePath',
  'absolute_path',
  'absolutePathUri',
  'absolute_path_uri',
  'absoluteUri',
  'absolute_uri',
  'filePath',
  'file_path',
  'targetFile',
  'target_file',
  'directoryPath',
  'directory_path',
  'searchPath',
  'search_path',
  'path',
  'uri',
];

const DIFF_KEYS = ['diff', 'diffText', 'diff_text', 'unifiedDiff', 'unified_diff'];

/** Track unseen interaction payload keys so we log once instead of spamming every poll tick. */
const warnedInteractionKeys = new Set<string>();

export interface MappedSteps {
  headers: MessageHeader[];
  messages: ChatElement[];
  approvals: Approval[];
  questionnaire: Questionnaire | null;
  queuedInputs: ComposerQueueItem[];
  waiting: boolean;
  lastStepType?: string;
}

/** Hub options always carry an id; the protocol keeps it optional for CDP-backed IDE questionnaires. */
interface MappedQuestionOption extends QuestionnaireOption {
  optionId: string;
}

interface MappedQuestion extends QuestionnaireQuestion {
  options: MappedQuestionOption[];
}

/**
 * Projects Hub trajectory steps onto the console timeline.
 *
 * Steps update in place (`WAITING → DONE`, `RUNNING → DONE`), so this is a pure
 * full-list mapping: the poller re-reads a tail and hands the merged list back
 * here every round.
 */
export function mapSteps(
  steps: HubStep[],
  opts?: {
    conversationId?: string;
    includeProcess?: boolean;
    runningSubagentIds?: ReadonlySet<string>;
  },
): MappedSteps {
  const conversationId = opts?.conversationId ?? '';
  const includeProcess = opts?.includeProcess !== false;
  const runningSubagentIds = opts?.runningSubagentIds;
  const indices = resolveStepIndices(steps);
  const headers: MessageHeader[] = [];
  const messages: ChatElement[] = [];
  const approvals: Approval[] = [];
  const queuedInputs: ComposerQueueItem[] = [];
  const seenInteractions = new Set<string>();
  const seenElementIds = new Set<string>();
  let questionnaire: Questionnaire | null = null;

  const uniqueId = (raw: string | undefined, idx: number): string => {
    const base = raw && raw.length > 0 ? raw : `step:${idx}`;
    if (!seenElementIds.has(base)) {
      seenElementIds.add(base);
      return base;
    }
    const indexed = `${base}:${idx}`;
    if (!seenElementIds.has(indexed)) {
      seenElementIds.add(indexed);
      return indexed;
    }
    let suffix = 1;
    while (seenElementIds.has(`${indexed}:${suffix}`))
      suffix++;
    const resolved = `${indexed}:${suffix}`;
    seenElementIds.add(resolved);
    return resolved;
  };

  for (let arrayIndex = 0; arrayIndex < steps.length; arrayIndex++) {
    const step = steps[arrayIndex];
    const idx = indices[arrayIndex];
    const createdAt = parseCreatedAt(step);

    const push = (
      element: ChatElement,
      role: MessageHeader['role'],
      preview: string,
      complete = step.status !== STATUS_WAITING && step.status !== STATUS_RUNNING,
    ): void => {
      messages.push(element);
      headers.push({
        messageId: element.id,
        role,
        createdAt: createdAt ?? 0,
        ...(preview ? { preview: preview.slice(0, safeCut(preview, PREVIEW_MAX_CHARS)) } : {}),
        complete,
      });
    };

    if (SKIPPED_STEP_TYPES.has(step.type))
      continue;

    switch (step.type) {
      case 'CORTEX_STEP_TYPE_USER_INPUT': {
        const text = userInputText(step);
        if (text.trim().length === 0)
          break;
        if (QUEUED_USER_STATUSES.has(step.status)) {
          queuedInputs.push({
            id: uniqueId(`step:${idx}`, idx),
            text,
          });
          break;
        }
        const message: HumanMessage = {
          type: 'human',
          id: uniqueId(`step:${idx}`, idx),
          flatIndex: idx,
          text,
          mentions: [],
          ...createdAtField(createdAt),
        };
        push(message, 'human', text);
        break;
      }

      case 'CORTEX_STEP_TYPE_PLANNER_RESPONSE': {
        const payload = asRecord(step.plannerResponse);
        const text = stringField(payload, ['modifiedResponse', 'response']) ?? '';
        if (text.trim().length === 0)
          break;
        const message: AssistantMessage = {
          type: 'assistant',
          id: uniqueId(`step:${idx}`, idx),
          flatIndex: idx,
          text: truncate(text, ASSISTANT_TEXT_MAX_CHARS),
          ...createdAtField(createdAt),
        };
        push(message, 'assistant', message.text);
        break;
      }

      case 'CORTEX_STEP_TYPE_RUN_COMMAND': {
        if (!includeProcess)
          break;
        const payload = asRecord(step.runCommand);
        const toolCall = asRecord(step.metadata?.toolCall);
        const toolCallId = uniqueId(stringField(toolCall, ['id']), idx);
        const toolName = stringField(toolCall, ['name']) || 'run_command';
        const command = stringField(payload, ['commandLine', 'command_line', 'command']) ?? '';
        const exitCode = numberField(payload, ['exitCode', 'exit_code']);
        const action = exitCode !== undefined && exitCode !== 0
          ? `Run command (exit ${exitCode})`
          : 'Run command';
        const summaryLine = command.split(/\r?\n/, 1)[0]?.trim();
        const summaryText = summaryLine && summaryLine.length > 0
          ? (summaryLine.length > TOOL_SUMMARY_MAX_CHARS ? truncate(summaryLine, TOOL_SUMMARY_MAX_CHARS) : summaryLine)
          : undefined;
        const output = runOutput(payload).trim();
        const rawDetails = command && output
          ? `$ ${command}\n\n${output}`
          : command
            ? `$ ${command}`
            : output;
        // Align with Cursor (`run_terminal_command_v2`) and CodeBuddy (`run_command`):
        // emit a `tool` row so consecutive tools fold into `ToolGroup` instead of
        // rendering always-expanded `RunCommandCard` blocks.
        const element: ToolCallElement = {
          type: 'tool',
          id: toolCallId,
          flatIndex: idx,
          toolCallId,
          status: mapToolStatus(step.status),
          action,
          toolName,
          details: truncate(rawDetails, RUN_OUTPUT_MAX_CHARS),
          ...(summaryText ? { summaryText } : {}),
          ...createdAtField(createdAt),
        };
        push(element, 'tool', summaryText || action);
        break;
      }

      case 'CORTEX_STEP_TYPE_ASK_QUESTION': {
        // The Hub may retain the askQuestion payload after an answer. Only a WAITING
        // step is a live question; a DONE/ERROR/CANCELLED one must not resurface.
        if (step.status !== STATUS_WAITING)
          break;
        const next = questionnaireForStep(step, idx, conversationId);
        if (next && !questionnaire)
          questionnaire = next;
        break;
      }

      case 'CORTEX_STEP_TYPE_ERROR_MESSAGE': {
        const title = truncate(errorText(step), ERROR_TITLE_MAX_CHARS);
        const element: NotificationElement = {
          type: 'notification',
          id: uniqueId(`step:${idx}`, idx),
          flatIndex: idx,
          title,
          status: 'error',
          ...createdAtField(createdAt),
        };
        // A notification reads as a compact assistant row, not as a user or tool bubble.
        push(element, 'assistant', title);
        break;
      }

      case 'CORTEX_STEP_TYPE_VIEW_FILE':
      case 'CORTEX_STEP_TYPE_CODE_ACTION':
      case 'CORTEX_STEP_TYPE_SEARCH_WEB':
      case 'CORTEX_STEP_TYPE_INVOKE_SUBAGENT':
      case 'CORTEX_STEP_TYPE_GENERIC':
      default: {
        if (!includeProcess)
          break;
        // Unknown Hub step types degrade to one tool row instead of dropping the whole session.
        const payload = stepPayload(step);
        const toolCall = asRecord(step.metadata?.toolCall);
        const toolName = stringField(toolCall, ['name']);
        if (step.type === 'CORTEX_STEP_TYPE_GENERIC' && toolName && SKIPPED_GENERIC_TOOLS.has(toolName))
          break;
        const toolCallId = uniqueId(stringField(toolCall, ['id']), idx);
        const filename = extractFilename(payload);
        const diffInfo = extractDiffBlock(payload, filename);
        const details = truncate(toolDetails(step.type, payload), TOOL_DETAILS_MAX_CHARS);
        const summaryText = toolSummary(step.type, payload, toolName, filename);
        const status = isSubagentStepRunning(step.type, step.status, payload, runningSubagentIds)
          ? 'loading'
          : mapToolStatus(step.status);
        const element: ToolCallElement = {
          type: 'tool',
          id: toolCallId,
          flatIndex: idx,
          toolCallId,
          status,
          action: toolAction(step.type, filename),
          details,
          ...(toolName ? { toolName } : {}),
          ...(filename ? { filename } : {}),
          ...(summaryText ? { summaryText } : {}),
          ...(diffInfo
            ? {
                diffBlock: diffInfo.diffBlock,
                additions: diffInfo.additions,
                deletions: diffInfo.deletions,
              }
            : {}),
          ...createdAtField(createdAt),
        };
        push(element, 'tool', summaryText || filename || details || element.action, status !== 'loading');
        break;
      }
    }

    // A WAITING interaction is actionable only while the step is still waiting;
    // keeping it after DONE would resurrect answered approvals on every reread.
    if (step.type !== 'CORTEX_STEP_TYPE_ASK_QUESTION' && step.type !== 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE' && step.status === STATUS_WAITING) {
      const approval = approvalForStep(step, idx, conversationId, seenInteractions);
      if (approval)
        approvals.push(approval);
    }
  }

  // "Waiting" means the user has a card to act on, not merely that a step is
  // WAITING (a queued USER_INPUT or an internal SYSTEM_MESSAGE can be too).
  const waiting = approvals.length > 0 || questionnaire !== null;
  const last = steps.at(-1);
  return {
    headers,
    messages,
    approvals,
    questionnaire,
    queuedInputs,
    waiting,
    ...(last ? { lastStepType: last.type } : {}),
  };
}

function resolveStepIndices(steps: HubStep[]): number[] {
  const used = new Set<number>();
  for (const step of steps) {
    const explicit = explicitStepIndex(step);
    if (explicit !== undefined)
      used.add(explicit);
  }
  return steps.map((step, arrayIndex) => {
    const explicit = explicitStepIndex(step);
    if (explicit !== undefined)
      return explicit;
    // Explicit ids can sit at the same position as another step's array index;
    // walk forward until an unused integer is found so ids never collide.
    let index = arrayIndex;
    while (used.has(index))
      index++;
    used.add(index);
    return index;
  });
}

function explicitStepIndex(step: HubStep): number | undefined {
  return typeof step.idx === 'number' && Number.isFinite(step.idx) ? step.idx : undefined;
}

function parseCreatedAt(step: HubStep): number | undefined {
  const raw = step.metadata?.createdAt;
  if (typeof raw === 'number' && Number.isFinite(raw))
    return raw;
  if (typeof raw !== 'string')
    return undefined;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function createdAtField(createdAt: number | undefined): { createdAt?: number } {
  return createdAt === undefined ? {} : { createdAt };
}

function userInputText(step: HubStep): string {
  const payload = asRecord(step.userInput);
  const items = Array.isArray(payload?.items) ? payload.items : [];
  const parts: string[] = [];
  let nonTextCount = 0;
  for (const item of items) {
    const record = asRecord(item);
    const text = stringField(record, ['text']);
    if (text !== undefined) {
      parts.push(text);
    }
    else if (record !== null && Object.keys(record).length > 0) {
      nonTextCount++;
    }
  }
  if (parts.length > 0)
    return parts.join('\n');
  return nonTextCount > 0 ? '[attachment]' : '';
}

function runOutput(payload: Record<string, any> | null): string {
  if (!payload)
    return '';
  const combined = payload.combinedOutput;
  if (typeof combined === 'string')
    return combined;
  const record = asRecord(combined);
  const full = stringField(record, ['full', 'output', 'stdout']);
  if (full !== undefined)
    return full;
  return stringField(payload, ['output', 'stdout']) ?? '';
}

function errorText(step: HubStep): string {
  const raw = step.errorMessage;
  if (typeof raw === 'string' && raw.length > 0)
    return raw;
  const payload = asRecord(raw);
  const nested = asRecord(payload?.error);
  const text = stringField(payload, ['userErrorMessage', 'message', 'text', 'error', 'description'])
    ?? stringField(nested, ['userErrorMessage', 'shortError', 'message', 'text', 'description']);
  if (text)
    return text;
  return typeof step.error === 'string' && step.error.length > 0 ? step.error : 'Unknown error';
}

/** Camel-case payload key for a `CORTEX_STEP_TYPE_FOO_BAR` step (`step.fooBar`). */
function stepPayload(step: HubStep): Record<string, any> | null {
  const suffix = step.type.replace(/^CORTEX_STEP_TYPE_/, '').toLowerCase();
  const key = suffix.replace(/_([a-z])/g, (_match, char: string) => char.toUpperCase());
  return asRecord(step[key]);
}

function mapToolStatus(status: string | undefined): ToolCallElement['status'] {
  switch (status) {
    case STATUS_WAITING:
    case STATUS_RUNNING:
      return 'loading';
    case 'CORTEX_STEP_STATUS_ERROR':
      return 'error';
    case 'CORTEX_STEP_STATUS_CANCELLED':
      return 'cancelled';
    default:
      return 'completed';
  }
}

function extractFilename(payload: Record<string, any> | null): string | undefined {
  const raw = stringField(payload, FILE_PATH_KEYS)
    ?? stringField(asRecord(asRecord(payload?.actionResult)?.edit), FILE_PATH_KEYS)
    ?? stringField(asRecord(asRecord(payload?.actionSpec)?.editFile), FILE_PATH_KEYS);
  if (!raw)
    return undefined;
  return raw.startsWith('file://') ? raw.slice('file://'.length) : raw;
}

function extractDiffBlock(
  payload: Record<string, any> | null,
  filename: string | undefined,
): { diffBlock: CodeBlockItem; additions: number; deletions: number } | undefined {
  if (!payload)
    return undefined;
  let raw = stringField(payload, DIFF_KEYS);
  if (!raw) {
    const nested = asRecord(payload.diff) ?? asRecord(asRecord(payload.actionSpec)?.editFile);
    raw = stringField(nested, DIFF_KEYS);
  }
  if (!raw || raw.trim().length === 0)
    return undefined;

  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  // Drop a single trailing empty line produced by a terminal newline.
  if (lines.length > 0 && lines[lines.length - 1] === '')
    lines.pop();

  let additions = 0;
  let deletions = 0;
  const diffLines: Array<{ kind: DiffLineKind; text: string }> = [];
  for (const line of lines) {
    let kind: DiffLineKind;
    if (line.startsWith('@@')) {
      kind = 'hunk';
    }
    else if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff --git ') || line.startsWith('index ')) {
      kind = 'meta';
    }
    else if (line.startsWith('+')) {
      kind = 'add';
      additions++;
    }
    else if (line.startsWith('-')) {
      kind = 'rem';
      deletions++;
    }
    else {
      kind = 'ctx';
    }
    if (diffLines.length < DIFF_MAX_LINES)
      diffLines.push({ kind, text: line });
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

function toolAction(type: string, filename: string | undefined): string {
  switch (type) {
    case 'CORTEX_STEP_TYPE_VIEW_FILE':
      return filename ? `Read ${filename}` : 'Read';
    case 'CORTEX_STEP_TYPE_CODE_ACTION':
    case 'CORTEX_STEP_TYPE_REPLACE_FILE_CONTENT':
    case 'CORTEX_STEP_TYPE_MULTI_REPLACE_FILE_CONTENT':
      return 'Edit';
    case 'CORTEX_STEP_TYPE_WRITE_TO_FILE':
      return 'Write';
    case 'CORTEX_STEP_TYPE_LIST_DIR':
      return 'List';
    case 'CORTEX_STEP_TYPE_GREP_SEARCH':
      return 'Grep';
    case 'CORTEX_STEP_TYPE_FIND_BY_NAME':
      return 'Find';
    case 'CORTEX_STEP_TYPE_VIEW_FILE_OUTLINE':
    case 'CORTEX_STEP_TYPE_VIEW_CODE_ITEM':
      return 'Inspect';
    case 'CORTEX_STEP_TYPE_COMMAND_STATUS':
      return 'Command status';
    case 'CORTEX_STEP_TYPE_READ_URL_CONTENT':
      return 'Fetch URL';
    case 'CORTEX_STEP_TYPE_BROWSER_SUBAGENT':
      return 'Browser';
    case 'CORTEX_STEP_TYPE_SEARCH_WEB':
      return 'Search';
    case 'CORTEX_STEP_TYPE_INVOKE_SUBAGENT':
      return 'Subagent';
    case 'CORTEX_STEP_TYPE_GENERIC':
      return 'Tool';
    default:
      return type;
  }
}

function toolSummary(
  type: string,
  payload: Record<string, any> | null,
  toolName: string | undefined,
  filename: string | undefined,
): string | undefined {
  let raw: string | undefined;
  switch (type) {
    case 'CORTEX_STEP_TYPE_VIEW_FILE':
      return undefined;
    case 'CORTEX_STEP_TYPE_CODE_ACTION':
    case 'CORTEX_STEP_TYPE_REPLACE_FILE_CONTENT':
    case 'CORTEX_STEP_TYPE_MULTI_REPLACE_FILE_CONTENT':
    case 'CORTEX_STEP_TYPE_WRITE_TO_FILE':
      raw = stringField(payload, ['description', 'summary', 'instruction']);
      break;
    case 'CORTEX_STEP_TYPE_SEARCH_WEB':
    case 'CORTEX_STEP_TYPE_GREP_SEARCH':
      raw = stringField(payload, ['query', 'searchQuery', 'search_query', 'url', 'uri']);
      break;
    case 'CORTEX_STEP_TYPE_FIND_BY_NAME':
      raw = stringField(payload, ['pattern', 'query', 'name']);
      break;
    case 'CORTEX_STEP_TYPE_READ_URL_CONTENT':
      raw = stringField(payload, ['url', 'uri']);
      break;
    case 'CORTEX_STEP_TYPE_INVOKE_SUBAGENT':
    case 'CORTEX_STEP_TYPE_BROWSER_SUBAGENT': {
      const subagents = extractInvokeSubagents(payload);
      if (subagents.length > 0) {
        const labels = subagents
          .map(item => item.label ?? firstLine(item.prompt))
          .filter((item): item is string => typeof item === 'string' && item.length > 0);
        raw = labels.length > 0 ? labels.join(', ') : undefined;
        break;
      }
      const subName = stringField(payload, ['subagentName', 'subagent_name', 'name']);
      const desc = stringField(payload, ['description', 'task', 'taskName', 'prompt']);
      raw = subName && desc ? `${subName}: ${desc}` : (desc ?? subName);
      break;
    }
    case 'CORTEX_STEP_TYPE_GENERIC':
      raw = stringField(payload, ['description', 'summary', 'title']) ?? stringField(payload, ['toolName', 'name']) ?? toolName;
      break;
    default:
      raw = stringField(payload, ['description', 'summary', 'title', 'query', 'command', 'url']) ?? toolName;
      break;
  }
  if (!raw || raw === filename)
    return undefined;
  const line = raw.split(/\r?\n/, 1)[0]?.trim();
  if (!line)
    return undefined;
  return line.length > TOOL_SUMMARY_MAX_CHARS ? truncate(line, TOOL_SUMMARY_MAX_CHARS) : line;
}

function toolDetails(type: string, payload: Record<string, any> | null): string {
  switch (type) {
    case 'CORTEX_STEP_TYPE_VIEW_FILE':
      return stringField(payload, ['content', 'preview', 'description'])
        ?? stringField(payload, FILE_PATH_KEYS)
        ?? '';
    case 'CORTEX_STEP_TYPE_CODE_ACTION':
    case 'CORTEX_STEP_TYPE_REPLACE_FILE_CONTENT':
    case 'CORTEX_STEP_TYPE_MULTI_REPLACE_FILE_CONTENT':
    case 'CORTEX_STEP_TYPE_WRITE_TO_FILE':
      return stringField(payload, ['description', 'summary', 'diff', 'diffText', 'newContent'])
        ?? stringField(payload, FILE_PATH_KEYS)
        ?? '';
    case 'CORTEX_STEP_TYPE_SEARCH_WEB':
    case 'CORTEX_STEP_TYPE_GREP_SEARCH': {
      const query = stringField(payload, ['query', 'searchQuery', 'search_query']);
      const url = stringField(payload, ['url', 'uri', ...FILE_PATH_KEYS]);
      return [query, url].filter((part): part is string => typeof part === 'string' && part.length > 0).join('\n');
    }
    case 'CORTEX_STEP_TYPE_INVOKE_SUBAGENT':
    case 'CORTEX_STEP_TYPE_BROWSER_SUBAGENT': {
      const subagents = extractInvokeSubagents(payload);
      if (subagents.length === 1)
        return subagents[0].prompt ?? subagents[0].label ?? '';
      if (subagents.length > 1) {
        return subagents
          .map((item) => {
            if (item.label && item.prompt)
              return `${item.label}\n${item.prompt}`;
            return item.prompt ?? item.label ?? '';
          })
          .filter(part => part.length > 0)
          .join('\n\n');
      }
      return stringField(payload, ['description', 'task', 'taskName', 'prompt', 'subagentName', 'name']) ?? '';
    }
    case 'CORTEX_STEP_TYPE_GENERIC':
      return stringField(payload, ['description', 'summary', 'title', 'toolName', 'name'])
        ?? stringField(payload, ['argumentsJson', 'arguments_json'])
        ?? '';
    default:
      return stringifyDetails(payload);
  }
}

function approvalForStep(
  step: HubStep,
  idx: number,
  conversationId: string,
  seen: Set<string>,
): Approval | null {
  const requested = asRecord(step.requestedInteraction);
  if (!requested)
    return null;

  const permission = asRecord(requested.permission);
  const runCommand = asRecord(requested.runCommand) ?? asRecord(requested.run_command);
  const approvalInteraction = asRecord(requested.approvalInteraction) ?? asRecord(requested.approval_interaction);

  let kind: 'permission' | 'run_command' | 'approval';
  let description: string;
  if (permission) {
    kind = 'permission';
    description = stringField(permission, ['action_description', 'actionDescription', 'reason', 'description'])
      ?? stringField(asRecord(permission.resource), ['displayName', 'display_name', 'name'])
      ?? '需要授权';
  }
  else if (runCommand) {
    kind = 'run_command';
    description = stringField(runCommand, ['proposedCommandLine', 'proposed_command_line', 'commandLine', 'command_line'])
      ?? '需要确认命令';
  }
  else if (approvalInteraction) {
    kind = 'approval';
    description = stringField(approvalInteraction, ['description', 'reason', 'message', 'text'])
      ?? '需要确认';
  }
  else {
    const keys = Object.keys(requested).filter(k => k !== 'askQuestion' && k !== 'ask_question').sort();
    if (keys.length > 0) {
      const signature = `${step.type}:${keys.join(',')}`;
      if (!warnedInteractionKeys.has(signature)) {
        warnedInteractionKeys.add(signature);
        console.warn(`[antigravity] Unrecognized waiting interaction (${signature}); cannot render approval card`);
      }
    }
    return null;
  }

  const info = asRecord(step.metadata?.sourceTrajectoryStepInfo);
  const trajectoryId = stringField(info, ['trajectoryId', 'trajectory_id']) ?? '';
  const stepIndex = numberField(info, ['stepIndex', 'step_index']) ?? idx;
  const id = `hub:${conversationId}:${trajectoryId || '-'}:${stepIndex}`;
  if (seen.has(id))
    return null;
  seen.add(id);

  return {
    id,
    description,
    actions: [
      { label: '允许', type: 'approve', selectorPath: 'hub:allow' },
      { label: '拒绝', type: 'reject', selectorPath: 'hub:deny' },
    ],
    interaction: {
      transport: 'hub',
      conversationId,
      trajectoryId,
      stepIndex,
      kind,
    },
  };
}

function questionnaireForStep(step: HubStep, idx: number, conversationId: string): Questionnaire | null {
  const requested = asRecord(step.requestedInteraction);
  const ask = asRecord(requested?.askQuestion) ?? asRecord(requested?.ask_question);
  const rawQuestions = Array.isArray(ask?.questions) ? ask.questions : [];
  if (rawQuestions.length === 0)
    return null;

  const questions: MappedQuestion[] = rawQuestions.map((rawQuestion, questionIndex) => {
    const question = asRecord(rawQuestion) ?? {};
    const rawOptions = Array.isArray(question.options) ? question.options : [];
    const options: MappedQuestionOption[] = rawOptions.map((rawOption, optionIndex) => {
      const option = asRecord(rawOption) ?? {};
      const optionId = stringField(option, ['id', 'optionId', 'option_id']) ?? String(optionIndex + 1);
      return {
        letter: String(optionIndex + 1),
        label: stringField(option, ['text', 'label', 'title']) ?? optionId,
        isFreeform: option.isFreeform === true || option.is_freeform === true,
        selectorPath: `hub:${questionIndex}:${optionId}`,
        optionId,
      };
    });
    return {
      number: String(questionIndex + 1),
      text: stringField(question, ['question', 'text', 'prompt']) ?? '',
      options,
      isActive: true,
      multiSelect: question.isMultiSelect === true || question.is_multi_select === true,
    };
  });

  const info = asRecord(step.metadata?.sourceTrajectoryStepInfo);
  const trajectoryId = stringField(info, ['trajectoryId', 'trajectory_id']) ?? '';
  const stepIndex = numberField(info, ['stepIndex', 'step_index']) ?? idx;
  const interaction: HubInteraction = {
    transport: 'hub',
    conversationId,
    trajectoryId,
    stepIndex,
    kind: 'ask_question',
  };
  if (questions.length === 1) {
    const question = questions[0];
    interaction.question = question.text;
    interaction.options = question.options.map(option => ({ id: option.optionId, text: option.label }));
    interaction.multiSelect = question.multiSelect === true;
  }

  return {
    composerId: conversationId,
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

function asRecord(value: unknown): Record<string, any> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return null;
  return value as Record<string, any>;
}

function stringField(record: Record<string, any> | null | undefined, keys: string[]): string | undefined {
  if (!record)
    return undefined;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.length > 0)
      return value;
  }
  return undefined;
}

function numberField(record: Record<string, any> | null | undefined, keys: string[]): number | undefined {
  if (!record)
    return undefined;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'number' && Number.isFinite(value))
      return value;
  }
  return undefined;
}

function stringifyDetails(value: unknown): string {
  if (value === undefined || value === null)
    return '';
  try {
    return JSON.stringify(value) ?? '';
  }
  catch {
    return '';
  }
}

interface ParsedSubagentSpec {
  label?: string;
  prompt?: string;
}

function extractInvokeSubagents(payload: Record<string, any> | null): ParsedSubagentSpec[] {
  const list = Array.isArray(payload?.subagents) ? payload.subagents : [];
  const parsed: ParsedSubagentSpec[] = [];
  for (const raw of list) {
    const rec = asRecord(raw);
    if (!rec)
      continue;
    const role = stringField(rec, ['role'])?.trim();
    const typeName = stringField(rec, ['typeName', 'type_name'])?.trim();
    const prompt = stringField(rec, ['initialPrompt', 'initial_prompt', 'prompt', 'task', 'description']);
    let label: string | undefined;
    if (role && typeName && role.toLowerCase() !== typeName.toLowerCase())
      label = `${role} (${typeName})`;
    else
      label = role || typeName || undefined;
    parsed.push({
      ...(label ? { label } : {}),
      ...(prompt ? { prompt } : {}),
    });
  }
  return parsed;
}

function extractSubagentChildIds(payload: Record<string, any> | null): string[] {
  if (!payload)
    return [];
  const ids: string[] = [];
  const pushId = (rec: Record<string, any> | null): void => {
    const id = stringField(rec, [
      'conversationId',
      'conversation_id',
      'subagentConversationId',
      'subagent_conversation_id',
    ])?.trim();
    if (id)
      ids.push(id);
  };
  if (Array.isArray(payload.results)) {
    for (const entry of payload.results)
      pushId(asRecord(entry));
  }
  pushId(asRecord(payload.result));
  pushId(payload);
  return ids;
}

function isSubagentStepRunning(
  type: string,
  status: string | undefined,
  payload: Record<string, any> | null,
  runningSubagentIds: ReadonlySet<string> | undefined,
): boolean {
  if (
    (type !== 'CORTEX_STEP_TYPE_INVOKE_SUBAGENT' && type !== 'CORTEX_STEP_TYPE_BROWSER_SUBAGENT')
    || runningSubagentIds === undefined
    || runningSubagentIds.size === 0
  ) {
    return false;
  }
  if (status === 'CORTEX_STEP_STATUS_ERROR' || status === 'CORTEX_STEP_STATUS_CANCELLED')
    return false;
  return extractSubagentChildIds(payload).some(id => runningSubagentIds.has(id));
}

function firstLine(value: string | undefined): string | undefined {
  if (typeof value !== 'string')
    return undefined;
  const line = value.split(/\r?\n/, 1)[0]?.trim();
  return line && line.length > 0 ? line : undefined;
}

function truncate(value: string, max: number): string {
  if (value.length <= max)
    return value;
  const cut = safeCut(value, max - TRUNCATION_MARK.length);
  return `${value.slice(0, cut)}${TRUNCATION_MARK}`;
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
