import type { ClientHttp2Session, ClientHttp2Stream, OutgoingHttpHeaders } from 'node:http2';
import type { GrokBuildDaemon } from './discovery.js';
import http2 from 'node:http2';
import net from 'node:net';

/** Default cap on unary responses and individual Connect stream frames (64 MiB). */
export const DEFAULT_GROK_BUILD_MAX_BYTES = 64 * 1024 * 1024;
const DEFAULT_UNARY_TIMEOUT_MS = 15_000;
const MAX_ERROR_BODY_BYTES = 1024 * 1024;
const AGENT_HOST_SERVICE_PREFIX = '/agent.v1.AgentHostService';
const CONNECT_HEADER_BYTES = 5;
const CONNECT_FLAG_COMPRESSED = 0x01;
const CONNECT_FLAG_END_STREAM = 0x02;

/** Base error for Grok Build Connect-RPC failures. */
export class GrokBuildError extends Error {
  readonly code?: string;
  readonly status?: number;

  constructor(message: string, opts?: { code?: string; status?: number; cause?: unknown }) {
    super(message, opts?.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = 'GrokBuildError';
    if (opts?.code !== undefined)
      this.code = opts.code;
    if (opts?.status !== undefined)
      this.status = opts.status;
  }
}

/** The daemon reported `not_found` / HTTP 404. */
export class GrokBuildNotFoundError extends GrokBuildError {
  constructor(message: string, opts?: { code?: string; status?: number; cause?: unknown }) {
    super(message, { code: opts?.code ?? 'not_found', status: opts?.status ?? 404, cause: opts?.cause });
    this.name = 'GrokBuildNotFoundError';
  }
}

/** The daemon reported `unauthenticated` / HTTP 401. */
export class GrokBuildAuthError extends GrokBuildError {
  constructor(message: string, opts?: { code?: string; status?: number; cause?: unknown }) {
    super(message, { code: opts?.code ?? 'unauthenticated', status: opts?.status ?? 401, cause: opts?.cause });
    this.name = 'GrokBuildAuthError';
  }
}

/** A unary response or Connect stream frame exceeded the configured byte cap. */
export class GrokBuildTooLargeError extends GrokBuildError {
  readonly path: string;
  readonly maxBytes: number;

