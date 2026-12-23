import type { ClientRequest, IncomingMessage } from 'node:http';
import type { HubDaemon } from './discovery.js';
import { createHash } from 'node:crypto';
import { Agent as HttpAgent, request as httpRequest } from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';
import { TLSSocket } from 'node:tls';
import { hubEndpointOf } from './discovery.js';

/** One HTTP exchange against the Hub. The transport owns TLS, timeout, and size limits. */
export interface HubTransportRequest {
  scheme?: 'https' | 'http';
  host: string;
  port: number;
  path: string;
  headers: Record<string, string>;
  body: string;
  timeoutMs: number;
  maxBytes: number;
}

export interface HubTransport {
  request: (opts: HubTransportRequest) => Promise<{ status: number; body: string }>;
  /** Release any pooled sockets when the transport is replaced or discarded. */
  close?: () => void;
}

export interface HubConversation {
  id: string;
  annotations?: { title?: string };
  state?: { summary?: string; runState?: string; updateTime?: string };
  metadata?: {
    createTime?: string;
    projectId?: string;
    parentConversationId?: string;
    rootConversationId?: string;
  };
}

export interface HubTrajectorySummary {
  stepCount?: number;
  lastModifiedTime?: string;
  status?: string;
  createdTime?: string;
  summary?: string;
  workspaces?: Array<{ workspaceFolderAbsoluteUri?: string }>;
  annotations?: {
    title?: string;
    permissionPreset?: string;
    [k: string]: unknown;
  };
  trajectoryMetadata?: {
    projectId?: string;
    parentConversationId?: string;
    rootConversationId?: string;
    nestingDepth?: number;
    subagentSpec?: Record<string, unknown>;
  };
}

export interface HubModelConfig {
  label?: string;
  modelOrAlias?: { model?: string; alias?: string };
  tagTitle?: string;
  tagDescription?: string;
  [k: string]: unknown;
}

export interface HubModelGroupConfig {
  displayName?: string;
  supportedThinkingLevels?: Array<{ thinkingSuffix?: string; thinkingDisplayName?: string }>;
}

export interface HubModelConfigData {
  clientModelConfigs?: HubModelConfig[];
  clientModelSorts?: Array<{ name?: string; groups?: Array<{ modelLabels?: string[] }> }>;
  defaultOverrideModelConfig?: { modelOrAlias?: { model?: string; alias?: string } };
  groupedModels?: Record<string, HubModelGroupConfig>;
}

export interface HubPermissionSettings {
  globalPreset?: string;
}

export interface HubStep {
  type: string;
  status: string;
  metadata?: Record<string, any>;
  /** Absolute trajectory index, assigned by `HubContext` when a step is cached. */
  idx?: number;
  [k: string]: any;
}

/** One answer to an `ask_question` interaction. */
export interface HubQuestionResponse {
  question: string;
  selectedOptionIds: string[];
  isMultiSelect?: boolean;
  writeInResponse?: string;
  skipped?: boolean;
}

/** Request body for `HandleCascadeUserInteraction` (not the UI metadata in the protocol). */
export interface HubInteractionPayload {
  trajectoryId: string;
  stepIndex: number;
  permission?: { allow: boolean; scope?: string; [k: string]: unknown };
  runCommand?: { confirm: boolean };
  approvalInteraction?: { confirm: boolean };
  askQuestion?: { responses?: HubQuestionResponse[]; cancelled?: boolean };
}

/** A non-retryable Hub failure. `status` is 0 when there is no HTTP status (transport failure or malformed 2xx body). */
export class HubHttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'HubHttpError';
    this.status = status;
  }
}

/** The Hub rejected both the request and the one post-rediscovery retry (401/403). */
export class HubAuthError extends HubHttpError {
  constructor(status: number) {
    super(status, `Antigravity Hub rejected the request (${status})`);
    this.name = 'HubAuthError';
  }
}

