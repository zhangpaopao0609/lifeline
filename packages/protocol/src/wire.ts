import type { CliPermissionResponse, CliSource, CliTarget, CommandErrorCode } from './cli.js';

/**
 * Sole source of truth for "which IDEs exist" (P2 single-point). Adding an IDE changes this (and the
 * P3 driver); zod enum / agent-hub lists / web lists and labels all derive from here — don't hand-write
 * the list elsewhere. Lives in wire.ts (with the types) rather than ide.ts, to avoid an ide.ts ↔ wire.ts
 * circular import.
 */
export const IDE_KINDS = ['grok-build', 'cursor', 'codebuddy', 'codebuddy-insiders', 'vscode', 'antigravity'] as const;
export type IdeKind = (typeof IDE_KINDS)[number];

/**
 * Which product is **hosting** a slot. `ide` = the standalone IDE; `vscode` = the
 * CodeBuddy plugin running inside VS Code (the coding-copilot panel is an
 * extension webview, so the DOM and the history root are the same as the
 * standalone IDE — only the host differs; see `docs/ide-drivers.md`).
 *
 * Only `codebuddy` ever reports `vscode`. **Absent is not `ide`**: an old agent,
 * or an agent that has never connected, knows nothing — the console then shows
 * the plain product name instead of guessing ("labeled as IDE" would be a lie on
 * a plugin-only machine).
 */
export const IDE_HOSTS = ['ide', 'vscode'] as const;
export type IdeHost = (typeof IDE_HOSTS)[number];

export interface HumanMessage {
  type: 'human';
  id: string;
  flatIndex: number;
  text: string;
  mentions: { name: string; mentionType: string }[];
  quoted?: { text: string };
  /** Client optimistic-bubble marker (not a wire field): pending-send state */
  pending?: boolean;
  /** Client marker (not a wire field): names of the files this message carried — drawn as chips until the disk projection replaces the bubble. */
  attachments?: string[];
  /** Bubble time. Used to label a turn "Worked for 18m". Seconds or milliseconds. */
  createdAt?: number;
}

export interface AssistantMessage {
  type: 'assistant';
  id: string;
  flatIndex: number;
  text: string;
  /** Bubble time. Seconds or milliseconds. */
  createdAt?: number;
}

export type DiffLineKind = 'add' | 'rem' | 'ctx' | 'meta' | 'hunk';

export interface CodeBlockItem {
  blockKind: 'code' | 'diff';
  filename?: string;
  language?: string;
  code: string;
  diffLines?: { kind: DiffLineKind; text: string }[];
}

export interface ToolCallElement {
  type: 'tool';
  id: string;
  flatIndex: number;
  toolCallId: string;
  status: 'loading' | 'completed' | 'error' | 'cancelled';
  action: string;
  toolName?: string;
  details: string;
  filename?: string;
  additions?: number;
  deletions?: number;
  summaryText?: string;
  actions?: RunAction[];
  blocked?: string;
  diffBlock?: CodeBlockItem;
  /** Bubble time. Seconds or milliseconds. */
  createdAt?: number;
}

export interface ThoughtBlock {
  type: 'thought';
  id: string;
  flatIndex: number;
  duration: string;
  action?: string;
  detail?: string;
  thoughtKind?: 'step_summary' | 'thinking_step';
  /** Bubble time. Seconds or milliseconds. */
  createdAt?: number;
}

export interface PlanTodo {
  text: string;
  status: 'pending' | 'completed' | 'in_progress';
}

export interface PlanAction {
  label: string;
  type: 'view_plan' | 'build';
  selectorPath: string;
}

export interface PlanBlock {
  type: 'plan';
  id: string;
  flatIndex: number;
  label: string;
  title: string;
  todosCompleted: number;
  todosTotal: number;
  description?: string;
  todos?: PlanTodo[];
  todosMoreCount?: number;
  model?: string;
  modelDropdownSelectorPath?: string;
  actions?: PlanAction[];
}

export interface TodoListBlock {
  type: 'todo_list';
  id: string;
  flatIndex: number;
  title: string;
  todosCompleted: number;
  todosTotal: number;
  todos: PlanTodo[];
}

export interface RunAction {
  label: string;
  type: 'run' | 'skip' | 'allow';
  selectorPath: string;
}