  constructor(path: string, maxBytes: number, detail?: string) {
    super(detail ?? `Grok Build response for ${path} exceeded ${maxBytes} bytes`, {
      code: 'resource_exhausted',
    });
    this.name = 'GrokBuildTooLargeError';
    this.path = path;
    this.maxBytes = maxBytes;
  }
}

/** A retryable transport, timeout, closed-session, or `unavailable` / HTTP 503 failure. */
export class GrokBuildTransientError extends GrokBuildError {
  constructor(message: string, opts?: { code?: string; status?: number; cause?: unknown }) {
    super(message, { code: opts?.code ?? 'unavailable', status: opts?.status, cause: opts?.cause });
    this.name = 'GrokBuildTransientError';
  }
}

export interface GrokBuildDaemonInfo {
  daemonVersion?: string;
  processPid?: number;
  runningSessionCount?: number;
  clientVersion?: string;
  capabilities?: string[];
  apiSchemaRevision?: string;
  localLoopEnabled?: boolean;
  [k: string]: unknown;
}

export interface GrokBuildModelParameterValue {
  id: string;
  value: string;
}

export interface GrokBuildRequestedModel {
  modelId: string;
  maxMode?: boolean;
  parameters?: GrokBuildModelParameterValue[];
}

export interface GrokBuildSessionWorkspace {
  workspacePaths?: string[];
  [k: string]: unknown;
}

export interface GrokBuildSessionParent {
  sessionId?: string;
  parentSessionId?: string;
  [k: string]: unknown;
}

export interface GrokBuildSessionSummary {
  sessionId: string;
  status?: string;
  title?: string;
  createdAt?: string;
  updatedAt?: string;
  workspace?: GrokBuildSessionWorkspace;
  modelId?: string;
  requestedModel?: GrokBuildRequestedModel;
  mode?: string;
  runningTurnId?: string;
  queuedTurnIds?: string[];
  parent?: GrokBuildSessionParent;
  unread?: boolean;
  [k: string]: unknown;
}

export interface GrokBuildModelParameterOption {
  value: string;
  label?: string;
  displayName?: string;
  description?: string;
  [k: string]: unknown;
}

export interface GrokBuildModelParameter {
  id: string;
  label?: string;
  displayName?: string;
  defaultValue?: string;
  options?: GrokBuildModelParameterOption[];
  values?: GrokBuildModelParameterOption[];
  [k: string]: unknown;
}

export interface GrokBuildModelVariant {
  id?: string;
  variantId?: string;
  label?: string;
  displayName?: string;
  isDefault?: boolean;
  isDefaultNonMax?: boolean;
  isDefaultMax?: boolean;
  maxMode?: boolean;
  isMaxMode?: boolean;
  parameters?: GrokBuildModelParameterValue[];
  [k: string]: unknown;
}

export interface GrokBuildModel {
  modelId: string;
  displayName?: string;
  name?: string;
  description?: string;
  supportsMaxMode?: boolean;
  defaultMaxMode?: boolean;
  parameters?: GrokBuildModelParameter[];
  variants?: GrokBuildModelVariant[];
  [k: string]: unknown;
}

export interface GrokBuildListModelsResponse {
  defaultModelId?: string;
  models: GrokBuildModel[];
  [k: string]: unknown;
}

export interface GrokBuildConversationTodo {
  id?: string;
  content?: string;
  status?: string;
  [k: string]: unknown;
}

export interface GrokBuildConversationState {
  turns?: string[];
  mode?: string;
  todos?: GrokBuildConversationTodo[];
  subagentStates?: Record<string, unknown>;
  [k: string]: unknown;
}

export interface GrokBuildSessionBlob {
  blobId: string;
  data: string;
}

export interface GrokBuildGetBlobsResponse {
  blobs: GrokBuildSessionBlob[];
  remainingBlobIds?: string[];
  missingBlobIds?: string[];
  oversizeBlobIds?: string[];
  [k: string]: unknown;
}

export interface GrokBuildExecApproval {
  operation?: {
    type?: string;
    command?: string;
    path?: string;
    paths?: string[];
    toolName?: string;
    serverName?: string;
    description?: string;
    reason?: string;
    [k: string]: unknown;
  };
  reason?: string;
  description?: string;
  [k: string]: unknown;
}

export interface GrokBuildAskQuestionOption {
  id?: string;
  optionId?: string;
  label?: string;
  description?: string;
  [k: string]: unknown;
}

export interface GrokBuildAskQuestionItem {
  id?: string;
  questionId?: string;
  prompt?: string;
  question?: string;
  allowMultiple?: boolean;
  isMultiSelect?: boolean;
  options?: GrokBuildAskQuestionOption[];
  [k: string]: unknown;
}

export interface GrokBuildInteractionQuery {
  id?: number;
  askQuestionInteractionQuery?: {
    title?: string;
    questions?: GrokBuildAskQuestionItem[];
    [k: string]: unknown;
  };
  switchModeRequestQuery?: Record<string, unknown>;
  webSearchRequestQuery?: Record<string, unknown>;
  webFetchRequestQuery?: Record<string, unknown>;
  createPlanRequestQuery?: Record<string, unknown>;
  [k: string]: unknown;
}

export interface GrokBuildPendingInteraction {
  interactionId: string;
  sessionId?: string;
  turnId?: string;
  toolCallId?: string;
  execApproval?: GrokBuildExecApproval;
  interactionQuery?: GrokBuildInteractionQuery;
  [k: string]: unknown;
}

export interface GrokBuildWatchSessionsEvent {
  snapshot?: { sessions?: GrokBuildSessionSummary[]; [k: string]: unknown };
  added?: GrokBuildSessionSummary | { session?: GrokBuildSessionSummary; [k: string]: unknown };
  updated?: GrokBuildSessionSummary | { session?: GrokBuildSessionSummary; [k: string]: unknown };
  deleted?: string | { sessionId?: string; [k: string]: unknown };
  keepalive?: Record<string, unknown>;
  [k: string]: unknown;
}

export interface GrokBuildInteractionUpdate {
  userMessageAppended?: Record<string, unknown>;
  routedModel?: Record<string, unknown>;
  thinkingDelta?: { text?: string; delta?: string; [k: string]: unknown };
  thinkingCompleted?: Record<string, unknown>;
  textDelta?: { text?: string; delta?: string; [k: string]: unknown };
  toolCallStarted?: Record<string, unknown>;
  toolCallCompleted?: Record<string, unknown>;
  stepCompleted?: Record<string, unknown>;
  turnEnded?: Record<string, unknown>;
  [k: string]: unknown;
}

export interface GrokBuildAttachEvent {
  conversationState?: GrokBuildConversationState;
  turnStarted?: { turnId?: string; userMessageId?: string; [k: string]: unknown };
  interactionUpdate?: GrokBuildInteractionUpdate;
  turnAwaitingInput?: Record<string, unknown>;
  turnSettled?: { turnId?: string; outcome?: string; [k: string]: unknown };
  interactionResolved?: Record<string, unknown>;
  keepalive?: Record<string, unknown>;
  [k: string]: unknown;
}

export interface GrokBuildWatchInteractionsEvent {
  snapshot?: { interactions?: GrokBuildPendingInteraction[]; [k: string]: unknown };
  state?: { interactions?: GrokBuildPendingInteraction[]; [k: string]: unknown };
  [k: string]: unknown;
}

export interface GrokBuildSendResponse {
  turnId?: string;
  deliveredAs?: string;
  [k: string]: unknown;
}

export interface GrokBuildSandboxPolicy {
  type: string;
  readBoundary?: string;
  networkAccess?: boolean;
}

export interface GrokBuildSessionPermissions {
  allow?: string[];
  deny?: string[];
  approvalMode: string;
  readBoundary?: string;
  userConfiguredPolicy?: GrokBuildSandboxPolicy;
  smartAllowlistEnabled?: boolean;
  replaceLists?: boolean;
}

export interface GrokBuildPushSessionPermissionsResponse {
  accepted?: boolean;
  [k: string]: unknown;
}

export interface GrokBuildRequestContextDecoration {
  smartModeClassifierAutoModeEnabled?: boolean;
}

/**
 * Default session permissions pushed for Lifeline-created Grok Build sessions.
 * Clears daemon's initial `denyAllPermissions()` (`workspace_readonly` +
 * `PRE_PUSH_DENY`) while keeping sandboxed workspace read-write + allowlist
 * approval mode (`replaceLists: false` preserves any existing `Always Run` entries).
 */
export const DEFAULT_GROK_BUILD_SESSION_PERMISSIONS: Readonly<GrokBuildSessionPermissions> = {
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
};

export interface GrokBuildRespondInteractionResponse {
  status?: string;
  accepted?: boolean;
  [k: string]: unknown;
}

export interface StreamHandle {
  close: () => void;
}

export interface StreamHandlers<T> {
  onMessage: (message: T) => void;
  onError?: (err: Error) => void;
  onClose?: () => void;
  signal?: AbortSignal;
}

export interface UnaryCallOptions {
  timeoutMs?: number;
  maxBytes?: number;
  signal?: AbortSignal;
}

export interface StreamCallOptions {
  maxBytes?: number;
  signal?: AbortSignal;
}

export interface GrokBuildTransport {
  unary: <Res = unknown>(
    method: string,
    body: Record<string, unknown>,
    opts?: UnaryCallOptions,
  ) => Promise<Res>;
  openStream: <Event = unknown>(
    method: string,
    body: Record<string, unknown>,
    handlers: StreamHandlers<Event>,
    opts?: StreamCallOptions,
  ) => StreamHandle;
  close: () => void;
}

export interface Http2SocketTransportOptions {
  /** Default byte cap for unary responses and individual Connect stream frames (defaults to 64 MiB). */
  maxBytes?: number;
  /** Default timeout in milliseconds for unary RPCs (defaults to 15_000). */
  timeoutMs?: number;
  /** Optional custom HTTP/2 session factory for testing or custom IPC bindings. */
  connect?: (endpointPath: string) => ClientHttp2Session;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function rpcPath(method: string): string {
  return method.startsWith('/') ? method : `${AGENT_HOST_SERVICE_PREFIX}/${method}`;
}

function encodeConnectFrame(payload: Uint8Array, flags = 0): Buffer {
  const frame = Buffer.allocUnsafe(CONNECT_HEADER_BYTES + payload.byteLength);
  frame.writeUInt8(flags, 0);
  frame.writeUInt32BE(payload.byteLength, 1);
  frame.set(payload, CONNECT_HEADER_BYTES);
  return frame;
}

interface ParsedConnectError {
  code?: string;
  message?: string;
}

function parseConnectErrorBody(raw: string): ParsedConnectError {
  const trimmed = raw.trim();
  if (trimmed.length === 0)
    return {};
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (isRecord(parsed)) {
      const code = typeof parsed.code === 'string' && parsed.code.length > 0 ? parsed.code : undefined;
      const message = typeof parsed.message === 'string' && parsed.message.length > 0 ? parsed.message : undefined;
      return { code, message };
    }
  }
  catch {
    // Not JSON; fall back to raw body text below.
  }
  return { message: trimmed };
}

function mapConnectError(
  path: string,
  status: number,
  code?: string,
  message?: string,
  cause?: unknown,
): GrokBuildError {
  const detail = message && message.length > 0
    ? `${path}: ${message}`
    : `${path} failed (${code ?? `HTTP ${status}`})`;

  if (code === 'not_found' || (!code && status === 404))
    return new GrokBuildNotFoundError(detail, { code: code ?? 'not_found', status, cause });

  if (code === 'unauthenticated' || (!code && status === 401))
    return new GrokBuildAuthError(detail, { code: code ?? 'unauthenticated', status, cause });

  if (
    code === 'unavailable'
    || code === 'deadline_exceeded'
    || code === 'aborted'
    || (!code && (status === 503 || status === 502 || status === 504 || status === 408))
  ) {
    return new GrokBuildTransientError(detail, { code: code ?? 'unavailable', status, cause });
  }

  return new GrokBuildError(detail, { code, status, cause });
}

function defaultConnectSocket(endpointPath: string): ClientHttp2Session {
  return http2.connect('http://localhost', {
    createConnection: () => net.connect(endpointPath),
  });
}

function destroyStreamQuietly(stream: ClientHttp2Stream): void {
  try {
    if (!stream.closed && !stream.destroyed)
      stream.close(http2.constants.NGHTTP2_CANCEL);
  }
  catch {
    // Stream may already be closing or its session destroyed.
  }
  try {
    if (!stream.destroyed)
      stream.destroy();
  }
  catch {
    // Ignore errors during forced teardown.
  }
}

function stripClientInstanceIdDeep(value: unknown): unknown {
  if (Array.isArray(value))
    return value.map(stripClientInstanceIdDeep);
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value)) {
      if (key === 'clientInstanceId')
        continue;
      out[key] = stripClientInstanceIdDeep(nested);
    }
    return out;
  }
  return value;
}