/** The Hub has no such conversation/trajectory. */
export class HubNotFoundError extends HubHttpError {
  constructor(path: string) {
    super(404, `Antigravity Hub has no resource at ${path}`);
    this.name = 'HubNotFoundError';
  }
}

/** The response exceeded its byte budget. Never truncate and pretend it was complete. */
export class HubTooLargeError extends Error {
  readonly path: string;
  readonly maxBytes: number;

  constructor(path: string, maxBytes: number) {
    super(`Antigravity Hub response for ${path} exceeded ${maxBytes} bytes`);
    this.name = 'HubTooLargeError';
    this.path = path;
    this.maxBytes = maxBytes;
  }
}

/** The Hub's TLS certificate no longer matches the fingerprint learned on first use. */
export class HubCertError extends Error {
  readonly host: string;
  readonly port: number;

  constructor(host: string, port: number) {
    super(`Antigravity Hub certificate on ${host}:${port} does not match the pinned fingerprint; restart Lifeline to trust the new certificate`);
    this.name = 'HubCertError';
    this.host = host;
    this.port = port;
  }
}

/** A 2xx response whose body did not match the expected Hub JSON shape. */
export class HubMalformedError extends HubHttpError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(0, message, options);
    this.name = 'HubMalformedError';
  }
}

const LIST_CONVERSATIONS_PATH = '/product.v1.ConversationService/ListConversations';
const GET_CONVERSATION_PATH = '/product.v1.ConversationService/GetConversation';
const CREATE_CONVERSATION_PATH = '/product.v1.ConversationService/CreateConversation';
const DELETE_CONVERSATION_PATH = '/product.v1.ConversationService/DeleteConversation';
const GET_ALL_TRAJECTORIES_PATH = '/exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories';
const GET_STEPS_PATH = '/exa.language_server_pb.LanguageServerService/GetCascadeTrajectorySteps';
const SEND_MESSAGE_PATH = '/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage';
const CANCEL_PATH = '/exa.language_server_pb.LanguageServerService/CancelCascadeInvocation';
const HANDLE_INTERACTION_PATH = '/exa.language_server_pb.LanguageServerService/HandleCascadeUserInteraction';
const GET_MODEL_CONFIG_DATA_PATH = '/exa.language_server_pb.LanguageServerService/GetCascadeModelConfigData';
const GET_PERMISSION_SETTINGS_PATH = '/exa.language_server_pb.LanguageServerService/GetPermissionSettings';
const UPDATE_PERMISSION_SETTINGS_PATH = '/exa.language_server_pb.LanguageServerService/UpdatePermissionSettings';
const UPDATE_CONVERSATION_ANNOTATIONS_PATH = '/exa.language_server_pb.LanguageServerService/UpdateConversationAnnotations';

const LIST_TIMEOUT_MS = 5_000;
const DEEP_LIST_TIMEOUT_MS = 15_000;
const LIST_MAX_BYTES = 8 * 1024 * 1024;
const STEPS_TIMEOUT_MS = 15_000;
const STEPS_MAX_BYTES = 64 * 1024 * 1024;
const COMMAND_TIMEOUT_MS = 15_000;
const COMMAND_MAX_BYTES = 1024 * 1024;
const RETRY_DELAY_MS = 100;

interface RequestLimits {
  timeoutMs: number;
  maxBytes: number;
  /** Retry 5xx / post-connect transport errors once. Only true for idempotent reads. */
  retryTransient: boolean;
}

const LIST_LIMITS: RequestLimits = { timeoutMs: LIST_TIMEOUT_MS, maxBytes: LIST_MAX_BYTES, retryTransient: true };
const DEEP_LIST_LIMITS: RequestLimits = { timeoutMs: DEEP_LIST_TIMEOUT_MS, maxBytes: LIST_MAX_BYTES, retryTransient: true };
const STEPS_LIMITS: RequestLimits = { timeoutMs: STEPS_TIMEOUT_MS, maxBytes: STEPS_MAX_BYTES, retryTransient: true };
const COMMAND_LIMITS: RequestLimits = { timeoutMs: COMMAND_TIMEOUT_MS, maxBytes: COMMAND_MAX_BYTES, retryTransient: false };