export interface RunCommand {
  type: 'run_command';
  id: string;
  flatIndex: number;
  toolCallId: string;
  description: string;
  candidates: string;
  command: string;
  actions: RunAction[];
}

export interface LoadingIndicator {
  type: 'loading';
  id: string;
  flatIndex: number;
  text?: string;
}

/** Cursor's compact simulated-message row, e.g. "Finished Register another account". */
export interface NotificationElement {
  type: 'notification';
  id: string;
  flatIndex: number;
  title: string;
  status: 'success' | 'error';
  /** Bubble time. Seconds or milliseconds. */
  createdAt?: number;
}

export type ChatElement
  = | HumanMessage
    | AssistantMessage
    | ToolCallElement
    | ThoughtBlock
    | PlanBlock
    | TodoListBlock
    | RunCommand
    | LoadingIndicator
    | NotificationElement;

export interface ChatTab {
  composerId: string;
  title: string;
  isActive: boolean;
  status: string;
  selectorPath: string;
  windowId?: string;
  rowIndex?: number;
  sameTitleIndex?: number;
  composerIdSource?: 'dom' | 'db';
  section?: string;
  sectionId?: string;
  /**
   * Draft (created via + / New Agent, first message not yet sent): the body does not exist yet;
   * the page must **not** overlay the previous session's body (Agents-window drafts don't even have a composerId).
   */
  isDraft?: boolean;
  /**
   * Text already typed in the draft (current IDE composer contents; field omitted = unknown/none).
   * The Agents-window draft-row title is this text (newlines are flattened), so only the composer
   * original of **the currently selected draft** is brought up — the page fills it into the input
   * so the draft can be "sent as-is".
   */
  draftText?: string;
  /**
   * Multitask delegation: this row's sidebar spinner only mirrors **background sub-agents**
   * while the session itself already finished (composer back to send state, terminal
   * `data-composer-status`). The row keeps `status: 'generating'` (the IDE sidebar shows the
   * same spinner), but the session is not "in progress" — the input must stay usable for the
   * whole background run (measured 2026-09-30: delegation reply out at T, spinner cleared at
   * T+6.5min with zero visible progress in between).
   */
  backgroundRunning?: boolean;
  /**
   * Optional human-readable status copy for a `backgroundRunning` tab (e.g.
   * Antigravity Hub running subagent role/count: "子 Agent 运行中 · Researcher"
   * or "2 个子 Agent 运行中"). Older web clients ignore it and keep "后台任务运行中".
   */
  backgroundLabel?: string;
}

export type WindowKind = 'project' | 'agents';

export interface CursorWindow {
  id: string;
  title: string;
  url: string;
  wsUrl?: string;
  chatTabs?: ChatTab[];
  kind?: WindowKind;
  /** Local folder of a project window. Remote workspaces and the Agents window omit it. */
  workspacePath?: string;
}

export interface ModeOption {
  id: string;
  label: string;
  icon: string;
  /** Optional secondary explanation line (e.g. Antigravity permission presets). */
  description?: string;
  /** High-risk choice: the UI must ask for confirmation before sending. */
  danger?: boolean;
}

export interface ModeInfo {
  current: string;
  available: ModeOption[];
  /** Permission only: current value comes from global settings (no conversation override). */
  inherited?: boolean;
  /** Permission only: global preset id, used to badge "From settings" in the menu. */
  globalId?: string;
  /** Optional canonical id of the current choice so the UI does not have to reverse-lookup by label. */
  currentId?: string;
}

/** Canonical CodeBuddy tool-execution permission ids accepted on the wire. */
export const PERMISSION_MODES = ['default', 'full-access'] as const;
export type PermissionModeId = (typeof PERMISSION_MODES)[number];

/** Antigravity Hub local permission presets. */
export const HUB_PERMISSION_MODES = ['request-review', 'default', 'auto', 'turbo'] as const;
export type HubPermissionModeId = (typeof HUB_PERMISSION_MODES)[number];

/** UI-only command id: clear the conversation override and follow global settings. */
export const PERMISSION_INHERIT = 'inherit' as const;
export type PermissionCommandId = PermissionModeId | HubPermissionModeId | typeof PERMISSION_INHERIT;