function isLocalLoopMismatchError(err: unknown): boolean {
  return err instanceof Error && /local_loop_enabled\s+mismatch/i.test(err.message);
}

/**
 * Stateful Connect-RPC 5-byte frame parser.
 *
 * Validates `flags` (rejecting compressed frames `flags & 0x01`) and checks the
 * 4-byte big-endian frame length against `maxBytes` BEFORE allocating or
 * buffering payload bytes.
 */
class ConnectFrameParser {
  private readonly headerBuf = Buffer.alloc(CONNECT_HEADER_BYTES);
  private headerFilled = 0;
  private readingPayload = false;
  private frameFlags = 0;
  private frameLength = 0;
  private payloadChunks: Buffer[] = [];
  private payloadReceived = 0;

  constructor(
    private readonly path: string,
    private readonly maxBytes: number,
  ) {}

  /**
   * Feed an incoming chunk and invoke `onFrame` for every complete frame.
   * Stops early when `shouldStop()` returns `true` (e.g., if `onFrame` closed
   * the stream). Returns an error if framing or limits are violated.
   */
  push(
    chunk: Buffer,
    onFrame: (flags: number, payload: Buffer) => void,
    shouldStop: () => boolean,
  ): GrokBuildError | null {
    let offset = 0;
    while (offset < chunk.byteLength && !shouldStop()) {
      if (!this.readingPayload) {
        const headerNeed = CONNECT_HEADER_BYTES - this.headerFilled;
        const headerTake = Math.min(headerNeed, chunk.byteLength - offset);
        chunk.copy(this.headerBuf, this.headerFilled, offset, offset + headerTake);
        this.headerFilled += headerTake;
        offset += headerTake;

        if (this.headerFilled < CONNECT_HEADER_BYTES)
          break;

        const flags = this.headerBuf.readUInt8(0);
        const length = this.headerBuf.readUInt32BE(1);

        if ((flags & CONNECT_FLAG_COMPRESSED) !== 0) {
          return new GrokBuildError(
            `Compressed Connect frame (flags=0x${flags.toString(16)}) is not supported on ${this.path}`,
            { code: 'unimplemented', status: 200 },
          );
        }
        if (length > this.maxBytes) {
          return new GrokBuildTooLargeError(
            this.path,
            this.maxBytes,
            `Connect stream frame on ${this.path} declared ${length} bytes (limit ${this.maxBytes})`,
          );
        }

        this.headerFilled = 0;
        if (length === 0) {
          onFrame(flags, Buffer.alloc(0));
          continue;
        }

        this.frameFlags = flags;
        this.frameLength = length;
        this.readingPayload = true;
        this.payloadChunks = [];
        this.payloadReceived = 0;
      }

      if (shouldStop())
        break;

      const payloadNeed = this.frameLength - this.payloadReceived;
      const payloadTake = Math.min(payloadNeed, chunk.byteLength - offset);
      const slice = chunk.subarray(offset, offset + payloadTake);
      offset += payloadTake;
      this.payloadReceived += payloadTake;

      if (this.payloadReceived === this.frameLength) {
        const flags = this.frameFlags;
        const payload = this.payloadChunks.length === 0
          ? slice
          : Buffer.concat([...this.payloadChunks, slice], this.frameLength);
        this.readingPayload = false;
        this.frameFlags = 0;
        this.frameLength = 0;
        this.payloadChunks = [];
        this.payloadReceived = 0;
        onFrame(flags, payload);
      }
      else {
        this.payloadChunks.push(slice);
      }
    }
    return null;
  }