/**
 * Minimal Hub JSON client. It only knows paths, bodies, and error mapping; TLS,
 * timeouts, and response caps live in the injected transport.
 *
 * The CSRF token is only ever put in a request header. It is never logged and
 * never included in an error message.
 */
export class HubClient {
  private daemon: HubDaemon;
  private transport: HubTransport;
  private readonly transportFactory?: () => HubTransport;
  private readonly onRediscover?: () => HubDaemon | null;

  constructor(opts: {
    daemon: HubDaemon;
    transport: HubTransport | (() => HubTransport);
    onRediscover?: () => HubDaemon | null;
  }) {
    this.daemon = opts.daemon;
    if (typeof opts.transport === 'function') {
      this.transportFactory = opts.transport;
      this.transport = opts.transport();
    }
    else {
      this.transport = opts.transport;
    }
    this.onRediscover = opts.onRediscover;
  }

  async listConversations(
    pageToken?: string,
    opts?: { pageSize?: number },
  ): Promise<{ conversations: HubConversation[]; nextPageToken?: string }> {
    const body: Record<string, unknown> = {};
    if (pageToken !== undefined)
      body.pageToken = pageToken;
    if (opts?.pageSize !== undefined)
      body.pageSize = opts.pageSize;
    const limits = opts?.pageSize !== undefined ? DEEP_LIST_LIMITS : LIST_LIMITS;
    const res = await this.postJson<{ conversations?: unknown; nextPageToken?: unknown }>(
      LIST_CONVERSATIONS_PATH,
      body,
      limits,
    );
    if (!isRecord(res) || (res.conversations !== undefined && !Array.isArray(res.conversations)))
      throw new HubMalformedError(`Malformed ListConversations response`);

    const conversations = (res.conversations ?? []) as HubConversation[];
    if (typeof res.nextPageToken === 'string' && res.nextPageToken.length > 0)
      return { conversations, nextPageToken: res.nextPageToken };
    return { conversations };
  }

  async getConversation(id: string): Promise<HubConversation | null> {
    let res: unknown;
    try {
      res = await this.postJson<unknown>(GET_CONVERSATION_PATH, { conversationId: id }, LIST_LIMITS);
    }
    catch (err) {
      if (err instanceof HubNotFoundError)
        return null;
      throw err;
    }
    if (!isRecord(res) || typeof res.id !== 'string')
      throw new HubMalformedError(`Malformed GetConversation response`);
    return res as unknown as HubConversation;
  }

  async getAllTrajectories(): Promise<{ trajectorySummaries: Record<string, HubTrajectorySummary> }> {
    const res = await this.postJson<{ trajectorySummaries?: unknown }>(
      GET_ALL_TRAJECTORIES_PATH,
      {},
      LIST_LIMITS,
    );
    if (!isRecord(res) || (res.trajectorySummaries !== undefined && !isRecord(res.trajectorySummaries)))
      throw new HubMalformedError(`Malformed GetAllCascadeTrajectories response`);
    return { trajectorySummaries: (res.trajectorySummaries ?? {}) as Record<string, HubTrajectorySummary> };
  }

  async getSteps(cascadeId: string, stepOffset?: number): Promise<HubStep[]> {
    const body: { cascadeId: string; stepOffset?: number } = { cascadeId };
    if (stepOffset !== undefined)
      body.stepOffset = stepOffset;

    const res = await this.postJson<{ steps?: unknown }>(GET_STEPS_PATH, body, STEPS_LIMITS);
    if (!isRecord(res) || (res.steps !== undefined && !Array.isArray(res.steps)))
      throw new HubMalformedError(`Malformed GetCascadeTrajectorySteps response`);
    return (res.steps ?? []) as HubStep[];
  }