/** Canonical set of permission ids accepted across IDE permission commands. */
export const ALL_PERMISSION_IDS = ['default', 'full-access', 'request-review', 'auto', 'turbo', 'inherit'] as const;

export function isPermissionModeId(raw: unknown): raw is PermissionModeId {
  return typeof raw === 'string' && (PERMISSION_MODES as readonly string[]).includes(raw);
}

export function isHubPermissionModeId(raw: unknown): raw is HubPermissionModeId {
  return typeof raw === 'string' && (HUB_PERMISSION_MODES as readonly string[]).includes(raw);
}

export function isPermissionCommandId(raw: unknown): raw is PermissionCommandId {
  return typeof raw === 'string' && (ALL_PERMISSION_IDS as readonly string[]).includes(raw);
}

export interface ModelInfo {
  current: string;
  currentId: string;
}

export interface ModelOption {
  id: string;
  label: string;
  selected?: boolean;
  groupId?: string;
  groupLabel?: string;
  thinking?: string;
  description?: string;
  tag?: string;
}

export interface ModelGroup {
  id: string;
  label: string;
  options: ModelOption[];
}

export interface ModelOptionsData {
  /** Flat list for CommandPalette / legacy Web / single-level fallback. */
  options: ModelOption[];
  /** Two-level grouped catalog; absent on legacy agents. */
  groups?: ModelGroup[];
}

export type ExtractorStatus = 'idle' | 'waiting' | 'ok' | 'stale';

export type AgentStatus
  = | 'idle'
    | 'thinking'
    | 'generating'
    | 'running_tool'
    | 'waiting_approval'
    | 'error';

export type ActivitySource
  = | 'none'
    | 'shimmer'
    | 'loading_tool'
    | 'loading_indicator'
    | 'tail_thought';

export interface ApprovalAction {
  label: string;
  type: 'approve' | 'reject' | 'approve_all';
  selectorPath: string;
}

/**
 * Local-API (`hub-api`) interaction coordinates. Out-of-process transports address
 * pending interactions by ids rather than by a DOM selector path:
 * - `antigravity`: `conversationId = cascadeId`, `trajectoryId = trajectoryId`, `stepIndex = stepIndex`
 * - `grok-build`:  `conversationId = sessionId`, `trajectoryId = interactionId`, `stepIndex = query.id ?? 0`
 */
export interface HubInteraction {
  transport: 'hub';
  conversationId: string;
  trajectoryId: string;
  stepIndex: number;
  kind: 'permission' | 'run_command' | 'approval' | 'ask_question';
  question?: string;
  options?: Array<{ id: string; text: string }>;
  multiSelect?: boolean;
}

export interface Approval {
  id: string;
  description: string;
  actions: ApprovalAction[];
  interaction?: HubInteraction;
}

export interface ComposerQueueItem {
  id: string;
  text: string;
}

export interface ComposerQueueState {
  items: ComposerQueueItem[];
  queueLabel?: string;
}

export interface QuestionnaireOption {
  letter: string;
  label: string;
  isFreeform: boolean;
  selectorPath: string;
  selected?: boolean;
  /** Hub's stable option id; absent on CDP-backed IDEs (they answer by letter/selector). */
  optionId?: string;
}

export interface QuestionnaireQuestion {
  number: string;
  text: string;
  options: QuestionnaireOption[];
  isActive: boolean;
  multiSelect?: boolean;
}

export interface Questionnaire {
  composerId: string;
  questions: QuestionnaireQuestion[];
  activeIndex: number;
  totalLabel: string;
  skipSelectorPath: string;
  continueSelectorPath: string;
  continueDisabled: boolean;
  /**
   * Action-button copy (IDE ground truth, optional → old agents omit it and the page falls back to Skip / Continue).
   * Wording differs across products: CodeBuddy is **Complete**, both Cursor flavors are Continue;
   * don't let the page guess copy by IDE (2026-09-18 feedback: page drew Continue, IDE showed Complete).
   */
  skipLabel?: string;
  continueLabel?: string;
  interaction?: HubInteraction;
}