  hasPartialData(): boolean {
    return this.headerFilled > 0 || this.readingPayload;
  }
}

/**
 * Create an HTTP/2 Connect-JSON transport over a Unix domain socket or Windows
 * Named Pipe using Node built-ins (`node:http2`, `node:net`) only.
 *
 * Reuses a single `ClientHttp2Session` guarded by `!session.destroyed && !session.closed`,
 * and tears down all active streams + calls `session.destroy()` immediately on `close()`.
 */
export function createHttp2SocketTransport(
  endpointPath: string,
  opts: Http2SocketTransportOptions = {},
): GrokBuildTransport {
  const defaultMaxBytes = opts.maxBytes ?? DEFAULT_GROK_BUILD_MAX_BYTES;
  const defaultTimeoutMs = opts.timeoutMs ?? DEFAULT_UNARY_TIMEOUT_MS;
  const connectSession = opts.connect ?? defaultConnectSocket;

  let session: ClientHttp2Session | null = null;
  let closed = false;
  const openSessions = new Set<ClientHttp2Session>();
  const sessionErrors = new WeakMap<ClientHttp2Session, Error>();
  const activeCleanups = new Set<() => void>();

  function getSession(): ClientHttp2Session {
    if (closed)
      throw new GrokBuildTransientError('Grok Build transport is closed', { code: 'canceled' });

    if (session && !session.destroyed && !session.closed)
      return session;

    session = null;
    const next = connectSession(endpointPath);
    if (!next.destroyed)
      openSessions.add(next);
    session = next;

    next.on('error', (err) => {
      sessionErrors.set(next, err instanceof Error ? err : new Error(String(err)));
      if (session === next)
        session = null;
    });
    next.on('close', () => {
      openSessions.delete(next);
      if (session === next)
        session = null;
    });
    next.on('goaway', () => {
      if (session === next)
        session = null;
    });

    return next;
  }

  function openRequest(headers: OutgoingHttpHeaders): {
    reqSession: ClientHttp2Session;
    stream: ClientHttp2Stream;
  } {
    for (let attempt = 0; attempt < 2; attempt++) {
      const s = getSession();
      if (s.destroyed || s.closed) {
        if (s.destroyed)
          openSessions.delete(s);
        if (session === s)
          session = null;
        continue;
      }
      try {
        const stream = s.request(headers);
        return { reqSession: s, stream };
      }
      catch (err) {
        if (session === s)
          session = null;
        if (attempt === 0 && !closed)
          continue;
        throw new GrokBuildTransientError(
          `Failed to open HTTP/2 stream on ${endpointPath}: ${errorMessage(err)}`,
          { cause: err },
        );
      }
    }
    throw new GrokBuildTransientError('HTTP/2 session is closed or destroyed');
  }

  return {
    unary<Res = unknown>(
      method: string,
      body: Record<string, unknown>,
      callOpts?: UnaryCallOptions,
    ): Promise<Res> {
      const path = rpcPath(method);
      const maxBytes = callOpts?.maxBytes ?? defaultMaxBytes;
      const timeoutMs = callOpts?.timeoutMs ?? defaultTimeoutMs;
      const signal = callOpts?.signal;

      if (signal?.aborted) {
        return Promise.reject(new GrokBuildTransientError(`Grok Build request to ${path} aborted`, {
          code: 'canceled',
          cause: signal.reason,
        }));
      }

      const payloadBytes = Buffer.from(JSON.stringify(body), 'utf8');

      return new Promise<Res>((resolve, reject) => {
        let opened: { reqSession: ClientHttp2Session; stream: ClientHttp2Stream };
        try {
          opened = openRequest({
            ':method': 'POST',
            ':path': path,
            'content-type': 'application/json',
            'accept-encoding': 'identity',
            'connect-protocol-version': '1',
            'content-length': String(payloadBytes.byteLength),
          });
        }
        catch (err) {
          reject(err);
          return;
        }

        const { reqSession, stream } = opened;
        let settled = false;
        let status = 0;
        let totalBytes = 0;
        const chunks: Buffer[] = [];
        let timer: ReturnType<typeof setTimeout> | undefined;

        const detach = (): void => {
          activeCleanups.delete(cancelFromTransport);
          if (timer !== undefined) {
            clearTimeout(timer);
            timer = undefined;
          }
          if (signal)
            signal.removeEventListener('abort', onAbort);
        };

        const fail = (err: Error): void => {
          if (settled)
            return;
          settled = true;
          detach();
          reject(err);
        };

        const succeed = (value: Res): void => {
          if (settled)
            return;
          settled = true;
          detach();
          resolve(value);
        };

        function onAbort(): void {
          fail(new GrokBuildTransientError(`Grok Build request to ${path} aborted`, {
            code: 'canceled',
            cause: signal?.reason,
          }));
          destroyStreamQuietly(stream);
        }

        function cancelFromTransport(): void {
          fail(new GrokBuildTransientError(`Grok Build transport closed during ${path}`, {
            code: 'canceled',
          }));
          destroyStreamQuietly(stream);
        }

        activeCleanups.add(cancelFromTransport);
        if (signal)
          signal.addEventListener('abort', onAbort, { once: true });

        if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
          timer = setTimeout(() => {
            fail(new GrokBuildTransientError(
              `Grok Build request to ${path} timed out after ${timeoutMs}ms`,
              { code: 'deadline_exceeded' },
            ));
            destroyStreamQuietly(stream);
          }, timeoutMs);
        }

        stream.on('response', (headers) => {
          if (settled)
            return;
          status = Number(headers[':status'] ?? 0);
          const contentLengthRaw = headers['content-length'];
          if (contentLengthRaw !== undefined) {
            const contentLength = Number(contentLengthRaw);
            if (Number.isFinite(contentLength) && contentLength > maxBytes) {
              fail(new GrokBuildTooLargeError(path, maxBytes));
              destroyStreamQuietly(stream);
            }
          }
        });

        stream.on('data', (chunk: Buffer | string) => {
          if (settled)
            return;
          const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
          totalBytes += buf.byteLength;
          if (totalBytes > maxBytes) {
            fail(new GrokBuildTooLargeError(path, maxBytes));
            destroyStreamQuietly(stream);
            return;
          }
          chunks.push(buf);
        });

        stream.on('end', () => {
          if (settled)
            return;
          const raw = Buffer.concat(chunks, totalBytes).toString('utf8');
          if (status !== 200) {
            const parsed = parseConnectErrorBody(raw);
            fail(mapConnectError(path, status, parsed.code, parsed.message));
            return;
          }
          if (raw.trim().length === 0) {
            succeed({} as Res);
            return;
          }
          try {
            succeed(JSON.parse(raw) as Res);
          }
          catch (err) {
            fail(new GrokBuildError(`Invalid JSON response from ${path}`, { status: 200, cause: err }));
          }
        });

        stream.on('error', (err) => {
          fail(err instanceof GrokBuildError
            ? err
            : new GrokBuildTransientError(`HTTP/2 unary request to ${path} failed: ${errorMessage(err)}`, {
                cause: err,
              }));
        });

        stream.on('close', () => {
          if (settled)
            return;
          const sessErr = sessionErrors.get(reqSession);
          if (status !== 0 && status !== 200) {
            const raw = Buffer.concat(chunks, totalBytes).toString('utf8');
            const parsed = parseConnectErrorBody(raw);
            fail(mapConnectError(path, status, parsed.code, parsed.message, sessErr));
            return;
          }
          const detail = sessErr
            ? errorMessage(sessErr)
            : `stream closed unexpectedly (rstCode=${stream.rstCode})`;
          fail(new GrokBuildTransientError(`HTTP/2 unary request to ${path} failed: ${detail}`, {
            cause: sessErr,
          }));
        });

        stream.end(payloadBytes);
      });
    },

    openStream<Event = unknown>(
      method: string,
      body: Record<string, unknown>,
      handlers: StreamHandlers<Event>,
      callOpts?: StreamCallOptions,
    ): StreamHandle {
      const path = rpcPath(method);
      const maxBytes = callOpts?.maxBytes ?? defaultMaxBytes;
      const signal = callOpts?.signal ?? handlers.signal;

      let finished = false;
      let closedByCaller = false;
      let streamRef: ClientHttp2Stream | null = null;

      const detach = (): void => {
        activeCleanups.delete(closeFromTransport);
        if (signal)
          signal.removeEventListener('abort', closeByCaller);
      };

      const emitCloseOnce = (): void => {
        if (finished)
          return;
        finished = true;
        detach();
        handlers.onClose?.();
      };

      const failStream = (err: Error): void => {
        if (finished || closedByCaller)
          return;
        finished = true;
        detach();
        if (streamRef)
          destroyStreamQuietly(streamRef);
        try {
          handlers.onError?.(err);
        }
        finally {
          handlers.onClose?.();
        }
      };

      function closeByCaller(): void {
        if (finished)
          return;
        closedByCaller = true;
        const s = streamRef;
        if (s)
          destroyStreamQuietly(s);
        emitCloseOnce();
      }

      function closeFromTransport(): void {
        closeByCaller();
      }

      if (signal?.aborted) {
        queueMicrotask(() => emitCloseOnce());
        return { close: closeByCaller };
      }

      const jsonBytes = Buffer.from(JSON.stringify(body), 'utf8');
      const requestFrame = encodeConnectFrame(jsonBytes, 0);

      let opened: { reqSession: ClientHttp2Session; stream: ClientHttp2Stream };
      try {
        opened = openRequest({
          ':method': 'POST',
          ':path': path,
          'content-type': 'application/connect+json',
          'accept-encoding': 'identity',
          'connect-protocol-version': '1',
          'content-length': String(requestFrame.byteLength),
        });
      }
      catch (err) {
        const failure = err instanceof Error
          ? err
          : new GrokBuildTransientError(`Failed to open stream ${path}: ${errorMessage(err)}`, { cause: err });
        queueMicrotask(() => failStream(failure));
        return { close: closeByCaller };
      }

      const { reqSession, stream } = opened;
      streamRef = stream;
      activeCleanups.add(closeFromTransport);
      if (signal)
        signal.addEventListener('abort', closeByCaller, { once: true });

      let status = 0;
      let isHttpError = false;
      let sawEndStreamFrame = false;
      const errorBodyLimit = Math.min(maxBytes, MAX_ERROR_BODY_BYTES);
      const errorChunks: Buffer[] = [];
      let errorBytes = 0;
      const parser = new ConnectFrameParser(path, maxBytes);

      const finishEndStreamQuietly = (): void => {
        emitCloseOnce();
        if (!stream.readableEnded && !stream.closed && !stream.destroyed) {
          setImmediate(() => {
            if (!stream.readableEnded && !stream.closed && !stream.destroyed)
              destroyStreamQuietly(stream);
          }).unref();
        }
      };

      const handleFrame = (flags: number, payload: Buffer): void => {
        if (finished || closedByCaller)
          return;

        const text = payload.toString('utf8');
        if ((flags & CONNECT_FLAG_END_STREAM) !== 0) {
          sawEndStreamFrame = true;
          if (text.trim().length === 0) {
            finishEndStreamQuietly();
            return;
          }
          let trailer: unknown;
          try {
            trailer = JSON.parse(text);
          }
          catch (err) {
            failStream(new GrokBuildError(`Invalid JSON in Connect end-stream trailer from ${path}`, {
              status: 200,
              cause: err,
            }));
            return;
          }
          if (isRecord(trailer) && isRecord(trailer.error)) {
            const errCode = typeof trailer.error.code === 'string' ? trailer.error.code : undefined;
            const errMsg = typeof trailer.error.message === 'string' ? trailer.error.message : undefined;
            failStream(mapConnectError(path, 200, errCode, errMsg));
            return;
          }
          finishEndStreamQuietly();
          return;
        }

        if (text.trim().length === 0) {
          handlers.onMessage({} as Event);
          return;
        }

        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        }
        catch (err) {
          failStream(new GrokBuildError(`Invalid JSON in Connect stream frame from ${path}`, {
            status: 200,
            cause: err,
          }));
          return;
        }
        handlers.onMessage(parsed as Event);
      };

      stream.on('response', (headers) => {
        if (finished || closedByCaller)
          return;
        status = Number(headers[':status'] ?? 0);
        if (status !== 200)
          isHttpError = true;
      });

      stream.on('data', (chunk: Buffer | string) => {
        if (finished || closedByCaller)
          return;
        const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;

        if (isHttpError) {
          errorBytes += buf.byteLength;
          if (errorBytes > errorBodyLimit) {
            failStream(new GrokBuildTooLargeError(path, errorBodyLimit));
            return;
          }
          errorChunks.push(buf);
          return;
        }

        const frameErr = parser.push(buf, handleFrame, () => finished || closedByCaller);
        if (frameErr)
          failStream(frameErr);
      });

      stream.on('end', () => {
        if (finished || closedByCaller)
          return;
        if (isHttpError) {
          const raw = Buffer.concat(errorChunks, errorBytes).toString('utf8');
          const parsed = parseConnectErrorBody(raw);
          failStream(mapConnectError(path, status, parsed.code, parsed.message));
          return;
        }
        if (!sawEndStreamFrame && parser.hasPartialData()) {
          failStream(new GrokBuildTransientError(`Truncated Connect stream frame on ${path}`));
          return;
        }
        emitCloseOnce();
      });

      stream.on('error', (err) => {
        if (finished || closedByCaller)
          return;
        failStream(err instanceof GrokBuildError
          ? err
          : new GrokBuildTransientError(`HTTP/2 stream ${path} failed: ${errorMessage(err)}`, {
              cause: err,
            }));
      });

      stream.on('close', () => {
        if (finished || closedByCaller)
          return;
        const sessErr = sessionErrors.get(reqSession);
        if (isHttpError) {
          const raw = Buffer.concat(errorChunks, errorBytes).toString('utf8');
          const parsed = parseConnectErrorBody(raw);
          failStream(mapConnectError(path, status, parsed.code, parsed.message, sessErr));
          return;
        }
        const detail = sessErr
          ? errorMessage(sessErr)
          : `stream closed unexpectedly (rstCode=${stream.rstCode})`;
        failStream(new GrokBuildTransientError(`HTTP/2 stream ${path} failed: ${detail}`, {
          cause: sessErr,
        }));
      });

      stream.end(requestFrame);

      return { close: closeByCaller };
    },

    close(): void {
      closed = true;
      const cleanups = Array.from(activeCleanups);
      activeCleanups.clear();
      const sessionsToDestroy = Array.from(openSessions);
      if (session && !openSessions.has(session))
        sessionsToDestroy.push(session);
      session = null;
      openSessions.clear();

      try {
        for (const cleanup of cleanups) {
          try {
            cleanup();
          }
          catch {
            // Isolate user onClose callback failures so remaining streams and sessions still tear down.
          }
        }
      }
      finally {
        for (const s of sessionsToDestroy) {
          try {
            if (!s.destroyed)
              s.destroy();
          }
          catch {
            // Ignore errors during forced session teardown.
          }
        }
      }
    },
  };
}