  async sendMessage(
    cascadeId: string,
    text: string,
    opts?: { cascadeConfig?: Record<string, unknown> },
  ): Promise<void> {
    const body: Record<string, unknown> = { cascadeId, items: [{ text }] };
    if (opts?.cascadeConfig !== undefined)
      body.cascadeConfig = opts.cascadeConfig;
    await this.postJson<unknown>(SEND_MESSAGE_PATH, body, COMMAND_LIMITS);
  }

  async getCascadeModelConfigData(): Promise<HubModelConfigData> {
    const res = await this.postJson<unknown>(GET_MODEL_CONFIG_DATA_PATH, {}, LIST_LIMITS);
    if (!isRecord(res))
      throw new HubMalformedError(`Malformed GetCascadeModelConfigData response`);
    return res as HubModelConfigData;
  }

  async getPermissionSettings(): Promise<HubPermissionSettings> {
    const res = await this.postJson<unknown>(GET_PERMISSION_SETTINGS_PATH, {}, LIST_LIMITS);
    if (!isRecord(res))
      throw new HubMalformedError(`Malformed GetPermissionSettings response`);
    return res as HubPermissionSettings;
  }

  async updatePermissionSettings(preset: string): Promise<void> {
    await this.postJson<unknown>(UPDATE_PERMISSION_SETTINGS_PATH, { preset }, COMMAND_LIMITS);
  }

  /**
   * `mergeAnnotations` is narrowed to literal `true` because omitting it replaces the entire
   * annotations object on the Hub and deletes `title`.
   */
  async updateConversationAnnotations(
    cascadeIds: string[],
    annotations: Record<string, unknown>,
    mergeAnnotations: true,
  ): Promise<void> {
    if (mergeAnnotations !== true)
      throw new Error('updateConversationAnnotations requires mergeAnnotations: true');
    await this.postJson<unknown>(
      UPDATE_CONVERSATION_ANNOTATIONS_PATH,
      { cascadeIds, annotations, mergeAnnotations },
      COMMAND_LIMITS,
    );
  }

  async cancel(cascadeId: string): Promise<void> {
    await this.postJson<unknown>(CANCEL_PATH, { cascadeId }, COMMAND_LIMITS);
  }

  async createConversation(opts?: { projectId?: string }): Promise<string> {
    const projectId = opts?.projectId?.trim();
    const body: Record<string, unknown> = projectId && projectId !== 'outside-of-project'
      ? { projectId }
      : {};
    const res = await this.postJson<{ conversation?: unknown }>(CREATE_CONVERSATION_PATH, body, COMMAND_LIMITS);
    if (!isRecord(res) || !isRecord(res.conversation) || typeof res.conversation.id !== 'string' || res.conversation.id.length === 0)
      throw new HubMalformedError(`Malformed CreateConversation response`);
    return res.conversation.id;
  }

  async handleInteraction(cascadeId: string, interaction: HubInteractionPayload): Promise<void> {
    await this.postJson<unknown>(
      HANDLE_INTERACTION_PATH,
      { cascadeId, interaction },
      COMMAND_LIMITS,
    );
  }

  async deleteConversation(id: string): Promise<void> {
    await this.postJson<unknown>(DELETE_CONVERSATION_PATH, { conversationId: id }, COMMAND_LIMITS);
  }

  currentDaemon(): HubDaemon {
    return this.daemon;
  }

  close(): void {
    this.transport.close?.();
  }

