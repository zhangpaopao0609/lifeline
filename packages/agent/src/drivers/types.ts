import type { CdpEndpointSource } from '../../../protocol/src/index.js';
import type { CDPBridge, CDPBridgeOptions } from '../cdp/bridge.js';
import type { CdpClient } from '../cdp/client.js';
import type { CommandExecutorApi } from '../command-router.js';
import type { ContentLiveRuntime } from '../content-runtime.js';
import type { CodeBuddyExtractor } from '../drivers/codebuddy/extractor.js';
import type { IdeSlot } from '../ide-slot.js';
import type { ContentSource } from '../sources/content-source.js';
import type { StateManager } from '../state-manager.js';
import type { AgentConfig, CursorState, IdeKind, SelectorConfig, WindowKind } from '../types.js';

export type AnyExtractor = Pick<CodeBuddyExtractor, 'start' | 'stop' | 'pause' | 'resume' | 'pollNow' | 'setClient'>;
export type AnyExecutor = CommandExecutorApi;

/** Target fields from the CDP /json list (was an inline type in ide-slot; shared at the driver layer). */
export interface CdpTargetFields {
  url: string;
  webSocketDebuggerUrl?: string;
  id?: string;
  parentId?: string;
  openerId?: string;
  browserContextId?: string;
  title?: string;
}

/**
 * Ops surface the slot exposes to the driver — the driver drives live state
 * only through this and never touches slot-private state.
 * CodeBuddy's dual-connection state machine (gen / backoff / webview client)
 * all goes through this; no kind branching remains in ide-slot.
 */
export interface LiveSlotHandle {
  kind: IdeKind;
  cdp: CDPBridge;
  stateManager: StateManager;
  extractor: AnyExtractor;
  executor: AnyExecutor;
  /** Currently effective CDP URL (may differ from the configured value after resolveEndpoint). */
  currentCdpUrl: () => string;
  /** CDP endpoint source (for liveIssue diagnostics); undefined = not yet resolved. */
  endpointSource: () => CdpEndpointSource | undefined;
  pollIntervalMs: number;
  /** CDP /json list (test hook can override). */
  fetchCdpTargets: (cdpUrl: string) => Promise<CdpTargetFields[]>;
  /** Factory for a direct client to the coding-copilot webview (test hook can override). */
  createLiveClient: () => CdpClient;
  /** Timer (test hook can override). */
  schedule: typeof setTimeout;
  now: () => number;
}

/** Extractor factory context. */
export interface ExtractorFactoryContext {
  selectors?: SelectorConfig;
  onExtraction: (state: CursorState | null, errorMessage?: string | null) => void;
  /** Workbench active-window title. */
  activeWindowTitle: () => string;
  /** Active window kind. */
  activeWindowKind: () => WindowKind;
}

/** Executor factory context. */
export interface ExecutorFactoryContext {
  selectors?: SelectorConfig;
  /** Executor window-kind provider. */
  windowKindProvider: () => 'agents' | 'project';
}

/** CDPBridge per-IDE options (ide / resolveUrl / test hooks are passed uniformly by the slot). */
export interface IdeBridgeOptions {
  titleSuffixes?: string[];
  relauncher?: CDPBridgeOptions['relauncher'];
  appNames?: string[];
  /** Quiet-wake process probe (must be the same predicate as this slot's relauncher). */
  quietWake?: CDPBridgeOptions['quietWake'];
}

/** live-ides probe injection signature (quiet strategy only, never a gate — review R1). */
export type HasLiveApp = (
  exists: (path: string) => boolean,
  home: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
) => boolean;

/** How the agent reaches the IDE: a CDP/DevTools socket, or the hub's own local JSON API. */
export type IdeTransport = 'cdp' | 'hub-api';

/**
 * Full wiring for one CDP-driven IDE: port discovery, CDP-bridge diffs,
 * extract/execute factories, live-connect strategy, probe and argv paths.
 * Adding an IDE = one new implementation + a registration in drivers/index.ts.
 */