export type GrokBuildClientOptions
  = | { daemon: GrokBuildDaemon; transport?: GrokBuildTransport; maxBytes?: number; timeoutMs?: number }
    | { daemon?: GrokBuildDaemon; transport: GrokBuildTransport; maxBytes?: number; timeoutMs?: number };

/**
 * Typed Connect-JSON RPC client for the local Grok Build `agent.v1.AgentHostService`
 * daemon.
 *
 * Non-ownership RPCs (`ListSessions`, `SendMessage`, `SendAction`,
 * `RespondToInteraction`, streams, etc.) omit `clientInstanceId` so the daemon
 * uses its active desktop auth session. `createSession` and
 * `pushSessionPermissions` accept a real desktop `clientInstanceId` (never a
 * synthetic ID) so Lifeline-created sessions bind ownership and clear daemon's
 * initial `denyAllPermissions()` state.
 */
export class GrokBuildClient {
  private readonly daemon?: GrokBuildDaemon;
  private readonly transport: GrokBuildTransport;

  constructor(opts: GrokBuildClientOptions) {
    this.daemon = opts.daemon;
    if (opts.transport) {
      this.transport = opts.transport;
    }
    else if (opts.daemon) {
      this.transport = createHttp2SocketTransport(opts.daemon.endpoint.path, {
        maxBytes: opts.maxBytes,
        timeoutMs: opts.timeoutMs,
      });
    }
    else {
      throw new Error('GrokBuildClient requires either a transport or a daemon');
    }
  }