/** One question's answer in a multi-question Hub submission (all questions at once, not per option). */
export interface QuestionAnswer {
  question: string;
  selectedOptionIds: string[];
  isMultiSelect?: boolean;
  writeInResponse?: string;
  skipped?: boolean;
}

export interface RawElement {
  flatIndex: number;
  role?: string;
  kind?: string;
  messageId?: string;
  toolCallId?: string;
  toolStatus?: string;
  indicators: string[];
  textPreview: string;
  parsedAs: string;
}

export interface RawSignals {
  shimmer: Array<{ text: string; inToolCall: boolean; inHeader: boolean }>;
  loadingIndicator: boolean;
  statusEl?: { text: string; classes: string };
  elements: RawElement[];
  orphanIndicators: Array<{ cls: string; text: string; parentCls: string }>;
  editorChatTabs?: Array<{ title: string; composerId: string; awaiting: boolean }>;
}

/**
 * **Cause classification** for an IDE whose CDP cannot connect (agent-side judgment, sent up with state).
 *
 * This is the root of "no hint, just read-only": previously every failure collapsed into a single
 * `connected=false` boolean, so cases like "port occupied by another process" had no outlet and the
 * page could only paint the status dot grey.
 *
 * Each kind maps to a **different disposition** (see spec §4.3), so don't merge them —
 * merging is equivalent to falling back to "one boolean".
 */
export type NotCdpCause = 'http' | 'foreign';

export type CdpRelaunchHint
  = | 'relaunched'
    | 'skipped-not-running'
    | 'skipped-update-in-progress'
    | 'skipped-cooldown'
    | 'skipped-quit-pending'
    | 'skipped-warming-up'
    | 'skipped-platform'
  /**
   * IDE executable not found (candidate table + App Paths all miss) → **neither quit nor launch**.
   * The "quit first, then launch" order means a failed launch equals shutting down the user's IDE,
   * which is worse than not self-healing.
   */
    | 'skipped-no-exe'
  /**
   * The installed IDE build disables remote debugging (e.g. Cursor 3.32.4+ sets Electron's
   * `EnableNodeCliInspectArguments` fuse to `0` and exits immediately with status 1 on
   * `--remote-debugging-port`). Never quit or relaunch it — keep session history read-only.
   */
    | 'skipped-cdp-disabled'
  /** Already restarted several times in a short window: leave the IDE alone (blocks the "kill IDE in a loop because the diagnosis was wrong" cycle). */
    | 'skipped-throttled';

export type CdpIssueKind
  /** Nobody listening on the port: IDE came up without --remote-debugging-port, or isn't running → restart the IDE */
  = | 'no-listener'
  /** Port has an HTTP response, but it isn't this IDE's CDP: cause=http non-2xx; cause=foreign UA mismatch → don't restart, name the occupant */
    | 'not-cdp'
  /** It is CDP, but there are no targets (no window / window not yet rendered) → **normal state, wait quietly */
    | 'no-window'
  /** Pages exist, but none look like a workbench → log + hint */
    | 'no-workbench'
  /** A target was chosen, but the WebSocket handshake failed → hint + back off */
    | 'attach-failed'
  /** Everything else (timeout / unknown network error); see detail */
    | 'unknown';

/**
 * Which connection is in trouble.
 *
 * `workbench` = the main connection (read sessions, run commands); `live` = the second live connection
 * (CodeBuddy's `coding-copilot` webview, providing input and approvals).
 * They can both be healthy, both be down, or one of each — the last is "can see and click but cannot send",
 * and must be reported separately.
 */
export type CdpScope = 'workbench' | 'live';

/** Where this probe's address came from (only for wording; not used in any diagnosis) */
export type CdpEndpointSource
  /** Directly from config (non-loopback, or local file unavailable) */
  = | 'config'
  /** From `<userDataDir>/DevToolsActivePort` */
    | 'active-port-file'
  /** Local file unavailable; fell back to the loopback port in config */
    | 'config-fallback';