  /**
   * One retry per failure class: a single rediscovery on 401/403 or
   * pre-connect ECONNREFUSED, and (for idempotent reads only) a single retry on
   * 5xx / transport errors. Non-idempotent writes never retry after a request
   * may have been delivered; 4xx never retries.
   */
  private async postJson<T>(path: string, body: Record<string, unknown>, limits: RequestLimits): Promise<T> {
    const payload = JSON.stringify(body);
    let authRetried = false;
    let connectRediscovered = false;
    let transientRetried = false;
    let daemonSwitchedRetried = false;

    for (;;) {
      const daemon = this.daemon;
      const endpoint = hubEndpointOf(daemon);
      let response: { status: number; body: string };
      try {
        response = await this.transport.request({
          scheme: endpoint.scheme,
          host: '127.0.0.1',
          port: endpoint.port,
          path,
          headers: {
            'content-type': 'application/json',
            'x-codeium-csrf-token': daemon.csrfToken,
            'x-antigravity-csrf-token': daemon.csrfToken,
          },
          body: payload,
          timeoutMs: limits.timeoutMs,
          maxBytes: limits.maxBytes,
        });
      }
      catch (err) {
        if (err instanceof HubTooLargeError || err instanceof HubCertError)
          throw err;
        // Another concurrent request may already have rediscovered a newer daemon.
        if (!daemonSwitchedRetried && !sameDaemonTarget(daemon, this.daemon)) {
          daemonSwitchedRetried = true;
          continue;
        }
        // ECONNREFUSED means no server accepted the TCP connection, so rediscovering
        // a restarted Hub port and retrying once is safe even for write methods.
        if (!connectRediscovered && isConnectionRefused(err)) {
          connectRediscovered = true;
          const prev = this.daemon;
          if (this.rediscover() && !sameDaemonTarget(prev, this.daemon))
            continue;
        }
        if (limits.retryTransient && !transientRetried) {
          transientRetried = true;
          await delay(RETRY_DELAY_MS);
          continue;
        }
        throw new HubHttpError(0, `Request to ${path} failed: ${errorMessage(err)}`, { cause: err });
      }

      if (response.status === 401 || response.status === 403) {
        if (authRetried)
          throw new HubAuthError(response.status);
        authRetried = true;
        if (!this.rediscover())
          throw new HubAuthError(response.status);
        continue;
      }

      if (response.status === 404)
        throw new HubNotFoundError(path);

      if (response.status >= 500) {
        if (limits.retryTransient && !transientRetried) {
          transientRetried = true;
          await delay(RETRY_DELAY_MS);
          continue;
        }
        throw new HubHttpError(response.status, `Antigravity Hub returned ${response.status} for ${path}`);
      }

      if (response.status < 200 || response.status >= 300)
        throw new HubHttpError(response.status, `Antigravity Hub returned ${response.status} for ${path}`);

      // If another concurrent call migrated to a newer Hub daemon while this
      // read was in flight, re-read once from the current daemon so callers
      // never mix responses across two Hub processes.
      if (limits.retryTransient && !daemonSwitchedRetried && !sameDaemonTarget(daemon, this.daemon)) {
        daemonSwitchedRetried = true;
        continue;
      }

      if (Buffer.byteLength(response.body, 'utf8') > limits.maxBytes)
        throw new HubTooLargeError(path, limits.maxBytes);

      if (response.body.length === 0)
        return {} as T;

      try {
        return JSON.parse(response.body) as T;
      }
      catch (err) {
        throw new HubMalformedError(`Invalid JSON from ${path}`, { cause: err });
      }
    }
  }

  /** Returns false (without throwing) when discovery has no live daemon. */
  private rediscover(): boolean {
    if (!this.onRediscover)
      return false;
    const prev = this.daemon;
    let next: HubDaemon | null = null;
    try {
      next = this.onRediscover();
    }
    catch {
      next = null;
    }
    if (!next)
      return false;
    this.daemon = next;
    const prevEndpoint = hubEndpointOf(prev);
    const nextEndpoint = hubEndpointOf(next);
    if (
      this.transportFactory
      && (next.pid !== prev.pid || nextEndpoint.scheme !== prevEndpoint.scheme || nextEndpoint.port !== prevEndpoint.port)
    ) {
      this.transport.close?.();
      this.transport = this.transportFactory();
    }
    return true;
  }
}