  currentDaemon(): GrokBuildDaemon | undefined {
    return this.daemon;
  }

  async getDaemonInfo(opts?: { signal?: AbortSignal }): Promise<GrokBuildDaemonInfo> {
    const callOpts = opts?.signal ? { signal: opts.signal } : undefined;
    try {
      return await this.unaryObject<GrokBuildDaemonInfo>('GetDaemonInfo', {
        expectedApiSchemaRevision: '1',
        allowNewerSchema: true,
        desiredLocalLoopEnabled: true,
      }, callOpts);
    }
    catch (err) {
      if (!isLocalLoopMismatchError(err))
        throw err;
      return await this.unaryObject<GrokBuildDaemonInfo>('GetDaemonInfo', {
        expectedApiSchemaRevision: '1',
        allowNewerSchema: true,
        desiredLocalLoopEnabled: false,
      }, callOpts);
    }
  }

  async listSessions(opts?: {
    limit?: number;
    updatedBeforeMs?: string;
    updatedBeforeSessionId?: string;
    includeChildren?: boolean;
    signal?: AbortSignal;
  }): Promise<GrokBuildSessionSummary[]> {
    const body: Record<string, unknown> = { allWorkspaces: true };
    if (opts?.limit !== undefined)
      body.limit = opts.limit;
    if (opts?.updatedBeforeMs !== undefined)
      body.updatedBeforeMs = opts.updatedBeforeMs;
    if (opts?.updatedBeforeSessionId !== undefined)
      body.updatedBeforeSessionId = opts.updatedBeforeSessionId;
    if (opts?.includeChildren !== undefined)
      body.includeChildren = opts.includeChildren;

    const callOpts = opts?.signal ? { signal: opts.signal } : undefined;
    const res = await this.unaryObject<{ sessions?: unknown }>('ListSessions', body, callOpts);
    if (res.sessions === undefined)
      return [];
    if (!Array.isArray(res.sessions))
      throw new GrokBuildError('Malformed ListSessions response: sessions is not an array');
    return res.sessions as GrokBuildSessionSummary[];
  }