export interface CdpIssue {
  kind: CdpIssueKind;
  scope: CdpScope;
  /** Probe address, e.g. http://127.0.0.1:9222 */
  cdpUrl: string;
  port: number;
  /** Raw error text, for humans */
  detail: string;
  /** best-effort: process occupying this port, e.g. "Google Chrome (pid 65600)" */
  occupant?: string;
  /**
   * Enrichment: `/json/version` Browser string, e.g. "Chrome/148.0.7778.280".
   * **Display copy only; not used in diagnosis** — product names look different across IDEs/versions
   * (CodeBuddy's UA is `CodeBuddyCN/1.106.1`, not `CodeBuddy`).
   */
  browser?: string;
  notCdpCause?: NotCdpCause;
  relaunch?: CdpRelaunchHint;
  endpointSource?: CdpEndpointSource;
  /** Diagnosis timestamp (not used in dedup comparison) */
  at: number;
}

export interface CursorState {
  connected: boolean;
  extractorStatus: ExtractorStatus;
  lastExtractionAt: number | null;
  consecutiveExtractionFailures: number;
  lastExtractionError: string | null;
  agentStatus: AgentStatus;
  agentActivityText: string | null;
  agentActivityLive: boolean;
  agentActivitySource?: ActivitySource;
  messages: ChatElement[];
  liveActions: Record<string, RunAction[]>;
  lastAssistantText?: string;
  /** Live-tail ownership: the last assistant row's own message id (never "whichever row is last"). */
  lastAssistantMessageId?: string;
  /** Live-tail cross-session guard: the composer that owns the last assistant row. */
  lastAssistantComposerId?: string;
  pendingApprovals: Approval[];
  inputAvailable: boolean;
  chatTabs: ChatTab[];
  activeComposerId: string;
  mode: ModeInfo;
  /** CodeBuddy tool-execution permission; null/undefined means this IDE/build has no such control. */
  permission?: ModeInfo | null;
  model: ModelInfo;
  windows: CursorWindow[];
  activeWindowId: string;
  composerQueue: ComposerQueueState;
  questionnaire: Questionnaire | null;
  contentSource: 'ok' | 'unavailable';
  /**
   * Which product hosts this slot (managed by the CDP bridge; set on the first
   * successful probe, kept afterwards so the console label survives a restart).
   * Absent = unknown → the console shows the plain product name.
   */
  host?: IdeHost;
  /** Workbench CDP connection problem (managed by the bridge; kept across DOM extraction). */
  cdpIssue?: CdpIssue | null;
  /** Live (coding-copilot) CDP connection problem. */
  liveIssue?: CdpIssue | null;
  _rawSignals?: RawSignals;
}

export interface MachineIdeStatus {
  connected: boolean;
  pendingApprovals: number;
  /** Same meaning as `CursorState.host`; absent = unknown (old agent / never connected). */
  host?: IdeHost;
}

/** Machine-alias length cap: the rail is only 240px, anything longer is eaten by ellipsis (server truncates to it; the input box limits to it). */
export const MACHINE_NAME_MAX_LENGTH = 24;

/**
 * OS values an agent will self-report — the `process.platform` values we recognize when issuing commands.
 * Unrecognized values **omit this field**; the page falls back to its own OS toggle (see `enroll-os.ts`).
 */
export const AGENT_PLATFORMS = ['darwin', 'win32', 'linux'] as const;
export type AgentPlatform = (typeof AGENT_PLATFORMS)[number];

/** Narrow an on-the-wire string to a known platform; old agent / unknown platform → undefined. */
export function toAgentPlatform(raw: unknown): AgentPlatform | undefined {
  if (typeof raw !== 'string')
    return undefined;
  return (AGENT_PLATFORMS as readonly string[]).includes(raw) ? (raw as AgentPlatform) : undefined;
}

export interface MachineInfo {
  agentId: string;
  /** Hostname the machine self-reports; never rewritten */
  hostname: string;
  /** User-chosen console alias; empty = show hostname. Display always uses `displayName || hostname` */
  displayName?: string;
  connected: boolean;
  lastSeenAt: number;
  ides?: Partial<Record<IdeKind, MachineIdeStatus>>;
  contentIdes?: IdeKind[];
  contentOnly?: boolean;
  /** IDE slots on this machine that serve read-only disk history (no live control). */
  readOnlyIdes?: IdeKind[];
  cliVersion?: string;
  /**
   * OS of **this machine**. The console uses it to issue platform-matching commands (uninstall / upgrade) —
   * the person looking at the page may be on a different OS; browser UA is only suitable for enroll
   * flows that don't yet know which machine. Default (old agent omits it) = the page falls back to the OS toggle.
   */
  platform?: AgentPlatform;
  /**
   * The **displaced** process, when this slot was taken over: the code whose reports are now being
   * dropped. It answers "who is not reporting this machine" without ssh-ing anywhere.
   * Cleared by that socket's own disconnect, by `forget()`, by the next takeover, or by a promotion
   * that hands the row to **the socket this record names** (that process is reporting then). A
   * promotion of a *different* candidate keeps it: the recorded process is still being dropped.
   * Never persisted.
   */
  duplicateAgent?: DuplicateAgent;
}