export interface CdpIdeDriver {
  kind: IdeKind;
  /** Discriminator; absent = CDP (every pre-hub driver). */
  transport?: 'cdp';
  /** This IDE's CDP URL field on AgentConfig (cursor: cdpUrl / codebuddy: codebuddyCdpUrl / vscode: vscodeCdpUrl). */
  cdpUrlOf: (config: AgentConfig) => string;
  /**
   * Should this slot exist **at all** on this machine? Absent = always.
   *
   * This is a genuine existence gate (unlike `hasLiveApp`, which is the quiet
   * strategy and never a gate): a slot that answers false is not created — no CDP
   * polling, no disk adapter, nothing on the wire — so a machine without the
   * product gains no dead console entry. Used by the `vscode` slot (plugin
   * installed?). Evaluated once at agent startup; keep it cheap.
   */
  isEnabled?: () => boolean;
  /**
   * Does this slot have sessions **on disk here**, regardless of whether the host
   * is installed/controllable? Content and control are two gates:
   * `isEnabled` decides the CDP slot, this decides the disk adapter. A machine can
   * hold the history without the plugin being installed locally (restored data dir,
   * plugin removed, a content-only box) — and answering `session:get` read-only is
   * still correct there. Absent = same as `isEnabled`.
   */
  hasContent?: () => boolean;
  /** DevToolsActivePort file candidates (auto-discover the port). */
  portCandidates: () => string[];
  /**
   * argv.json paths (current platform first; uninstall must also list paths written on other platforms).
   *
   * **Declarative list only** — no production code writes through it (nothing
   * calls it but `tests/drivers.test.ts`). The real write path is
   * `cli/src/cdp-argv-file.ts`; gating here would gate nothing.
   */
  argvPaths: () => string[];
  /** Whether a GUI build is installed on this machine (live-ides quiet strategy, not a gate). */
  hasLiveApp: HasLiveApp;
  /** CDPBridge per-IDE options; empty object = all bridge defaults. */
  bridgeOptions: () => IdeBridgeOptions;
  /** Declarative WindowMonitor diffs (window-poll dispatch is internal to the monitor, not exported). */
  windowMonitor: { otherWindowsRequireWsUrl: boolean };
  /** Disk session source (cursor: SQLite state.vscdb / codebuddy: JSON history); return null if it cannot be opened. */
  openDiskAdapter: (opts: { includeProcess?: boolean }) => ContentSource | null;
  /** Command capability matrix: the router uses this to reject "commands this IDE does not support" instead of hard-coding kind checks. */
  capabilities: {
    /** get_plan_full: CodeBuddy has no Cursor-style plan-card DOM. */
    getPlanFull: boolean;
  };
  createExtractor: (ctx: ExtractorFactoryContext) => AnyExtractor;
  createExecutor: (ctx: ExecutorFactoryContext) => AnyExecutor;
  /** How to attach live state after the CDP bridge connects: cursor hangs off workbench; codebuddy uses a dual-connection state machine. */
  attachLive: (slot: LiveSlotHandle) => void;
  /** Shared by disconnect / stop; must be idempotent. */
  detachLive: (slot: LiveSlotHandle) => void;
  /** Wait for the command path to be ready after slot.start. */
  waitUntilReady: (slot: LiveSlotHandle) => Promise<boolean>;
}

/** Common slot factory options shared by all local-API (`hub-api`) drivers. */
export interface LocalApiSlotOptions {
  kind: IdeKind;
  config: AgentConfig;
  runtime: ContentLiveRuntime | null;
  onPatch: (patch: Partial<CursorState>) => void;
  onConnection?: (connected: boolean) => void;
}

/**
 * A driver for an IDE the agent reaches over a local daemon/hub API
 * (e.g. Antigravity Hub, Grok Build), not CDP/DOM. It owns no browser surface,
 * so it declares only disk projection, routing gates, and its own slot factory:
 * no port discovery, bridge options, extractor/executor, or live attach.
 */
export interface HubApiIdeDriver {
  kind: IdeKind;
  transport: 'hub-api';
  /** Existence gate (same contract as `CdpIdeDriver.isEnabled`). */
  isEnabled?: () => boolean;
  /** Disk-content gate (same contract as `CdpIdeDriver.hasContent`). */
  hasContent?: () => boolean;
  /** Whether the GUI build is installed (quiet strategy, never a gate). */
  hasLiveApp: HasLiveApp;
  /** Disk session source; return null if it cannot be opened. */
  openDiskAdapter: (opts: { includeProcess?: boolean }) => ContentSource | null;
  /** Command capability matrix (same contract as `CdpIdeDriver.capabilities`). */
  capabilities: {
    getPlanFull: boolean;
  };
  /** Assemble this local-API IDE's live slot (poller/streams + executor + state manager). */
  createSlot: (opts: LocalApiSlotOptions) => IdeSlot;
}

export type IdeDriver = CdpIdeDriver | HubApiIdeDriver;