  async listModels(opts?: { refresh?: boolean; signal?: AbortSignal }): Promise<GrokBuildListModelsResponse> {
    const callOpts = opts?.signal ? { signal: opts.signal } : undefined;
    const res = await this.unaryObject<Record<string, unknown>>(
      'ListModels',
      { refresh: opts?.refresh ?? false },
      callOpts,
    );
    if (res.models !== undefined && !Array.isArray(res.models))
      throw new GrokBuildError('Malformed ListModels response: models is not an array');
    return {
      ...res,
      defaultModelId: typeof res.defaultModelId === 'string' ? res.defaultModelId : undefined,
      models: (res.models as GrokBuildModel[] | undefined) ?? [],
    };
  }

  async getSessionBlobs(
    sessionId: string,
    blobIds: string[],
    opts?: { maxResponseBytes?: number; signal?: AbortSignal },
  ): Promise<GrokBuildGetBlobsResponse> {
    const body: Record<string, unknown> = { sessionId, blobIds };
    if (opts?.maxResponseBytes !== undefined)
      body.maxResponseBytes = String(opts.maxResponseBytes);
    const callOpts = opts?.signal ? { signal: opts.signal } : undefined;

    const res = await this.unaryObject<Record<string, unknown>>(
      'GetSessionBlobs',
      body,
      callOpts,
    );
    if (res.blobs !== undefined && !Array.isArray(res.blobs))
      throw new GrokBuildError('Malformed GetSessionBlobs response: blobs is not an array');
    return {
      ...res,
      blobs: (res.blobs as GrokBuildSessionBlob[] | undefined) ?? [],
    };
  }