export interface DuplicateAgent {
  at: number;
  /** Version the displaced process reported (`undefined` = an agent too old to report one). */
  version?: string;
  socketId: string;
  instanceId?: string;
}

export interface MachinesListPayload {
  machines?: MachineInfo[];
  cliLatest?: string;
}

export type AuthKind = 'trusted-header' | 'password' | 'none';

export interface UserInfo {
  userId: string;
  avatar: string;
  /** Server auth method (shipped in user:info). Old servers omit it → frontend degrades display based on whether userId is present. */
  authKind?: AuthKind;
}

export type StateFullWire = CursorState | { ides: Partial<Record<IdeKind, CursorState>> };

export type StatePatchWire
  = | Partial<CursorState>
    | { ide: IdeKind; patch: Partial<CursorState> };

export interface CommandResult {
  commandId: string;
  ok: boolean;
  error?: string;
  /** Wire failure code. Interface statuses (busy, already-resolved, sync-error) do not belong here. */
  errorCode?: CommandErrorCode;
  data?: unknown;
}

/**
 * One file the console composer attached to a user message.
 *
 * The browser has no route to the IDE machine, so the bytes ride along in the command payload
 * (base64) and the agent writes them to a local file before typing the prompt; the typed text then
 * carries the local paths. That keeps the server stateless (nothing to store, expire, or authorize)
 * and needs no new HTTP surface — see `packages/agent/src/attachments.ts`.
 */
export interface MessageAttachment {
  /** Original file name, used only for the local copy's name (sanitized on the agent). */
  name: string;
  /** Raw byte length (for the receiving side's own limit check; base64 below is authoritative). */
  size: number;
  /** base64 body, no `data:` prefix. */
  data: string;
}

export interface CommandPayload {
  commandId: string;
  type?: string;
  text?: string;
  attachments?: MessageAttachment[];
  approvalId?: string;
  actionType?: string;
  selectorPath?: string;
  actionLabel?: string;
  /** Hub interaction being answered (absent for CDP-backed IDEs, which use selector paths). */
  interaction?: HubInteraction;
  /** Full multi-question Hub submission, one entry per question. */
  answers?: QuestionAnswer[];
  composerId?: string;
  modeId?: string;
  permissionId?: PermissionCommandId;
  modelId?: string;
  planLabel?: string;
  planModelId?: string;
  tabTitle?: string;
  windowId?: string;
  sameTitleIndex?: number;
  section?: string;
  ide?: IdeKind;
  /** Set when the command addresses a CLI session. IDE commands omit it. */
  target?: CliTarget;
  /** CLI source for commands that name one directly. IDE commands omit it. */
  source?: CliSource;
  clientMessageId?: string;
  optionId?: string;
  /** CLI permission choice: `{ outcome: 'selected', optionId }` or `{ outcome: 'cancelled' }`. */
  response?: CliPermissionResponse;
  /** `command:cli_start` working directory. Absolute-path checks stay on `assertCliStart`. */
  cwd?: string;
  clientRequestId?: string;
  /** Thinking token for `command:cli_start`. `modelId` is the matching model choice. */
  thinking?: string;
}

export interface SendMessageTarget {
  windowId: string;
  tabTitle: string;
  selectorPath?: string;
  composerId?: string;
  section?: string;
}

export interface SwitchTabTarget {
  composerId?: string;
  sameTitleIndex?: number;
  section?: string;
}

export interface PlanFullData {
  todos: PlanTodo[];
  body: string;
}

export interface PlanModelOption {
  id: string;
  label: string;
  selected?: boolean;
}
