import type { GrokBuildClient } from './client.js';
import type { ProtoField } from './proto.js';
import {
  allFields,
  decodeProtoFields,
  decodeProtoFieldsStrict,
  decodeUtf8,
  firstField,
  readBytes,
  readString,
  readVarintNumber,
} from './proto.js';

/** Default maximum number of immutable blobs retained in memory. */
export const DEFAULT_BLOB_CACHE_MAX_ENTRIES = 4096;
/** Default maximum aggregate byte size of cached immutable blobs (32 MiB). */
export const DEFAULT_BLOB_CACHE_MAX_BYTES = 32 * 1024 * 1024;
/**
 * Default maximum number of blob IDs requested per `GetSessionBlobs` call.
 * Empirically enforced by `grok-agents` (HTTP 400 `invalid_argument` above 64).
 */
export const DEFAULT_BLOB_BATCH_SIZE = 64;

export type BlobDegradation = 'missing' | 'oversize';
export type DecodedAgentMode = 'AGENT' | 'ASK' | 'PLAN' | 'DEBUG';
export type DecodedTodoStatus = 'pending' | 'in_progress' | 'completed' | 'cancelled';
export type DecodedToolStatus = 'loading' | 'completed' | 'error' | 'cancelled';

export interface DecodedTodoItem {
  id: string;
  content: string;
  status: DecodedTodoStatus;
}

export interface DecodedPlanData {
  name?: string;
  overview?: string;
  plan: string;
  planUri?: string;
  todos?: DecodedTodoItem[];
}

export interface DecodedToolCall {
  toolCallId: string;
  toolName: string;
  status: DecodedToolStatus;
  action: string;
  details: string;
  summaryText?: string;
  filename?: string;
  additions?: number;
  deletions?: number;
  diffString?: string;
  plan?: DecodedPlanData;
  todos?: DecodedTodoItem[];
  startedAtMs?: number;
  completedAtMs?: number;
}

export interface DecodedUserMessage {
  text: string;
  messageId: string;
  mode?: DecodedAgentMode;
  textBlobId?: string;
  startedAtMs?: number;
  degraded?: BlobDegradation;
}

export interface DecodedAssistantStep {
  kind: 'assistant';
  text: string;
  startedAtMs?: number;
  completedAtMs?: number;
  degraded?: BlobDegradation;
}

export interface DecodedThinkingStep {
  kind: 'thinking';
  text: string;
  durationMs?: number;
  startedAtMs?: number;
  completedAtMs?: number;
}

export interface DecodedToolStep {
  kind: 'tool';
  toolCall: DecodedToolCall;
  degraded?: BlobDegradation;
}

export type DecodedStep = DecodedAssistantStep | DecodedThinkingStep | DecodedToolStep;

export interface DecodedAgentTurnStructure {
  kind: 'agent';
  userMessageBlobId?: string;
  stepBlobIds: string[];
  routedModelDisplayName?: string;
  userMessageId?: string;
}

export interface DecodedShellTurnStructure {
  kind: 'shell';
  shellCommandBlobId?: string;
  shellOutputBlobId?: string;
}

export type DecodedTurnStructure = DecodedAgentTurnStructure | DecodedShellTurnStructure;

export interface DecodedAgentTurn {
  kind: 'agent';
  blobId: string;
  userMessage: DecodedUserMessage | null;
  userMessageId?: string;
  routedModelDisplayName?: string;
  steps: DecodedStep[];
  degraded?: BlobDegradation;
}

export interface DecodedShellTurn {
  kind: 'shell';
  blobId: string;
  command: string;
  output: string;
  exitCode?: number;
  degraded?: BlobDegradation;
}

export type DecodedTurn = DecodedAgentTurn | DecodedShellTurn;

export type GrokBuildBlobFetcher = Pick<GrokBuildClient, 'getSessionBlobs'>;

export interface GrokBuildBlobStoreOptions {
  maxEntries?: number;
  maxBytes?: number;
  batchSize?: number;
}

export interface LoadTurnsOptions {
  signal?: AbortSignal;
  maxResponseBytes?: number;
}

// Non-tool metadata fields on agent.v1.ToolCall:
// 54 hook_additional_contexts, 57 tool_call_id, 59 started_at_ms, 60 completed_at_ms.
const TOOL_COMMON_FIELDS = new Set([54, 57, 59, 60]);

function bytesToBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
}

function base64ToBytes(b64: string): Uint8Array {
  // Copy into a tight standalone ArrayBuffer so cached blobs never pin Node's 8 KiB Buffer slabs.
  return new Uint8Array(Buffer.from(b64, 'base64'));
}

function subFields(fields: readonly ProtoField[], fieldNumber: number): ProtoField[] | undefined {
  const raw = readBytes(firstField(fields, fieldNumber));
  return raw !== undefined ? decodeProtoFields(raw) : undefined;
}

function strField(fields: readonly ProtoField[], fieldNumber: number): string | undefined {
  return readString(firstField(fields, fieldNumber));
}

function numField(fields: readonly ProtoField[], fieldNumber: number): number | undefined {
  return readVarintNumber(firstField(fields, fieldNumber));
}

function isReadableText(text: string): boolean {
  if (text.length === 0)
    return false;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (
      (code < 0x20 && code !== 0x09 && code !== 0x0A && code !== 0x0D)
      || code === 0x7F
      || code === 0xFFFD
    ) {
      return false;
    }
  }
  return true;
}

function hasBinaryControlBytes(bytes: Uint8Array): boolean {
  for (let i = 0; i < bytes.byteLength; i++) {
    const b = bytes[i];
    if ((b < 0x20 && b !== 0x09 && b !== 0x0A && b !== 0x0D) || b === 0x7F)
      return true;
  }
  return false;
}