  async createSession(
    sessionId: string,
    workspacePaths?: string[],
    opts?: { clientInstanceId?: string },
  ): Promise<void> {
    const body: Record<string, unknown> = { sessionId };
    const cid = opts?.clientInstanceId?.trim();
    if (cid)
      body.clientInstanceId = cid;
    if (workspacePaths && workspacePaths.length > 0)
      body.sessionOptions = { workspacePaths };
    await this.transport.unary('CreateSession', body);
  }

  async pushSessionPermissions(req: {
    sessionId: string;
    clientInstanceId: string;
    permissions?: GrokBuildSessionPermissions;
  }): Promise<GrokBuildPushSessionPermissionsResponse> {
    return await this.unaryObject<GrokBuildPushSessionPermissionsResponse>(
      'PushAgentHostSessionPermissions',
      {
        sessionId: req.sessionId,
        clientInstanceId: req.clientInstanceId,
        permissions: req.permissions ?? DEFAULT_GROK_BUILD_SESSION_PERMISSIONS,
      },
    );
  }

  async setSessionTitle(sessionId: string, title: string): Promise<void> {
    const trimmed = title.trim();
    if (trimmed.length === 0)
      return;
    await this.transport.unary('SetSessionTitle', { sessionId, title: trimmed });
  }

  async sendMessage(req: {
    sessionId: string;
    text: string;
    modelId?: string;
    requestedModel?: GrokBuildRequestedModel;
    messageId?: string;
  }): Promise<GrokBuildSendResponse> {
    const body: Record<string, unknown> = {
      sessionId: req.sessionId,
      text: req.text,
    };
    if (req.modelId !== undefined)
      body.modelId = req.modelId;
    if (req.requestedModel !== undefined)
      body.requestedModel = req.requestedModel;
    if (req.messageId !== undefined)
      body.messageId = req.messageId;
    return await this.unaryObject<GrokBuildSendResponse>('SendMessage', body);
  }

  async sendAction(req: {
    sessionId: string;
    text: string;
    mode: string;
    messageId: string;
    modelId?: string;
    requestedModel?: GrokBuildRequestedModel;
    requestContextDecoration?: GrokBuildRequestContextDecoration;
  }): Promise<GrokBuildSendResponse> {
    const body: Record<string, unknown> = {
      sessionId: req.sessionId,
      action: {
        userMessageAction: {
          userMessage: {
            text: req.text,
            messageId: req.messageId,
            mode: req.mode,
          },
        },
      },
    };
    if (req.modelId !== undefined)
      body.modelId = req.modelId;
    if (req.requestedModel !== undefined)
      body.requestedModel = req.requestedModel;
    if (req.requestContextDecoration !== undefined)
      body.requestContextDecoration = req.requestContextDecoration;
    return await this.unaryObject<GrokBuildSendResponse>('SendAction', body);
  }

  async interruptTurn(
    sessionId: string,
    turnId: string,
    reason?: string,
  ): Promise<{ interrupted?: boolean }> {
    const body: Record<string, unknown> = { sessionId, turnId };
    if (reason !== undefined)
      body.reason = reason;
    return await this.unaryObject<{ interrupted?: boolean }>('InterruptTurn', body);
  }

  async respondToInteraction(req: Record<string, unknown>): Promise<GrokBuildRespondInteractionResponse> {
    const sanitized = stripClientInstanceIdDeep(req) as Record<string, unknown>;
    return await this.unaryObject<GrokBuildRespondInteractionResponse>('RespondToInteraction', sanitized);
  }

  async deleteSession(sessionId: string): Promise<void> {
    await this.transport.unary('DeleteSession', { sessionId });
  }

  watchSessions(handlers: StreamHandlers<GrokBuildWatchSessionsEvent>): StreamHandle {
    return this.transport.openStream('WatchSessions', { allWorkspaces: true }, handlers);
  }

  attachSession(
    sessionId: string,
    handlers: StreamHandlers<GrokBuildAttachEvent>,
    opts?: { includeSavedConversationState?: boolean; signal?: AbortSignal },
  ): StreamHandle {
    const callOpts = opts?.signal ? { signal: opts.signal } : undefined;
    return this.transport.openStream(
      'AttachSession',
      {
        sessionId,
        includeSavedConversationState: opts?.includeSavedConversationState ?? true,
      },
      handlers,
      callOpts,
    );
  }

  watchSessionInteractions(
    sessionId: string,
    handlers: StreamHandlers<GrokBuildWatchInteractionsEvent>,
  ): StreamHandle {
    return this.transport.openStream('WatchSessionInteractions', { sessionId }, handlers);
  }

  close(): void {
    this.transport.close();
  }

  private async unaryObject<T>(
    method: string,
    body: Record<string, unknown>,
    opts?: UnaryCallOptions,
  ): Promise<T> {
    const res = await this.transport.unary<unknown>(method, body, opts);
    if (!isRecord(res))
      throw new GrokBuildError(`Malformed ${method} response: expected JSON object`);
    return res as T;
  }
}