function sameDaemonTarget(a: HubDaemon, b: HubDaemon): boolean {
  const ea = hubEndpointOf(a);
  const eb = hubEndpointOf(b);
  return a.pid === b.pid
    && ea.scheme === eb.scheme
    && ea.port === eb.port
    && a.csrfToken === b.csrfToken;
}

function isConnectionRefused(err: unknown): boolean {
  if (typeof err === 'object' && err !== null) {
    const code = (err as { code?: unknown }).code;
    if (code === 'ECONNREFUSED')
      return true;
    const cause = (err as { cause?: unknown }).cause;
    if (cause !== undefined && cause !== err && isConnectionRefused(cause))
      return true;
  }
  return /ECONNREFUSED/i.test(errorMessage(err));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : 'unknown error';
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/** The result of comparing a certificate fingerprint with the transport's current pin. */
export interface PinEvaluation {
  pin: string | null;
  status: 'learned' | 'match' | 'mismatch' | 'no-cert';
}

/**
 * Pure pin policy: learn on first sight, accept an exact match, and fail closed
 * on a changed certificate or a missing one. A mismatch never replaces the pin.
 */
export function evaluatePin(pinned: string | null, fingerprint: string | null): PinEvaluation {
  if (fingerprint === null || fingerprint.length === 0)
    return { pin: pinned, status: 'no-cert' };
  if (pinned === null)
    return { pin: fingerprint, status: 'learned' };
  if (pinned === fingerprint)
    return { pin: pinned, status: 'match' };
  return { pin: pinned, status: 'mismatch' };
}

function runLoopbackRequest(
  opts: HubTransportRequest,
  expectedScheme: 'https' | 'http',
  openRequest: (
    headers: Record<string, string>,
    onResponse: (res: IncomingMessage) => void,
  ) => ClientRequest,
  sendBody: (req: ClientRequest, fail: (err: Error) => void, isSettled: () => boolean) => void,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    if (opts.scheme !== undefined && opts.scheme !== expectedScheme) {
      reject(new Error(`Antigravity Hub ${expectedScheme.toUpperCase()} transport only supports ${expectedScheme} scheme`));
      return;
    }
    if (opts.host !== '127.0.0.1') {
      reject(new Error('Antigravity Hub transport only connects to 127.0.0.1'));
      return;
    }

    let settled = false;
    const isSettled = () => settled;
    const fail = (err: Error) => {
      if (settled)
        return;
      settled = true;
      reject(err);
    };
    const succeed = (value: { status: number; body: string }) => {
      if (settled)
        return;
      settled = true;
      resolve(value);
    };

    const headers: Record<string, string> = {
      ...opts.headers,
      'content-length': String(Buffer.byteLength(opts.body)),
    };

    const req = openRequest(headers, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;

      res.on('data', (chunk: Buffer) => {
        if (settled)
          return;
        size += chunk.length;
        if (size > opts.maxBytes) {
          fail(new HubTooLargeError(opts.path, opts.maxBytes));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        succeed({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') });
      });
      res.on('error', (err) => {
        fail(err);
      });
    });

    req.setTimeout(opts.timeoutMs, () => {
      req.destroy(new Error(`Antigravity Hub request timed out after ${opts.timeoutMs}ms`));
    });

    req.on('error', (err) => {
      fail(err);
    });

    sendBody(req, fail, isSettled);
  });
}

/**
 * Production transport over `node:https`.
 *
 * The Hub uses a self-signed certificate. Only a loopback address is accepted;
 * the first handshake learns the peer certificate's SHA-256 fingerprint and
 * later handshakes must match it. A changed certificate (Hub upgrade) fails
 * closed: build a new transport to learn the new fingerprint. Redirects are not
 * followed (and no API response URL is ever used as a target).
 */
export function createHttpsTransport(): HubTransport {
  let pinnedFingerprint: string | null = null;
  let warnedMismatch = false;
  const agent = new HttpsAgent({
    keepAlive: true,
    keepAliveMsecs: 1_000,
    maxSockets: 4,
    // Disable TLS session resumption so every newly opened socket runs a full
    // handshake and receives the peer certificate; resumed TLS 1.3 sessions
    // omit the cert and would falsely trip `no-cert` -> `HubCertError`.
    maxCachedSessions: 0,
    rejectUnauthorized: false,
  });
  const verifiedSockets = new WeakSet<TLSSocket>();

  return {
    close() {
      agent.destroy();
    },
    request(opts) {
      return runLoopbackRequest(
        opts,
        'https',
        (headers, onResponse) => httpsRequest({
          host: opts.host,
          port: opts.port,
          path: opts.path,
          method: 'POST',
          headers,
          rejectUnauthorized: false,
          agent,
        }, onResponse),
        (req, fail, isSettled) => {
          const verifyAndSend = (socket: TLSSocket): void => {
            if (isSettled())
              return;
            if (verifiedSockets.has(socket)) {
              req.end(opts.body);
              return;
            }
            const cert = socket.getPeerCertificate();
            const fingerprint = cert.raw && cert.raw.length > 0
              ? createHash('sha256').update(cert.raw).digest('hex')
              : null;
            const result = evaluatePin(pinnedFingerprint, fingerprint);

            // Never write the CSRF header before the peer certificate is pinned.
            if (result.status === 'learned' || result.status === 'match') {
              pinnedFingerprint = result.pin;
              verifiedSockets.add(socket);
              req.end(opts.body);
              return;
            }

            if (result.status === 'mismatch' && !warnedMismatch) {
              warnedMismatch = true;
              console.warn(`[antigravity] Hub TLS certificate changed on ${opts.host}:${opts.port}; refusing the connection`);
            }
            fail(new HubCertError(opts.host, opts.port));
            req.destroy();
          };

          req.on('socket', (socket) => {
            if (!(socket instanceof TLSSocket)) {
              fail(new HubCertError(opts.host, opts.port));
              req.destroy();
              return;
            }
            if (verifiedSockets.has(socket) || !socket.connecting) {
              verifyAndSend(socket);
              return;
            }
            socket.once('secureConnect', () => {
              verifyAndSend(socket);
            });
          });
        },
      );
    },
  };
}

/**
 * Production transport over loopback `node:http` for Antigravity Hub 2.43+,
 * which sets `httpsPort: 0` and serves Connect HTTP+JSON on `httpPort`.
 * Enforces the same `127.0.0.1`-only, no-redirect, timeout, and maxBytes bounds.
 */
export function createHttpTransport(): HubTransport {
  const agent = new HttpAgent({
    keepAlive: true,
    keepAliveMsecs: 1_000,
    maxSockets: 4,
  });

  return {
    close() {
      agent.destroy();
    },
    request(opts) {
      return runLoopbackRequest(
        opts,
        'http',
        (headers, onResponse) => httpRequest({
          host: opts.host,
          port: opts.port,
          path: opts.path,
          method: 'POST',
          headers,
          agent,
        }, onResponse),
        (req) => {
          req.end(opts.body);
        },
      );
    },
  };
}

/**
 * Production Hub transport supporting both legacy self-signed HTTPS (`httpsPort > 0`)
 * and Hub 2.43+ loopback HTTP (`httpsPort === 0`). Lazily initializes each underlying
 * transport and closes both on teardown.
 */
export function createHubTransport(): HubTransport {
  let httpsTransport: HubTransport | null = null;
  let httpTransport: HubTransport | null = null;

  return {
    close() {
      httpsTransport?.close?.();
      httpTransport?.close?.();
    },
    request(opts) {
      if (opts.scheme === 'http') {
        httpTransport ??= createHttpTransport();
        return httpTransport.request(opts);
      }
      httpsTransport ??= createHttpsTransport();
      return httpsTransport.request(opts);
    },
  };
}