function readCleanString(field: ProtoField | undefined): string | undefined {
  if (!field || field.wireType !== 2 || !field.bytes || hasBinaryControlBytes(field.bytes))
    return undefined;
  const raw = readString(field);
  if (!raw || !isReadableText(raw))
    return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** Read the first clean readable string strictly from `preferredFields` without scanning unrelated fields. */
function readableField(
  fields: readonly ProtoField[] | undefined,
  preferredFields: readonly number[],
): string | undefined {
  if (!fields || fields.length === 0)
    return undefined;
  for (const fieldNum of preferredFields) {
    const val = readCleanString(firstField(fields, fieldNum));
    if (val)
      return val;
  }
  return undefined;
}

function firstReadableString(
  fields: readonly ProtoField[] | undefined,
  preferredFields: readonly number[] = [],
): string | undefined {
  if (!fields || fields.length === 0)
    return undefined;
  const preferred = readableField(fields, preferredFields);
  if (preferred)
    return preferred;
  for (const f of fields) {
    const val = readCleanString(f);
    if (val)
      return val;
  }
  return undefined;
}

function combineOutput(stdout?: string, stderr?: string, interleaved?: string): string {
  if (interleaved && interleaved.length > 0)
    return interleaved;
  if (stdout && stderr)
    return stdout.endsWith('\n') ? `${stdout}${stderr}` : `${stdout}\n${stderr}`;
  return stdout || stderr || '';
}

function firstLine(text: string | undefined): string | undefined {
  if (!text)
    return undefined;
  const line = text.split(/\r?\n/, 1)[0]?.trim();
  return line && line.length > 0 ? line : undefined;
}

/** Decode an `agent.v1.ShellCommand` proto3 blob (`1 command`). */
export function decodeShellCommandBlob(bytes: Uint8Array): string {
  if (bytes.byteLength === 0)
    return '';
  const fields = decodeProtoFields(bytes);
  return strField(fields, 1) ?? '';
}

/** Decode an `agent.v1.ShellOutput` proto3 blob (`1 stdout`, `2 stderr`, `3 exit_code`). */
export function decodeShellOutputBlob(bytes: Uint8Array): { output: string; exitCode?: number } {
  if (bytes.byteLength === 0)
    return { output: '' };
  const fields = decodeProtoFields(bytes);
  const output = combineOutput(strField(fields, 1), strField(fields, 2));
  const exitCode = numField(fields, 3);
  return {
    output,
    ...(exitCode !== undefined ? { exitCode } : {}),
  };
}

/** Decode a `ConversationTurnStructure` proto3 blob into its content-addressed blob references. */
export function decodeTurnBlob(bytes: Uint8Array): DecodedTurnStructure | null {
  if (bytes.byteLength === 0)
    return null;
  const fields = decodeProtoFields(bytes);

  const agentTurn = subFields(fields, 1);
  if (agentTurn !== undefined) {
    const userMsgBytes = readBytes(firstField(agentTurn, 1));
    const userMessageBlobId = userMsgBytes && userMsgBytes.byteLength > 0
      ? bytesToBase64(userMsgBytes)
      : undefined;

    const stepBlobIds: string[] = [];
    for (const f of allFields(agentTurn, 2)) {
      const b = readBytes(f);
      if (b && b.byteLength > 0)
        stepBlobIds.push(bytesToBase64(b));
    }

    const routedModelDisplayName = strField(agentTurn, 7) || undefined;
    const userMessageId = strField(agentTurn, 10) || undefined;

    return {
      kind: 'agent',
      ...(userMessageBlobId ? { userMessageBlobId } : {}),
      stepBlobIds,
      ...(routedModelDisplayName ? { routedModelDisplayName } : {}),
      ...(userMessageId ? { userMessageId } : {}),
    };
  }

  const shellTurn = subFields(fields, 2);
  if (shellTurn !== undefined) {
    const cmdBytes = readBytes(firstField(shellTurn, 1));
    const shellCommandBlobId = cmdBytes && cmdBytes.byteLength > 0
      ? bytesToBase64(cmdBytes)
      : undefined;
    const outBytes = readBytes(firstField(shellTurn, 2));
    const shellOutputBlobId = outBytes && outBytes.byteLength > 0
      ? bytesToBase64(outBytes)
      : undefined;

    return {
      kind: 'shell',
      ...(shellCommandBlobId ? { shellCommandBlobId } : {}),
      ...(shellOutputBlobId ? { shellOutputBlobId } : {}),
    };
  }

  return null;
}

function decodeAgentMode(raw: number | undefined): DecodedAgentMode | undefined {
  switch (raw) {
    case 1:
      return 'AGENT';
    case 2:
      return 'ASK';
    case 3:
      return 'PLAN';
    case 4:
      return 'DEBUG';
    default:
      return undefined;
  }
}

/** Decode a `UserMessage` proto3 blob. */
export function decodeUserMessageBlob(bytes: Uint8Array): DecodedUserMessage {
  const fields = decodeProtoFields(bytes);
  const text = strField(fields, 1) ?? '';
  const messageId = strField(fields, 2) ?? '';
  const mode = decodeAgentMode(numField(fields, 4));
  const textBlobBytes = readBytes(firstField(fields, 18));
  const textBlobId = textBlobBytes && textBlobBytes.byteLength > 0
    ? bytesToBase64(textBlobBytes)
    : undefined;
  const startedAtMs = numField(fields, 25);

  return {
    text,
    messageId,
    ...(mode ? { mode } : {}),
    ...(textBlobId ? { textBlobId } : {}),
    ...(startedAtMs !== undefined ? { startedAtMs } : {}),
  };
}

function decodeTodoStatus(raw: number | undefined): DecodedTodoStatus {
  switch (raw) {
    case 2:
      return 'in_progress';
    case 3:
      return 'completed';
    case 4:
      return 'cancelled';
    default:
      return 'pending';
  }
}

function decodeTodoItems(fields: readonly ProtoField[] | undefined, fieldNumber: number): DecodedTodoItem[] {
  if (!fields)
    return [];
  const items: DecodedTodoItem[] = [];
  for (const f of allFields(fields, fieldNumber)) {
    const raw = readBytes(f);
    if (!raw)
      continue;
    const itemFields = decodeProtoFields(raw);
    const id = strField(itemFields, 1) ?? '';
    const content = strField(itemFields, 2) ?? '';
    const status = decodeTodoStatus(numField(itemFields, 3));
    if (content.length > 0 || id.length > 0)
      items.push({ id, content, status });
  }
  return items;
}

interface CommonToolMeta {
  toolCallId: string;
  startedAtMs?: number;
  completedAtMs?: number;
}

function withMeta(
  meta: CommonToolMeta,
  call: Omit<DecodedToolCall, 'toolCallId' | 'startedAtMs' | 'completedAtMs'>,
): DecodedToolCall {
  return {
    toolCallId: meta.toolCallId,
    ...call,
    ...(meta.startedAtMs !== undefined ? { startedAtMs: meta.startedAtMs } : {}),
    ...(meta.completedAtMs !== undefined ? { completedAtMs: meta.completedAtMs } : {}),
  };
}

interface StandardErrorResultOptions {
  errorField?: number;
  errorTextFields?: readonly number[];
  rejectedField?: number;
  rejectedTextFields?: readonly number[];
  timeoutField?: number;
  timeoutTextFields?: readonly number[];
  permDeniedField?: number;
  permDeniedTextFields?: readonly number[];
}

function extractResultText(
  sub: readonly ProtoField[],
  explicitFields: readonly number[] | undefined,
  fallback: string,
): string {
  if (explicitFields)
    return readableField(sub, explicitFields) ?? fallback;
  return firstReadableString(sub, [1, 2, 3]) ?? fallback;
}

function decodeStandardErrorResult(
  resultFields: readonly ProtoField[] | undefined,
  opts?: StandardErrorResultOptions,
): { status: DecodedToolStatus; errorText?: string } {
  if (!resultFields)
    return { status: 'completed' };

  const rejectedField = opts?.rejectedField;
  if (rejectedField !== undefined) {
    const rej = subFields(resultFields, rejectedField);
    if (rej !== undefined) {
      return {
        status: 'cancelled',
        errorText: extractResultText(rej, opts?.rejectedTextFields ?? [3, 2, 1], 'Rejected'),
      };
    }
  }

  const timeoutField = opts?.timeoutField;
  if (timeoutField !== undefined) {
    const to = subFields(resultFields, timeoutField);
    if (to !== undefined) {
      return {
        status: 'error',
        errorText: extractResultText(to, opts?.timeoutTextFields, 'Timed out'),
      };
    }
  }

  const permDeniedField = opts?.permDeniedField;
  if (permDeniedField !== undefined) {
    const perm = subFields(resultFields, permDeniedField);
    if (perm !== undefined) {
      return {
        status: 'error',
        errorText: extractResultText(perm, opts?.permDeniedTextFields, 'Permission denied'),
      };
    }
  }

  const errorField = opts?.errorField ?? 2;
  const err = subFields(resultFields, errorField);
  if (err !== undefined) {
    return {
      status: 'error',
      errorText: extractResultText(err, opts?.errorTextFields, 'Error'),
    };
  }

  return { status: 'completed' };
}

function appendDetail(base: string, extra?: string): string {
  if (!extra)
    return base;
  if (!base)
    return extra;
  return `${base}\n${extra}`;
}

function decodeShellToolCall(payload: readonly ProtoField[], meta: CommonToolMeta): DecodedToolCall {
  const args = subFields(payload, 1);
  const result = subFields(payload, 2);
  const topDescription = strField(payload, 3);

  let command = (args ? strField(args, 1) : undefined) ?? '';
  const description = (args ? strField(args, 15) : undefined) || topDescription;

  let status: DecodedToolStatus = 'completed';
  let action = 'Run command';
  let output = '';

  if (result) {
    const success = subFields(result, 1);
    const failure = subFields(result, 2);
    const timeout = subFields(result, 3);
    const rejected = subFields(result, 4);
    const spawnErr = subFields(result, 5);
    const permDenied = subFields(result, 7);

    if (success !== undefined) {
      if (!command)
        command = strField(success, 1) ?? '';
      const exitCode = numField(success, 3);
      if (exitCode !== undefined && exitCode !== 0)
        action = `Run command (exit ${exitCode})`;
      // ShellSuccess: 5 stdout, 6 stderr, 9 shell_id (varint), 10 interleaved_output.
      output = combineOutput(strField(success, 5), strField(success, 6), strField(success, 10));
    }
    else if (failure !== undefined) {
      status = 'error';
      const exitCode = numField(failure, 3);
      action = exitCode !== undefined ? `Run command (exit ${exitCode})` : 'Run command (failed)';
      // ShellFailure: 5 stdout, 6 stderr, 9 interleaved_output.
      output = combineOutput(strField(failure, 5), strField(failure, 6), strField(failure, 9));
    }
    else if (timeout !== undefined) {
      status = 'error';
      const timeoutMs = numField(timeout, 3);
      action = timeoutMs !== undefined ? `Run command (timed out after ${timeoutMs}ms)` : 'Run command (timed out)';
      output = combineOutput(strField(timeout, 5), strField(timeout, 6), strField(timeout, 9));
    }
    else if (rejected !== undefined) {
      status = 'cancelled';
      action = 'Run command (rejected)';
      // ShellRejected: 1 command | 2 working_directory | 3 reason.
      output = readableField(rejected, [3]) ?? 'Rejected';
    }
    else if (spawnErr !== undefined) {
      status = 'error';
      action = 'Run command (spawn error)';
      // ShellSpawnError: 1 command | 2 working_directory | 3 error.
      output = readableField(spawnErr, [3]) ?? 'Spawn error';
    }
    else if (permDenied !== undefined) {
      status = 'error';
      action = 'Run command (permission denied)';
      // ShellPermissionDenied: 1 command | 2 working_directory | 3 error.
      output = readableField(permDenied, [3]) ?? 'Permission denied';
    }
  }

  const trimmedOutput = output.trim();
  const details = command && trimmedOutput
    ? `$ ${command}\n\n${trimmedOutput}`
    : command
      ? `$ ${command}`
      : trimmedOutput || description || '';
  const summaryText = firstLine(command) ?? firstLine(description);

  return withMeta(meta, {
    toolName: 'shell',
    status,
    action,
    details,
    ...(summaryText ? { summaryText } : {}),
  });
}

function decodeEditToolCall(payload: readonly ProtoField[], meta: CommonToolMeta): DecodedToolCall {
  const args = subFields(payload, 1);
  const result = subFields(payload, 2);

  let path = (args ? strField(args, 1) : undefined) ?? '';
  let status: DecodedToolStatus = 'completed';
  let additions: number | undefined;
  let deletions: number | undefined;
  let diffString: string | undefined;
  let note: string | undefined;

  if (result) {
    const success = subFields(result, 1);
    const notFound = subFields(result, 2);
    const readDenied = subFields(result, 3);
    const writeDenied = subFields(result, 4);
    const rejected = subFields(result, 6);
    const err = subFields(result, 7);

    if (success !== undefined) {
      if (!path)
        path = strField(success, 1) ?? '';
      additions = numField(success, 3);
      deletions = numField(success, 4);
      diffString = strField(success, 5) || undefined;
      note = strField(success, 8) || undefined;
    }
    else if (notFound !== undefined) {
      status = 'error';
      // EditFileNotFound only carries 1 path; avoid duplicating path in details.
      note = 'File not found';
    }
    else if (readDenied !== undefined) {
      status = 'error';
      // EditReadPermissionDenied only carries 1 path; avoid duplicating path in details.
      note = 'Read permission denied';
    }
    else if (writeDenied !== undefined) {
      status = 'error';
      // EditWritePermissionDenied: 1 path | 2 error.
      note = readableField(writeDenied, [2]) ?? 'Write permission denied';
    }
    else if (rejected !== undefined) {
      status = 'cancelled';
      // EditRejected: 1 path | 2 reason.
      note = readableField(rejected, [2]) ?? 'Rejected';
    }
    else if (err !== undefined) {
      status = 'error';
      // EditError: 1 path | 2 error.
      note = readableField(err, [2]) ?? 'Edit failed';
    }
  }

  return withMeta(meta, {
    toolName: 'edit',
    status,
    action: 'Edit',
    details: appendDetail(path, note),
    ...(path ? { filename: path } : {}),
    ...(additions !== undefined ? { additions } : {}),
    ...(deletions !== undefined ? { deletions } : {}),
    ...(diffString ? { diffString } : {}),
  });
}

function decodeReadToolCall(payload: readonly ProtoField[], meta: CommonToolMeta): DecodedToolCall {
  const args = subFields(payload, 1);
  const result = subFields(payload, 2);

  const path = (args ? strField(args, 1) : undefined) ?? '';
  const offset = args ? numField(args, 2) : undefined;
  const limit = args ? numField(args, 3) : undefined;
  const { status, errorText } = decodeStandardErrorResult(result, { errorField: 2 });

  const rangeSuffix = offset !== undefined && limit !== undefined
    ? ` (offset ${offset}, limit ${limit})`
    : offset !== undefined
      ? ` (offset ${offset})`
      : '';
  const baseDetails = path ? `${path}${rangeSuffix}` : '';

  return withMeta(meta, {
    toolName: 'read',
    status,
    action: 'Read',
    details: appendDetail(baseDetails, errorText),
    ...(path ? { filename: path } : {}),
  });
}

function decodeDeleteToolCall(payload: readonly ProtoField[], meta: CommonToolMeta): DecodedToolCall {
  const args = subFields(payload, 1);
  const result = subFields(payload, 2);
  const path = (args ? strField(args, 1) : undefined) ?? '';

  // DeleteResult: 1 success | 2 file_not_found | 3 not_file | 4 permission_denied | 5 file_busy | 6 rejected | 7 error.
  let status: DecodedToolStatus = 'completed';
  let errorText: string | undefined;
  if (result && firstField(result, 1) === undefined && result.length > 0) {
    const fileNotFound = subFields(result, 2);
    const notFile = subFields(result, 3);
    const permDenied = subFields(result, 4);
    const fileBusy = subFields(result, 5);
    const rejected = subFields(result, 6);
    const err = subFields(result, 7);

    if (rejected !== undefined) {
      status = 'cancelled';
      errorText = readableField(rejected, [2]) ?? 'Rejected';
    }
    else if (fileNotFound !== undefined) {
      status = 'error';
      errorText = 'File not found';
    }
    else if (notFile !== undefined) {
      status = 'error';
      errorText = 'Not a file';
    }
    else if (permDenied !== undefined) {
      status = 'error';
      errorText = readableField(permDenied, [2]) ?? 'Permission denied';
    }
    else if (fileBusy !== undefined) {
      status = 'error';
      errorText = 'File busy';
    }
    else if (err !== undefined) {
      status = 'error';
      errorText = readableField(err, [2]) ?? 'Delete failed';
    }
    else {
      status = 'error';
      const firstErrSub = result.find(f => f.wireType === 2 && f.bytes !== undefined);
      errorText = firstErrSub?.bytes
        ? (readableField(decodeProtoFields(firstErrSub.bytes), [2]) ?? 'Delete failed')
        : 'Delete failed';
    }
  }

  return withMeta(meta, {
    toolName: 'delete',
    status,
    action: 'Delete',
    details: appendDetail(path, errorText),
    ...(path ? { filename: path } : {}),
  });
}

function decodeGlobToolCall(payload: readonly ProtoField[], meta: CommonToolMeta): DecodedToolCall {
  const args = subFields(payload, 1);
  const result = subFields(payload, 2);
  const targetDir = (args ? strField(args, 1) : undefined) ?? '';
  const pattern = (args ? strField(args, 2) : undefined) ?? '';
  const { status, errorText } = decodeStandardErrorResult(result, { errorField: 2 });

  const base = pattern && targetDir
    ? `${pattern} in ${targetDir}`
    : pattern || targetDir;

  return withMeta(meta, {
    toolName: 'glob',
    status,
    action: 'Glob',
    details: appendDetail(base, errorText),
    ...(targetDir ? { filename: targetDir } : {}),
    ...(pattern ? { summaryText: pattern } : {}),
  });
}

function decodeGrepToolCall(payload: readonly ProtoField[], meta: CommonToolMeta): DecodedToolCall {
  const args = subFields(payload, 1);
  const result = subFields(payload, 2);
  const pattern = (args ? strField(args, 1) : undefined) ?? '';
  const path = (args ? strField(args, 2) : undefined) ?? '';
  const glob = (args ? strField(args, 3) : undefined) ?? '';
  const { status, errorText } = decodeStandardErrorResult(result, { errorField: 2 });

  const parts: string[] = [];
  if (pattern)
    parts.push(pattern);
  if (path)
    parts.push(`in ${path}`);
  if (glob)
    parts.push(`(${glob})`);

  return withMeta(meta, {
    toolName: 'grep',
    status,
    action: 'Grep',
    details: appendDetail(parts.join(' '), errorText),
    ...(path ? { filename: path } : {}),
    ...(pattern ? { summaryText: pattern } : {}),
  });
}

function decodeLsToolCall(payload: readonly ProtoField[], meta: CommonToolMeta): DecodedToolCall {
  const args = subFields(payload, 1);
  const result = subFields(payload, 2);
  const path = (args ? strField(args, 1) : undefined) ?? '';
  // LsError: 1 path | 2 error; LsRejected: 1 path | 2 reason.
  const { status, errorText } = decodeStandardErrorResult(result, {
    errorField: 2,
    errorTextFields: [2],
    rejectedField: 3,
    rejectedTextFields: [2],
    timeoutField: 4,
    timeoutTextFields: [2],
  });

  return withMeta(meta, {
    toolName: 'ls',
    status,
    action: 'List directory',
    details: appendDetail(path, errorText),
    ...(path ? { filename: path } : {}),
  });
}

function decodeMcpToolCall(payload: readonly ProtoField[], meta: CommonToolMeta): DecodedToolCall {
  const args = subFields(payload, 1);
  const result = subFields(payload, 2);
  const description = strField(payload, 3);

  const name = args ? strField(args, 1) : undefined;
  const providerId = args ? strField(args, 4) : undefined;
  const toolName = args ? strField(args, 5) : undefined;
  const serverId = args ? strField(args, 9) : undefined;

  const server = serverId || providerId;
  const tool = toolName || name;
  const display = server && tool ? `${server}/${tool}` : (tool || server || '');
  const { status, errorText } = decodeStandardErrorResult(result, {
    errorField: 2,
    rejectedField: 3,
    permDeniedField: 4,
  });

  const detailParts = [display, description, errorText].filter((s): s is string => Boolean(s));
  const summaryText = display || firstLine(description);

  return withMeta(meta, {
    toolName: 'mcp',
    status,
    action: 'MCP',
    details: detailParts.join('\n'),
    ...(summaryText ? { summaryText } : {}),
  });
}

function decodeCreatePlanToolCall(payload: readonly ProtoField[], meta: CommonToolMeta): DecodedToolCall {
  const args = subFields(payload, 1);
  const result = subFields(payload, 2);

  const planText = (args ? strField(args, 1) : undefined) ?? '';
  const todos = decodeTodoItems(args, 2);
  const overview = (args ? strField(args, 3) : undefined) || undefined;
  const name = (args ? strField(args, 4) : undefined) || undefined;
  // CreatePlanResult: 1 success | 2 error | 3 plan_uri (string).
  const { status, errorText } = decodeStandardErrorResult(result, { errorField: 2 });
  const planUri = result ? (strField(result, 3) || undefined) : undefined;

  const plan: DecodedPlanData = {
    ...(name ? { name } : {}),
    ...(overview ? { overview } : {}),
    plan: planText,
    ...(planUri ? { planUri } : {}),
    ...(todos.length > 0 ? { todos } : {}),
  };

  return withMeta(meta, {
    toolName: 'create_plan',
    status,
    action: 'Create plan',
    details: appendDetail(overview || name || planText, errorText),
    plan,
    ...(todos.length > 0 ? { todos } : {}),
  });
}

function decodeUpdateTodosToolCall(payload: readonly ProtoField[], meta: CommonToolMeta): DecodedToolCall {
  const args = subFields(payload, 1);
  const result = subFields(payload, 2);
  const todos = decodeTodoItems(args, 1);
  const { status, errorText } = decodeStandardErrorResult(result, { errorField: 2 });

  const doneCount = todos.filter(t => t.status === 'completed').length;
  const summary = todos.length > 0 ? `${doneCount}/${todos.length} completed` : '';

  return withMeta(meta, {
    toolName: 'update_todos',
    status,
    action: 'Update todos',
    details: appendDetail(summary, errorText),
    todos,
  });
}

function decodeWebSearchToolCall(payload: readonly ProtoField[], meta: CommonToolMeta): DecodedToolCall {
  const args = subFields(payload, 1);
  const result = subFields(payload, 2);
  const query = (args ? strField(args, 1) : undefined) ?? '';
  const { status, errorText } = decodeStandardErrorResult(result, { errorField: 2, rejectedField: 3 });

  return withMeta(meta, {
    toolName: 'web_search',
    status,
    action: 'Web search',
    details: appendDetail(query, errorText),
    ...(query ? { summaryText: query } : {}),
  });
}

function decodeWebFetchToolCall(payload: readonly ProtoField[], meta: CommonToolMeta): DecodedToolCall {
  const args = subFields(payload, 1);
  const result = subFields(payload, 2);
  const url = (args ? strField(args, 1) : undefined) ?? '';
  // FetchError / WebFetchError: 1 url | 2 error; WebFetchRejected: 1 reason.
  const { status, errorText } = decodeStandardErrorResult(result, {
    errorField: 2,
    errorTextFields: [2],
    rejectedField: 3,
    rejectedTextFields: [1],
  });

  return withMeta(meta, {
    toolName: 'web_fetch',
    status,
    action: 'Web fetch',
    details: appendDetail(url, errorText),
    ...(url ? { summaryText: url } : {}),
  });
}

const SUBAGENT_TYPE_NAMES: Record<number, string> = {
  2: 'computer_use',
  4: 'explore',
  5: 'media_review',
  6: 'bash',
  7: 'browser_use',
  8: 'shell',
  9: 'vm_setup_helper',
  10: 'debug',
  11: 'cursor_guide',
  12: 'watch_video',
  13: 'computer_use_v2',
};

/**
 * Decode `agent.v1.SubagentType` oneof submessage (`1 unspecified`, `2 computer_use`,
 * `3 custom { 1 name }`, `4 explore`, ..., `13 computer_use_v2`), falling back to plain
 * readable UTF-8 only when the bytes are not a valid SubagentType submessage.
 */
function decodeSubagentType(bytes: Uint8Array | undefined): string | undefined {
  if (!bytes || bytes.byteLength === 0)
    return undefined;
  const sub = decodeProtoFieldsStrict(bytes);
  if (sub && sub.length > 0) {
    for (const f of sub) {
      if (f.wireType !== 2 || !f.bytes)
        continue;
      if (f.field === 1)
        return undefined;
      if (f.field === 3) {
        const customFields = decodeProtoFields(f.bytes);
        return readCleanString(firstField(customFields, 1)) ?? 'custom';
      }
      if (f.field in SUBAGENT_TYPE_NAMES)
        return SUBAGENT_TYPE_NAMES[f.field];
    }
  }
  if (!hasBinaryControlBytes(bytes)) {
    const plain = decodeUtf8(bytes);
    if (isReadableText(plain)) {
      const trimmed = plain.trim();
      if (trimmed.length > 0)
        return trimmed;
    }
  }
  return undefined;
}

function decodeTaskToolCall(payload: readonly ProtoField[], meta: CommonToolMeta): DecodedToolCall {
  const args = subFields(payload, 1);
  const result = subFields(payload, 2);

  const description = (args ? strField(args, 1) : undefined) ?? '';
  const prompt = (args ? strField(args, 2) : undefined) ?? '';
  const subagentType = decodeSubagentType(args ? readBytes(firstField(args, 3)) : undefined);

  // TaskResult: 1 success | 2 error (TaskError: 1 error).
  let status: DecodedToolStatus = 'completed';
  let errorText: string | undefined;
  if (result) {
    const err = subFields(result, 2);
    if (err !== undefined) {
      status = 'error';
      errorText = readableField(err, [1, 2]) ?? 'Task failed';
    }
  }

  const base = [description, prompt].filter(Boolean).join('\n\n');
  const summaryText = firstLine(description) ?? subagentType;

  return withMeta(meta, {
    toolName: 'task',
    status,
    action: subagentType ? `Task (${subagentType})` : 'Task',
    details: appendDetail(base, errorText),
    ...(summaryText ? { summaryText } : {}),
  });
}

function decodeAskQuestionToolCall(payload: readonly ProtoField[], meta: CommonToolMeta): DecodedToolCall {
  const args = subFields(payload, 1);
  const result = subFields(payload, 2);
  const title = (args ? strField(args, 1) : undefined) ?? '';

  let fallbackPrompt = '';
  if (!title && args) {
    const firstQ = subFields(args, 2);
    fallbackPrompt = firstReadableString(firstQ, [2, 1]) ?? '';
  }

  // Result oneof: 1 success, 2 error, 3 rejected, 4 async
  const { status, errorText } = decodeStandardErrorResult(result, {
    errorField: 2,
    rejectedField: 3,
  });

  return withMeta(meta, {
    toolName: 'ask_question',
    status,
    action: 'Ask question',
    details: appendDetail(title || fallbackPrompt, errorText),
  });
}

function decodeSwitchModeToolCall(payload: readonly ProtoField[], meta: CommonToolMeta): DecodedToolCall {
  const args = subFields(payload, 1);
  const result = subFields(payload, 2);
  const target = firstReadableString(args, [1, 2]) ?? '';
  const { status, errorText } = decodeStandardErrorResult(result, { errorField: 2, rejectedField: 3 });

  return withMeta(meta, {
    toolName: 'switch_mode',
    status,
    action: 'Switch mode',
    details: appendDetail(target, errorText),
  });
}

function decodeGenericToolCall(
  fieldNumber: number,
  payload: readonly ProtoField[],
  meta: CommonToolMeta,
): DecodedToolCall {
  const description = readCleanString(firstField(payload, 3));
  const args = subFields(payload, 1);
  const summary = description
    ?? firstReadableString(args, [1, 2])
    ?? `tool #${fieldNumber}`;

  return withMeta(meta, {
    toolName: 'tool',
    status: 'completed',
    action: 'Tool',
    details: summary,
  });
}

function decodeKnownToolCall(
  fieldNumber: number,
  payload: readonly ProtoField[],
  meta: CommonToolMeta,
): DecodedToolCall | null {
  switch (fieldNumber) {
    case 1:
      return decodeShellToolCall(payload, meta);
    case 3:
      return decodeDeleteToolCall(payload, meta);
    case 4:
      return decodeGlobToolCall(payload, meta);
    case 5:
      return decodeGrepToolCall(payload, meta);
    case 8:
      return decodeReadToolCall(payload, meta);
    case 9:
      return decodeUpdateTodosToolCall(payload, meta);
    case 12:
      return decodeEditToolCall(payload, meta);
    case 13:
      return decodeLsToolCall(payload, meta);
    case 15:
      return decodeMcpToolCall(payload, meta);
    case 17:
      return decodeCreatePlanToolCall(payload, meta);
    case 18:
      return decodeWebSearchToolCall(payload, meta);
    case 19:
      return decodeTaskToolCall(payload, meta);
    case 23:
      return decodeAskQuestionToolCall(payload, meta);
    case 24:
    case 37:
      return decodeWebFetchToolCall(payload, meta);
    case 25:
      return decodeSwitchModeToolCall(payload, meta);
    default:
      return null;
  }
}

function decodeToolCall(toolCallFields: readonly ProtoField[]): DecodedToolCall {
  const meta: CommonToolMeta = {
    toolCallId: strField(toolCallFields, 57) ?? '',
    startedAtMs: numField(toolCallFields, 59),
    completedAtMs: numField(toolCallFields, 60),
  };

  let fallbackField: { field: number; bytes: Uint8Array } | undefined;

  // Always prefer any known tool oneof field over unknown wireType-2 metadata fields.
  for (const f of toolCallFields) {
    if (TOOL_COMMON_FIELDS.has(f.field) || f.wireType !== 2 || !f.bytes)
      continue;
    const decoded = decodeKnownToolCall(f.field, decodeProtoFields(f.bytes), meta);
    if (decoded)
      return decoded;
    fallbackField ??= { field: f.field, bytes: f.bytes };
  }

  if (fallbackField)
    return decodeGenericToolCall(fallbackField.field, decodeProtoFields(fallbackField.bytes), meta);

  return withMeta(meta, {
    toolName: 'tool',
    status: 'completed',
    action: 'Tool',
    details: '',
  });
}

/** Decode a `ConversationStep` proto3 blob into an assistant, thinking, or tool step. */
export function decodeStepBlob(bytes: Uint8Array): DecodedStep | null {
  if (bytes.byteLength === 0)
    return null;
  const fields = decodeProtoFields(bytes);

  const assistant = subFields(fields, 1);
  if (assistant !== undefined) {
    const text = strField(assistant, 1) ?? '';
    const startedAtMs = numField(assistant, 2);
    const completedAtMs = numField(assistant, 3);
    return {
      kind: 'assistant',
      text,
      ...(startedAtMs !== undefined ? { startedAtMs } : {}),
      ...(completedAtMs !== undefined ? { completedAtMs } : {}),
    };
  }

  const toolCall = subFields(fields, 2);
  if (toolCall !== undefined) {
    return {
      kind: 'tool',
      toolCall: decodeToolCall(toolCall),
    };
  }

  const thinking = subFields(fields, 3);
  if (thinking !== undefined) {
    const text = strField(thinking, 1) ?? '';
    const durationMs = numField(thinking, 2);
    const startedAtMs = numField(thinking, 3);
    const completedAtMs = numField(thinking, 4);
    return {
      kind: 'thinking',
      text,
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(startedAtMs !== undefined ? { startedAtMs } : {}),
      ...(completedAtMs !== undefined ? { completedAtMs } : {}),
    };
  }

  return null;
}

function degradedMessagePlaceholder(reason: BlobDegradation): string {
  return reason === 'oversize'
    ? '[Message omitted: content too large]'
    : '[Message unavailable]';
}

function degradedTurnPlaceholder(blobId: string, reason: BlobDegradation): DecodedAgentTurn {
  return {
    kind: 'agent',
    blobId,
    userMessage: null,
    steps: [{
      kind: 'assistant',
      text: reason === 'oversize' ? '[Turn omitted: content too large]' : '[Turn unavailable]',
      degraded: reason,
    }],
    degraded: reason,
  };
}

function degradedStepPlaceholder(stepBlobId: string, reason: BlobDegradation): DecodedToolStep {
  return {
    kind: 'tool',
    degraded: reason,
    toolCall: {
      toolCallId: `blob:${stepBlobId.slice(0, 12)}`,
      toolName: 'tool',
      status: 'error',
      action: reason === 'oversize' ? 'Oversize step' : 'Unavailable step',
      details: reason === 'oversize'
        ? 'Step content exceeded blob size limit'
        : 'Step blob unavailable',
    },
  };
}

interface FetchBlobsResult {
  found: Map<string, Uint8Array>;
  missing: Set<string>;
  oversize: Set<string>;
}

/**
 * Bounded LRU store for Grok Build's immutable SHA-256 content-addressed blobs,
 * plus batched multi-hop turn decoding (`ConversationTurnStructure` ->
 * `UserMessage` + `ConversationStep[]` -> optional `text_blob_id` indirection).
 */
export class GrokBuildBlobStore {
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly batchSize: number;
  private readonly cache = new Map<string, Uint8Array>();
  private totalBytes = 0;

  constructor(opts?: GrokBuildBlobStoreOptions) {
    this.maxEntries = opts?.maxEntries !== undefined && Number.isFinite(opts.maxEntries)
      ? Math.max(0, Math.floor(opts.maxEntries))
      : DEFAULT_BLOB_CACHE_MAX_ENTRIES;
    this.maxBytes = opts?.maxBytes !== undefined && Number.isFinite(opts.maxBytes)
      ? Math.max(0, Math.floor(opts.maxBytes))
      : DEFAULT_BLOB_CACHE_MAX_BYTES;
    this.batchSize = opts?.batchSize !== undefined && Number.isFinite(opts.batchSize)
      ? Math.max(1, Math.floor(opts.batchSize))
      : DEFAULT_BLOB_BATCH_SIZE;
  }

  clear(): void {
    this.cache.clear();
    this.totalBytes = 0;
  }

  private cacheGet(blobId: string): Uint8Array | undefined {
    const existing = this.cache.get(blobId);
    if (!existing)
      return undefined;
    // Promote to most-recently-used.
    this.cache.delete(blobId);
    this.cache.set(blobId, existing);
    return existing;
  }

  private cacheSet(blobId: string, bytes: Uint8Array): void {
    if (this.maxEntries <= 0 || this.maxBytes <= 0)
      return;
    if (bytes.byteLength > this.maxBytes)
      return;

    const prev = this.cache.get(blobId);
    if (prev) {
      this.totalBytes -= prev.byteLength;
      this.cache.delete(blobId);
    }

    this.cache.set(blobId, bytes);
    this.totalBytes += bytes.byteLength;

    while (this.cache.size > this.maxEntries || this.totalBytes > this.maxBytes) {
      const oldest = this.cache.keys().next();
      if (oldest.done)
        break;
      const evicted = this.cache.get(oldest.value);
      this.cache.delete(oldest.value);
      if (evicted)
        this.totalBytes -= evicted.byteLength;
    }
  }

  private async fetchBlobs(
    client: GrokBuildBlobFetcher,
    sessionId: string,
    blobIds: readonly string[],
    opts?: LoadTurnsOptions,
  ): Promise<FetchBlobsResult> {
    const found = new Map<string, Uint8Array>();
    const missing = new Set<string>();
    const oversize = new Set<string>();
    const pending: string[] = [];
    const seen = new Set<string>();

    for (const id of blobIds) {
      if (!id || seen.has(id))
        continue;
      seen.add(id);
      const cached = this.cacheGet(id);
      if (cached)
        found.set(id, cached);
      else
        pending.push(id);
    }

    while (pending.length > 0) {
      if (opts?.signal?.aborted) {
        throw opts.signal.reason instanceof Error
          ? opts.signal.reason
          : new Error('Blob load aborted');
      }

      const batch = pending.splice(0, this.batchSize);
      const batchSet = new Set(batch);
      const callOpts = {
        ...(opts?.signal ? { signal: opts.signal } : {}),
        ...(opts?.maxResponseBytes !== undefined ? { maxResponseBytes: opts.maxResponseBytes } : {}),
      };
      const res = await client.getSessionBlobs(
        sessionId,
        batch,
        Object.keys(callOpts).length > 0 ? callOpts : undefined,
      );

      const accounted = new Set<string>();
      let progressed = false;

      for (const item of res.blobs ?? []) {
        if (!item || typeof item.blobId !== 'string' || typeof item.data !== 'string')
          continue;
        const bytes = base64ToBytes(item.data);
        this.cacheSet(item.blobId, bytes);
        found.set(item.blobId, bytes);
        accounted.add(item.blobId);
        if (batchSet.has(item.blobId))
          progressed = true;
      }

      for (const id of res.missingBlobIds ?? []) {
        missing.add(id);
        accounted.add(id);
        if (batchSet.has(id))
          progressed = true;
      }

      for (const id of res.oversizeBlobIds ?? []) {
        oversize.add(id);
        accounted.add(id);
        if (batchSet.has(id))
          progressed = true;
      }

      const pendingSet = new Set(pending);
      const remainingSet = new Set<string>();
      const remaining: string[] = [];
      for (const id of res.remainingBlobIds ?? []) {
        if (batchSet.has(id) && !accounted.has(id) && !remainingSet.has(id)) {
          remainingSet.add(id);
          if (!pendingSet.has(id))
            remaining.push(id);
        }
      }

      if (remaining.length > 0) {
        if (progressed) {
          pending.unshift(...remaining);
        }
        else {
          // Guard against infinite loops if the daemon makes zero progress on a batch.
          for (const id of remaining)
            missing.add(id);
        }
      }

      // Any requested ID omitted from blobs/missing/oversize/remaining degrades as missing.
      for (const id of batch) {
        if (!accounted.has(id) && !remainingSet.has(id))
          missing.add(id);
      }
    }

    return { found, missing, oversize };
  }

  /**
   * Load and decode an ordered list of turn blob IDs using batched `GetSessionBlobs`
   * calls and the in-memory immutable LRU cache.
   */
  async loadTurns(
    client: GrokBuildBlobFetcher,
    sessionId: string,
    turnBlobIds: readonly string[],
    opts?: LoadTurnsOptions,
  ): Promise<DecodedTurn[]> {
    if (opts?.signal?.aborted) {
      throw opts.signal.reason instanceof Error
        ? opts.signal.reason
        : new Error('Blob load aborted');
    }
    if (turnBlobIds.length === 0)
      return [];

    // Hop 1: fetch ConversationTurnStructure blobs.
    const hop1 = await this.fetchBlobs(client, sessionId, turnBlobIds, opts);

    interface PendingAgentTurn {
      kind: 'agent';
      blobId: string;
      structure: DecodedAgentTurnStructure;
    }
    type Hop1Entry
      = | PendingAgentTurn
        | { kind: 'shell'; blobId: string; structure: DecodedShellTurnStructure }
        | { kind: 'degraded'; blobId: string; reason: BlobDegradation };

    const hop1Entries: Hop1Entry[] = [];
    const hop2Ids: string[] = [];

    for (const turnBlobId of turnBlobIds) {
      const raw = hop1.found.get(turnBlobId);
      if (!raw) {
        const reason: BlobDegradation = hop1.oversize.has(turnBlobId) ? 'oversize' : 'missing';
        hop1Entries.push({ kind: 'degraded', blobId: turnBlobId, reason });
        continue;
      }
      const structure = decodeTurnBlob(raw);
      if (!structure) {
        hop1Entries.push({ kind: 'degraded', blobId: turnBlobId, reason: 'missing' });
        continue;
      }
      if (structure.kind === 'shell') {
        hop1Entries.push({ kind: 'shell', blobId: turnBlobId, structure });
        if (structure.shellCommandBlobId)
          hop2Ids.push(structure.shellCommandBlobId);
        if (structure.shellOutputBlobId)
          hop2Ids.push(structure.shellOutputBlobId);
        continue;
      }
      hop1Entries.push({ kind: 'agent', blobId: turnBlobId, structure });
      if (structure.userMessageBlobId)
        hop2Ids.push(structure.userMessageBlobId);
      for (const stepId of structure.stepBlobIds)
        hop2Ids.push(stepId);
    }

    // Hop 2: fetch all UserMessage, ConversationStep, ShellCommand, and ShellOutput blobs in one combined batch.
    const hop2: FetchBlobsResult = hop2Ids.length > 0
      ? await this.fetchBlobs(client, sessionId, hop2Ids, opts)
      : { found: new Map(), missing: new Set(), oversize: new Set() };

    const turns: DecodedTurn[] = [];
    const pendingTextDerefs: Array<{ userMessage: DecodedUserMessage; textBlobId: string }> = [];

    for (const entry of hop1Entries) {
      if (entry.kind === 'degraded') {
        turns.push(degradedTurnPlaceholder(entry.blobId, entry.reason));
        continue;
      }
      if (entry.kind === 'shell') {
        let command = '';
        let output = '';
        let exitCode: number | undefined;
        let degraded: BlobDegradation | undefined;

        if (entry.structure.shellCommandBlobId) {
          const cmdBytes = hop2.found.get(entry.structure.shellCommandBlobId);
          if (cmdBytes) {
            command = decodeShellCommandBlob(cmdBytes);
          }
          else {
            const reason: BlobDegradation = hop2.oversize.has(entry.structure.shellCommandBlobId)
              ? 'oversize'
              : 'missing';
            degraded = reason;
            command = reason === 'oversize'
              ? '[Shell command omitted: content too large]'
              : '[Shell command unavailable]';
          }
        }

        if (entry.structure.shellOutputBlobId) {
          const outBytes = hop2.found.get(entry.structure.shellOutputBlobId);
          if (outBytes) {
            const decodedOut = decodeShellOutputBlob(outBytes);
            output = decodedOut.output;
            exitCode = decodedOut.exitCode;
          }
          else {
            const reason: BlobDegradation = hop2.oversize.has(entry.structure.shellOutputBlobId)
              ? 'oversize'
              : 'missing';
            degraded ??= reason;
            output = reason === 'oversize'
              ? '[Shell output omitted: content too large]'
              : '[Shell output unavailable]';
          }
        }

        turns.push({
          kind: 'shell',
          blobId: entry.blobId,
          command,
          output,
          ...(exitCode !== undefined ? { exitCode } : {}),
          ...(degraded ? { degraded } : {}),
        });
        continue;
      }

      const { structure } = entry;
      let userMessage: DecodedUserMessage | null = null;

      if (structure.userMessageBlobId) {
        const userBytes = hop2.found.get(structure.userMessageBlobId);
        if (userBytes) {
          userMessage = decodeUserMessageBlob(userBytes);
          if (!userMessage.messageId && structure.userMessageId)
            userMessage.messageId = structure.userMessageId;
          if (userMessage.text.length === 0 && userMessage.textBlobId)
            pendingTextDerefs.push({ userMessage, textBlobId: userMessage.textBlobId });
        }
        else {
          const reason: BlobDegradation = hop2.oversize.has(structure.userMessageBlobId) ? 'oversize' : 'missing';
          userMessage = {
            text: degradedMessagePlaceholder(reason),
            messageId: structure.userMessageId ?? '',
            degraded: reason,
          };
        }
      }

      const steps: DecodedStep[] = [];
      for (const stepBlobId of structure.stepBlobIds) {
        const stepBytes = hop2.found.get(stepBlobId);
        if (stepBytes) {
          const decoded = decodeStepBlob(stepBytes);
          if (decoded)
            steps.push(decoded);
        }
        else {
          const reason: BlobDegradation = hop2.oversize.has(stepBlobId) ? 'oversize' : 'missing';
          steps.push(degradedStepPlaceholder(stepBlobId, reason));
        }
      }

      const userMessageId = userMessage?.messageId || structure.userMessageId;
      turns.push({
        kind: 'agent',
        blobId: entry.blobId,
        userMessage,
        ...(userMessageId ? { userMessageId } : {}),
        ...(structure.routedModelDisplayName ? { routedModelDisplayName: structure.routedModelDisplayName } : {}),
        steps,
      });
    }

    // Hop 3 (conditional): dereference UserMessage.text_blob_id when inline text is empty.
    if (pendingTextDerefs.length > 0) {
      const hop3 = await this.fetchBlobs(
        client,
        sessionId,
        pendingTextDerefs.map(item => item.textBlobId),
        opts,
      );
      for (const { userMessage, textBlobId } of pendingTextDerefs) {
        const textBytes = hop3.found.get(textBlobId);
        if (textBytes) {
          userMessage.text = decodeUtf8(textBytes);
        }
        else {
          const reason: BlobDegradation = hop3.oversize.has(textBlobId) ? 'oversize' : 'missing';
          userMessage.text = degradedMessagePlaceholder(reason);
          userMessage.degraded = reason;
        }
      }
    }

    return turns;
  }
}
