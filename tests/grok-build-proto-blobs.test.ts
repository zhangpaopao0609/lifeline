import type { GrokBuildBlobFetcher } from '../packages/agent/src/drivers/grok-build/blobs.js';
import type { GrokBuildGetBlobsResponse } from '../packages/agent/src/drivers/grok-build/client.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import {
  decodeShellCommandBlob,
  decodeShellOutputBlob,
  decodeStepBlob,
  decodeTurnBlob,
  decodeUserMessageBlob,
  DEFAULT_BLOB_BATCH_SIZE,
  DEFAULT_BLOB_CACHE_MAX_BYTES,
  DEFAULT_BLOB_CACHE_MAX_ENTRIES,
  GrokBuildBlobStore,
} from '../packages/agent/src/drivers/grok-build/blobs.js';
import {
  allFields,
  decodeProtoFields,
  firstField,
  readBool,
  readBytes,
  readString,
  readVarintNumber,
} from '../packages/agent/src/drivers/grok-build/proto.js';

// --- Minimal proto3 test encoder helpers ---

function encodeVarint(input: bigint | number): Uint8Array {
  let v = typeof input === 'bigint' ? BigInt.asUintN(64, input) : BigInt.asUintN(64, BigInt(input));
  const out: number[] = [];
  do {
    let byte = Number(v & 0x7Fn);
    v >>= 7n;
    if (v !== 0n)
      byte |= 0x80;
    out.push(byte);
  } while (v !== 0n);
  return Uint8Array.from(out);
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts)
    total += part.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function encodeTag(field: number, wireType: 0 | 1 | 2 | 5): Uint8Array {
  return encodeVarint((BigInt(field) << 3n) | BigInt(wireType));
}

function fVarint(field: number, value: bigint | number): Uint8Array {
  return concatBytes([encodeTag(field, 0), encodeVarint(value)]);
}

function fFixed32(field: number, value: number): Uint8Array {
  const buf = new Uint8Array(4);
  new DataView(buf.buffer).setUint32(0, value >>> 0, true);
  return concatBytes([encodeTag(field, 5), buf]);
}

function fFixed64(field: number, value: bigint): Uint8Array {
  const buf = new Uint8Array(8);
  new DataView(buf.buffer).setBigUint64(0, BigInt.asUintN(64, value), true);
  return concatBytes([encodeTag(field, 1), buf]);
}

function fBytes(field: number, bytes: Uint8Array): Uint8Array {
  return concatBytes([encodeTag(field, 2), encodeVarint(bytes.byteLength), bytes]);
}

function fString(field: number, str: string): Uint8Array {
  return fBytes(field, new TextEncoder().encode(str));
}

function msg(...parts: Uint8Array[]): Uint8Array {
  return concatBytes(parts);
}

function sha256Bytes(bytes: Uint8Array): Uint8Array {
  return new Uint8Array(createHash('sha256').update(bytes).digest());
}

function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}

function makeToolCallStep(opts: {
  toolCallId?: string;
  startedAtMs?: number;
  completedAtMs?: number;
  toolField: number;
  toolPayload: Uint8Array;
}): Uint8Array {
  const parts: Uint8Array[] = [fBytes(opts.toolField, opts.toolPayload)];
  if (opts.toolCallId !== undefined)
    parts.push(fString(57, opts.toolCallId));
  if (opts.startedAtMs !== undefined)
    parts.push(fVarint(59, opts.startedAtMs));
  if (opts.completedAtMs !== undefined)
    parts.push(fVarint(60, opts.completedAtMs));
  return msg(fBytes(2, msg(...parts)));
}

describe('proto3 wire reader (proto.ts)', () => {
  it('decodes multi-byte varints, 64-bit millisecond timestamps, signed negatives, bools, and fixed32/fixed64', () => {
    const timestamp = 1797488080043;
    const inner = msg(
      fFixed32(1, 0xDEADBEEF),
      fFixed64(2, 0x0102030405060708n),
      fString(3, 'nested-utf8-你好'),
    );
    const wire = msg(
      fVarint(1, 0),
      fVarint(2, 150),
      fVarint(3, timestamp),
      fVarint(4, -1),
      fVarint(5, 1),
      fFixed32(6, 42),
      fFixed64(7, 9876543210123456n),
      fBytes(8, inner),
      fString(9, ''),
      fString(10, 'alpha'),
      fString(10, 'beta'),
      fVarint(999, 77),
    );

    const fields = decodeProtoFields(wire);
    assert.equal(readVarintNumber(firstField(fields, 1)), 0);
    assert.equal(readVarintNumber(firstField(fields, 2)), 150);
    assert.equal(readVarintNumber(firstField(fields, 3)), timestamp);
    assert.equal(readVarintNumber(firstField(fields, 4)), -1);
    assert.equal(readBool(firstField(fields, 5)), true);
    assert.equal(readBool(firstField(fields, 1)), false);
    assert.equal(firstField(fields, 6)?.fixed32, 42);
    assert.equal(firstField(fields, 7)?.fixed64, 9876543210123456n);
    assert.equal(readString(firstField(fields, 9)), '');
    assert.equal(readString(firstField(fields, 99)), undefined);
    assert.deepEqual(
      allFields(fields, 10).map(f => readString(f)),
      ['alpha', 'beta'],
    );
    assert.equal(readVarintNumber(firstField(fields, 999)), 77);

    // Nested submessage has non-zero byteOffset in underlying buffer
    const nestedBytes = readBytes(firstField(fields, 8));
    assert.ok(nestedBytes);
    assert.ok(nestedBytes.byteOffset > 0);
    const nestedFields = decodeProtoFields(nestedBytes);
    assert.equal(firstField(nestedFields, 1)?.fixed32, 0xDEADBEEF);
    assert.equal(firstField(nestedFields, 2)?.fixed64, 0x0102030405060708n);
    assert.equal(readString(firstField(nestedFields, 3)), 'nested-utf8-你好');

    // Wrong wire types return undefined instead of throwing
    assert.equal(readString(firstField(fields, 1)), undefined);
    assert.equal(readBytes(firstField(fields, 1)), undefined);
    assert.equal(readVarintNumber(firstField(fields, 8)), undefined);
    assert.equal(readBool(firstField(fields, 8)), undefined);
  });

  it('stops safely without throwing on truncated or malformed inputs while preserving valid prefix fields', () => {
    const validPrefix = fString(1, 'ok');

    const malformedCases: Array<{ name: string; buf: Uint8Array; expectedPrefix: boolean }> = [
      { name: 'empty buffer', buf: new Uint8Array(0), expectedPrefix: false },
      { name: 'truncated varint value', buf: concatBytes([validPrefix, Uint8Array.from([0x10, 0x80])]), expectedPrefix: true },
      { name: 'overlong varint (>10 bytes)', buf: concatBytes([validPrefix, Uint8Array.from([0x10, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01])]), expectedPrefix: true },
      { name: 'truncated length-delimited payload', buf: concatBytes([validPrefix, Uint8Array.from([0x12, 0x10, 0x61, 0x62])]), expectedPrefix: true },
      { name: 'huge bogus length varint', buf: concatBytes([validPrefix, encodeTag(2, 2), encodeVarint(0xFFFF_FFFFn), Uint8Array.from([0x41])]), expectedPrefix: true },
      { name: 'truncated fixed32', buf: concatBytes([validPrefix, Uint8Array.from([0x15, 0x01, 0x02])]), expectedPrefix: true },
      { name: 'truncated fixed64', buf: concatBytes([validPrefix, Uint8Array.from([0x11, 0x01, 0x02, 0x03, 0x04])]), expectedPrefix: true },
      { name: 'zero tag', buf: concatBytes([validPrefix, Uint8Array.from([0x00, 0x01])]), expectedPrefix: true },
      { name: 'invalid wire type 3 (start group)', buf: concatBytes([validPrefix, Uint8Array.from([0x13, 0x01])]), expectedPrefix: true },
      { name: 'invalid wire type 4 (end group)', buf: concatBytes([validPrefix, Uint8Array.from([0x14, 0x01])]), expectedPrefix: true },
      { name: 'invalid wire type 6', buf: concatBytes([validPrefix, Uint8Array.from([0x16, 0x01])]), expectedPrefix: true },
      { name: 'invalid wire type 7', buf: concatBytes([validPrefix, Uint8Array.from([0x17, 0x01])]), expectedPrefix: true },
    ];

    for (const tc of malformedCases) {
      const fields = decodeProtoFields(tc.buf);
      if (tc.expectedPrefix) {
        assert.equal(fields.length, 1, `${tc.name}: should preserve valid prefix only`);
        assert.equal(readString(fields[0]), 'ok', tc.name);
      }
      else {
        assert.deepEqual(fields, [], tc.name);
      }
    }
  });
});

describe('decodeTurnBlob', () => {
  it('decodes AgentConversationTurnStructure with 32B user_message, repeated steps, routed model, and user_message_id', () => {
    const userHash = sha256Bytes(new TextEncoder().encode('user-1'));
    const step1Hash = sha256Bytes(new TextEncoder().encode('step-1'));
    const step2Hash = sha256Bytes(new TextEncoder().encode('step-2'));

    const agentTurn = msg(
      fBytes(1, userHash),
      fBytes(2, step1Hash),
      fBytes(2, step2Hash),
      fString(7, 'Grok 4.7 High'),
      fString(10, 'msg-uuid-123'),
    );
    const turnBlob = msg(fBytes(1, agentTurn));

    const decoded = decodeTurnBlob(turnBlob);
    assert.ok(decoded);
    assert.equal(decoded.kind, 'agent');
    assert.equal(decoded.userMessageBlobId, toBase64(userHash));
    assert.deepEqual(decoded.stepBlobIds, [toBase64(step1Hash), toBase64(step2Hash)]);
    assert.equal(decoded.routedModelDisplayName, 'Grok 4.7 High');
    assert.equal(decoded.userMessageId, 'msg-uuid-123');
  });

  it('decodes ShellConversationTurnStructure 32B shell_command and shell_output blob references and pure shell decoders', () => {
    const cmdBytes = msg(fString(1, 'git status'));
    const outBytes = msg(
      fString(1, 'On branch main'),
      fString(2, 'warning: untracked'),
      fVarint(3, 1),
    );
    const cmdHash = sha256Bytes(cmdBytes);
    const outHash = sha256Bytes(outBytes);

    const shellTurn = msg(
      fBytes(2, msg(
        fBytes(1, cmdHash),
        fBytes(2, outHash),
      )),
    );
    const decoded = decodeTurnBlob(shellTurn);
    assert.ok(decoded);
    assert.equal(decoded.kind, 'shell');
    assert.equal(decoded.shellCommandBlobId, toBase64(cmdHash));
    assert.equal(decoded.shellOutputBlobId, toBase64(outHash));

    assert.equal(decodeShellCommandBlob(cmdBytes), 'git status');
    const decodedOut = decodeShellOutputBlob(outBytes);
    assert.equal(decodedOut.exitCode, 1);
    assert.match(decodedOut.output, /On branch main/);
    assert.match(decodedOut.output, /warning: untracked/);
  });

  it('returns null for empty or unknown ConversationTurnStructure blobs', () => {
    assert.equal(decodeTurnBlob(new Uint8Array(0)), null);
    assert.equal(decodeTurnBlob(msg(fString(99, 'unknown'))), null);
  });
});

describe('decodeUserMessageBlob', () => {
  it('extracts text, messageId, mode enum, textBlobId, and 64-bit startedAtMs', () => {
    const textHash = sha256Bytes(new TextEncoder().encode('large prompt'));
    const cases: Array<[number, 'AGENT' | 'ASK' | 'PLAN' | 'DEBUG']> = [
      [1, 'AGENT'],
      [2, 'ASK'],
      [3, 'PLAN'],
      [4, 'DEBUG'],
    ];

    for (const [modeVal, expectedMode] of cases) {
      const buf = msg(
        fString(1, 'Fix the build'),
        fString(2, `um-${modeVal}`),
        fVarint(4, modeVal),
        fBytes(18, textHash),
        fVarint(25, 1797488080043),
      );
      const decoded = decodeUserMessageBlob(buf);
      assert.equal(decoded.text, 'Fix the build');
      assert.equal(decoded.messageId, `um-${modeVal}`);
      assert.equal(decoded.mode, expectedMode);
      assert.equal(decoded.textBlobId, toBase64(textHash));
      assert.equal(decoded.startedAtMs, 1797488080043);
    }

    // Empty inline text + text_blob_id
    const indirect = decodeUserMessageBlob(msg(
      fString(2, 'um-indirect'),
      fVarint(4, 1),
      fBytes(18, textHash),
    ));
    assert.equal(indirect.text, '');
    assert.equal(indirect.textBlobId, toBase64(textHash));
  });
});

describe('decodeStepBlob', () => {
  it('decodes AssistantMessage and ThinkingMessage (including durationMs)', () => {
    const assistantStep = decodeStepBlob(msg(
      fBytes(1, msg(
        fString(1, 'All tests pass.'),
        fVarint(2, 1797488081000),
        fVarint(3, 1797488082500),
      )),
    ));
    assert.deepEqual(assistantStep, {
      kind: 'assistant',
      text: 'All tests pass.',
      startedAtMs: 1797488081000,
      completedAtMs: 1797488082500,
    });

    const thinkingStep = decodeStepBlob(msg(
      fBytes(3, msg(
        fString(1, 'Checking proto3 wire format...'),
        fVarint(2, 1420),
        fVarint(3, 1797488080100),
        fVarint(4, 1797488081520),
      )),
    ));
    assert.deepEqual(thinkingStep, {
      kind: 'thinking',
      text: 'Checking proto3 wire format...',
      durationMs: 1420,
      startedAtMs: 1797488080100,
      completedAtMs: 1797488081520,
    });
  });

  it('decodes shell_tool_call across success (field 10 interleaved_output + field 9 shell_id), failure, timeout, rejected, spawn_error, and permission_denied', () => {
    // success: field 9 is varint shell_id, field 10 is interleaved_output
    const success = decodeStepBlob(makeToolCallStep({
      toolCallId: 'tc-sh-1',
      startedAtMs: 1797488080000,
      completedAtMs: 1797488080500,
      toolField: 1,
      toolPayload: msg(
        fBytes(1, msg(fString(1, 'pnpm test'), fString(2, '/repo'), fString(15, 'Run tests'))),
        fBytes(2, msg(fBytes(1, msg(fVarint(3, 0), fVarint(9, 42), fString(10, '26 passing'))))),
      ),
    }));
    assert.ok(success && success.kind === 'tool');
    assert.equal(success.toolCall.toolName, 'shell');
    assert.equal(success.toolCall.toolCallId, 'tc-sh-1');
    assert.equal(success.toolCall.status, 'completed');
    assert.equal(success.toolCall.startedAtMs, 1797488080000);
    assert.equal(success.toolCall.completedAtMs, 1797488080500);
    assert.match(success.toolCall.details, /pnpm test/);
    assert.match(success.toolCall.details, /26 passing/);

    // failure: field 9 is interleaved_output
    const failure = decodeStepBlob(makeToolCallStep({
      toolCallId: 'tc-sh-2',
      toolField: 1,
      toolPayload: msg(
        fBytes(1, msg(fString(1, 'npm run lint'))),
        fBytes(2, msg(fBytes(2, msg(fVarint(3, 2), fString(9, 'lint error interleaved'))))),
      ),
    }));
    assert.ok(failure && failure.kind === 'tool');
    assert.equal(failure.toolCall.toolName, 'shell');
    assert.equal(failure.toolCall.status, 'error');
    assert.match(failure.toolCall.action, /2/);
    assert.match(failure.toolCall.details, /lint error interleaved/);

    // timeout
    const timeout = decodeStepBlob(makeToolCallStep({
      toolCallId: 'tc-sh-3',
      toolField: 1,
      toolPayload: msg(
        fBytes(1, msg(fString(1, 'sleep 999'))),
        fBytes(2, msg(fBytes(3, msg(fVarint(3, 30000))))),
      ),
    }));
    assert.ok(timeout && timeout.kind === 'tool');
    assert.equal(timeout.toolCall.toolName, 'shell');
    assert.equal(timeout.toolCall.status, 'error');
    assert.match(timeout.toolCall.action, /timed out/i);

    // rejected: 1 command | 2 working_directory | 3 reason
    const rejected = decodeStepBlob(makeToolCallStep({
      toolCallId: 'tc-sh-4',
      toolField: 1,
      toolPayload: msg(
        fBytes(1, msg(fString(1, 'rm -rf /'))),
        fBytes(2, msg(fBytes(4, msg(fString(1, 'rm -rf /'), fString(2, '/repo'), fString(3, 'User denied'))))),
      ),
    }));
    assert.ok(rejected && rejected.kind === 'tool');
    assert.equal(rejected.toolCall.toolName, 'shell');
    assert.equal(rejected.toolCall.status, 'cancelled');
    assert.match(rejected.toolCall.details, /User denied/);

    // spawn_error & permission_denied: 1 command | 2 working_directory | 3 error
    const spawnErr = decodeStepBlob(makeToolCallStep({
      toolCallId: 'tc-sh-5',
      toolField: 1,
      toolPayload: msg(
        fBytes(1, msg(fString(1, 'nonexistent-bin'))),
        fBytes(2, msg(fBytes(5, msg(fString(1, 'nonexistent-bin'), fString(2, '/repo'), fString(3, 'ENOENT'))))),
      ),
    }));
    assert.ok(spawnErr && spawnErr.kind === 'tool');
    assert.equal(spawnErr.toolCall.status, 'error');
    assert.match(spawnErr.toolCall.details, /ENOENT/);

    const permDenied = decodeStepBlob(makeToolCallStep({
      toolCallId: 'tc-sh-6',
      toolField: 1,
      toolPayload: msg(
        fBytes(1, msg(fString(1, 'sudo ls'))),
        fBytes(2, msg(fBytes(7, msg(fString(1, 'sudo ls'), fString(2, '/repo'), fString(3, 'Blocked by policy'))))),
      ),
    }));
    assert.ok(permDenied && permDenied.kind === 'tool');
    assert.equal(permDenied.toolCall.status, 'error');
    assert.match(permDenied.toolCall.details, /Blocked by policy/);
  });

  it('decodes edit_tool_call with diff_string, lines_added/lines_removed, and error/rejected outcomes', () => {
    const diff = '@@ -1,2 +1,3 @@\n-old\n+new\n+added';
    const editOk = decodeStepBlob(makeToolCallStep({
      toolCallId: 'tc-edit-1',
      toolField: 12,
      toolPayload: msg(
        fBytes(1, msg(fString(1, 'src/index.ts'))),
        fBytes(2, msg(fBytes(1, msg(
          fString(1, 'src/index.ts'),
          fVarint(3, 2),
          fVarint(4, 1),
          fString(5, diff),
          fString(8, 'Updated index'),
        )))),
      ),
    }));
    assert.ok(editOk && editOk.kind === 'tool');
    assert.equal(editOk.toolCall.toolName, 'edit');
    assert.equal(editOk.toolCall.status, 'completed');
    assert.equal(editOk.toolCall.filename, 'src/index.ts');
    assert.equal(editOk.toolCall.additions, 2);
    assert.equal(editOk.toolCall.deletions, 1);
    assert.equal(editOk.toolCall.diffString, diff);

    const editRejected = decodeStepBlob(makeToolCallStep({
      toolCallId: 'tc-edit-2',
      toolField: 12,
      toolPayload: msg(
        fBytes(1, msg(fString(1, 'src/a.ts'))),
        fBytes(2, msg(fBytes(6, msg(fString(1, 'src/a.ts'), fString(2, 'User rejected edit'))))),
      ),
    }));
    assert.ok(editRejected && editRejected.kind === 'tool');
    assert.equal(editRejected.toolCall.status, 'cancelled');
    assert.match(editRejected.toolCall.details, /User rejected edit/);

    const editErr = decodeStepBlob(makeToolCallStep({
      toolCallId: 'tc-edit-3',
      toolField: 12,
      toolPayload: msg(
        fBytes(1, msg(fString(1, 'src/b.ts'))),
        fBytes(2, msg(fBytes(7, msg(fString(1, 'src/b.ts'), fString(2, 'old_string not found'))))),
      ),
    }));
    assert.ok(editErr && editErr.kind === 'tool');
    assert.equal(editErr.toolCall.status, 'error');
    assert.match(editErr.toolCall.details, /old_string not found/);

    const editNotFound = decodeStepBlob(makeToolCallStep({
      toolCallId: 'tc-edit-4',
      toolField: 12,
      toolPayload: msg(
        fBytes(1, msg(fString(1, 'src/missing.ts'))),
        fBytes(2, msg(fBytes(2, msg(fString(1, 'src/missing.ts'))))),
      ),
    }));
    assert.ok(editNotFound && editNotFound.kind === 'tool');
    assert.equal(editNotFound.toolCall.status, 'error');
    assert.equal(editNotFound.toolCall.details, 'src/missing.ts\nFile not found');

    const editReadDenied = decodeStepBlob(makeToolCallStep({
      toolCallId: 'tc-edit-4b',
      toolField: 12,
      toolPayload: msg(
        fBytes(1, msg(fString(1, '/etc/shadow'))),
        fBytes(2, msg(fBytes(3, msg(fString(1, '/etc/shadow'))))),
      ),
    }));
    assert.ok(editReadDenied && editReadDenied.kind === 'tool');
    assert.equal(editReadDenied.toolCall.status, 'error');
    assert.equal(editReadDenied.toolCall.details, '/etc/shadow\nRead permission denied');

    const editWriteDenied = decodeStepBlob(makeToolCallStep({
      toolCallId: 'tc-edit-5',
      toolField: 12,
      toolPayload: msg(
        fBytes(1, msg(fString(1, '/etc/hosts'))),
        fBytes(2, msg(fBytes(4, msg(fString(1, '/etc/hosts'), fString(2, 'Read-only filesystem'))))),
      ),
    }));
    assert.ok(editWriteDenied && editWriteDenied.kind === 'tool');
    assert.equal(editWriteDenied.toolCall.status, 'error');
    assert.equal(editWriteDenied.toolCall.details, '/etc/hosts\nRead-only filesystem');
  });

  it('decodes all remaining core ToolCall variants with canonical English toolName and unknown tool 999 fallback', () => {
    // read (8)
    const readStep = decodeStepBlob(makeToolCallStep({
      toolCallId: 'tc-read',
      toolField: 8,
      toolPayload: msg(
        fBytes(1, msg(fString(1, 'README.md'), fVarint(2, 10), fVarint(3, 50))),
        fBytes(2, msg(fBytes(1, new Uint8Array(0)))),
      ),
    }));
    assert.ok(readStep && readStep.kind === 'tool');
    assert.equal(readStep.toolCall.toolName, 'read');
    assert.equal(readStep.toolCall.status, 'completed');
    assert.equal(readStep.toolCall.filename, 'README.md');

    const readErr = decodeStepBlob(makeToolCallStep({
      toolCallId: 'tc-read-err',
      toolField: 8,
      toolPayload: msg(
        fBytes(1, msg(fString(1, 'missing.md'))),
        fBytes(2, msg(fBytes(2, msg(fString(1, 'No such file'))))),
      ),
    }));
    assert.ok(readErr && readErr.kind === 'tool');
    assert.equal(readErr.toolCall.status, 'error');
    assert.match(readErr.toolCall.details, /No such file/);

    // delete (3): success (1), not_file (3), permission_denied (4), rejected (6), error (7)
    const deleteStep = decodeStepBlob(makeToolCallStep({
      toolCallId: 'tc-del',
      toolField: 3,
      toolPayload: msg(
        fBytes(1, msg(fString(1, 'old.txt'))),
        fBytes(2, msg(fBytes(1, new Uint8Array(0)))),
      ),
    }));
    assert.ok(deleteStep && deleteStep.kind === 'tool');
    assert.equal(deleteStep.toolCall.toolName, 'delete');
    assert.equal(deleteStep.toolCall.status, 'completed');
    assert.equal(deleteStep.toolCall.filename, 'old.txt');

    const deleteNotFile = decodeStepBlob(makeToolCallStep({
      toolCallId: 'tc-del-notfile',
      toolField: 3,
      toolPayload: msg(
        fBytes(1, msg(fString(1, 'some-dir'))),
        fBytes(2, msg(fBytes(3, msg(fString(1, 'some-dir'))))),
      ),
    }));
    assert.ok(deleteNotFile && deleteNotFile.kind === 'tool');
    assert.equal(deleteNotFile.toolCall.status, 'error');
    assert.equal(deleteNotFile.toolCall.details, 'some-dir\nNot a file');

    const deletePermDenied = decodeStepBlob(makeToolCallStep({
      toolCallId: 'tc-del-perm',
      toolField: 3,
      toolPayload: msg(
        fBytes(1, msg(fString(1, '/root/secret'))),
        fBytes(2, msg(fBytes(4, msg(fString(1, '/root/secret'), fString(2, 'Cannot delete protected path'))))),
      ),
    }));
    assert.ok(deletePermDenied && deletePermDenied.kind === 'tool');
    assert.equal(deletePermDenied.toolCall.status, 'error');
    assert.equal(deletePermDenied.toolCall.details, '/root/secret\nCannot delete protected path');

    const deleteRejected = decodeStepBlob(makeToolCallStep({
      toolCallId: 'tc-del-rej',
      toolField: 3,
      toolPayload: msg(
        fBytes(1, msg(fString(1, 'keep.txt'))),
        fBytes(2, msg(fBytes(6, msg(fString(1, 'keep.txt'), fString(2, 'User cancelled delete'))))),
      ),
    }));
    assert.ok(deleteRejected && deleteRejected.kind === 'tool');
    assert.equal(deleteRejected.toolCall.status, 'cancelled');
    assert.equal(deleteRejected.toolCall.details, 'keep.txt\nUser cancelled delete');

    const deleteErr = decodeStepBlob(makeToolCallStep({
      toolCallId: 'tc-del-err',
      toolField: 3,
      toolPayload: msg(
        fBytes(1, msg(fString(1, 'locked.txt'))),
        fBytes(2, msg(fBytes(7, msg(fString(1, 'locked.txt'), fString(2, 'EPERM unlink'))))),
      ),
    }));
    assert.ok(deleteErr && deleteErr.kind === 'tool');
    assert.equal(deleteErr.toolCall.status, 'error');
    assert.equal(deleteErr.toolCall.details, 'locked.txt\nEPERM unlink');

    // glob (4)
    const globStep = decodeStepBlob(makeToolCallStep({
      toolCallId: 'tc-glob',
      toolField: 4,
      toolPayload: msg(
        fBytes(1, msg(fString(1, 'packages/agent'), fString(2, '**/*.ts'))),
        fBytes(2, msg(fBytes(1, new Uint8Array(0)))),
      ),
    }));
    assert.ok(globStep && globStep.kind === 'tool');
    assert.equal(globStep.toolCall.toolName, 'glob');
    assert.equal(globStep.toolCall.filename, 'packages/agent');
    assert.match(globStep.toolCall.details, /\*\*\/\*\.ts/);

    // grep (5)
    const grepStep = decodeStepBlob(makeToolCallStep({
      toolCallId: 'tc-grep',
      toolField: 5,
      toolPayload: msg(
        fBytes(1, msg(fString(1, 'GrokBuildClient'), fString(2, 'packages/agent'), fString(3, '*.ts'))),
        fBytes(2, msg(fBytes(1, new Uint8Array(0)))),
      ),
    }));
    assert.ok(grepStep && grepStep.kind === 'tool');
    assert.equal(grepStep.toolCall.toolName, 'grep');
    assert.equal(grepStep.toolCall.filename, 'packages/agent');
    assert.match(grepStep.toolCall.details, /GrokBuildClient/);

    // ls (13): success + error (1 path | 2 error) + rejected (1 path | 2 reason)
    const lsStep = decodeStepBlob(makeToolCallStep({
      toolCallId: 'tc-ls',
      toolField: 13,
      toolPayload: msg(
        fBytes(1, msg(fString(1, 'packages/agent/src'))),
        fBytes(2, msg(fBytes(1, new Uint8Array(0)))),
      ),
    }));
    assert.ok(lsStep && lsStep.kind === 'tool');
    assert.equal(lsStep.toolCall.toolName, 'ls');
    assert.equal(lsStep.toolCall.filename, 'packages/agent/src');

    const lsErr = decodeStepBlob(makeToolCallStep({
      toolCallId: 'tc-ls-err',
      toolField: 13,
      toolPayload: msg(
        fBytes(1, msg(fString(1, '/no/such/dir'))),
        fBytes(2, msg(fBytes(2, msg(fString(1, '/no/such/dir'), fString(2, 'ENOENT'))))),
      ),
    }));
    assert.ok(lsErr && lsErr.kind === 'tool');
    assert.equal(lsErr.toolCall.status, 'error');
    assert.equal(lsErr.toolCall.details, '/no/such/dir\nENOENT');

    const lsRej = decodeStepBlob(makeToolCallStep({
      toolCallId: 'tc-ls-rej',
      toolField: 13,
      toolPayload: msg(
        fBytes(1, msg(fString(1, '/private'))),
        fBytes(2, msg(fBytes(3, msg(fString(1, '/private'), fString(2, 'Denied by user'))))),
      ),
    }));
    assert.ok(lsRej && lsRej.kind === 'tool');
    assert.equal(lsRej.toolCall.status, 'cancelled');
    assert.equal(lsRej.toolCall.details, '/private\nDenied by user');

    // mcp (15)
    const mcpStep = decodeStepBlob(makeToolCallStep({
      toolCallId: 'tc-mcp',
      toolField: 15,
      toolPayload: msg(
        fBytes(1, msg(fString(1, 'search'), fString(4, 'prov'), fString(5, 'code_search'), fString(9, 'codegraph'))),
        fBytes(2, msg(fBytes(1, new Uint8Array(0)))),
        fString(3, 'Explore call graph'),
      ),
    }));
    assert.ok(mcpStep && mcpStep.kind === 'tool');
    assert.equal(mcpStep.toolCall.toolName, 'mcp');
    assert.equal(mcpStep.toolCall.status, 'completed');
    assert.match(mcpStep.toolCall.details, /codegraph/);
    assert.match(mcpStep.toolCall.details, /code_search/);

    // create_plan (17): CreatePlanResult field 3 is plan_uri (string), NOT rejected!
    const planStep = decodeStepBlob(makeToolCallStep({
      toolCallId: 'tc-plan',
      toolField: 17,
      toolPayload: msg(
        fBytes(1, msg(
          fString(1, '# Full Plan\n1. Do A'),
          fBytes(2, msg(fString(1, 't1'), fString(2, 'Step A'), fVarint(3, 1))),
          fBytes(2, msg(fString(1, 't2'), fString(2, 'Step B'), fVarint(3, 3))),
          fString(3, 'Short overview'),
          fString(4, 'Build Plan'),
        )),
        fBytes(2, msg(
          fBytes(1, new Uint8Array(0)),
          fString(3, 'file:///workspace/.plans/build.plan.md'),
        )),
      ),
    }));
    assert.ok(planStep && planStep.kind === 'tool');
    assert.equal(planStep.toolCall.toolName, 'create_plan');
    assert.equal(planStep.toolCall.status, 'completed');
    assert.deepEqual(planStep.toolCall.plan, {
      name: 'Build Plan',
      overview: 'Short overview',
      plan: '# Full Plan\n1. Do A',
      planUri: 'file:///workspace/.plans/build.plan.md',
      todos: [
        { id: 't1', content: 'Step A', status: 'pending' },
        { id: 't2', content: 'Step B', status: 'completed' },
      ],
    });
    assert.equal(planStep.toolCall.todos?.length, 2);

    const planErr = decodeStepBlob(makeToolCallStep({
      toolCallId: 'tc-plan-err',
      toolField: 17,
      toolPayload: msg(
        fBytes(1, msg(fString(1, '# Plan'), fString(4, 'Bad Plan'))),
        fBytes(2, msg(fBytes(2, msg(fString(1, 'Plan write failed'))))),
      ),
    }));
    assert.ok(planErr && planErr.kind === 'tool');
    assert.equal(planErr.toolCall.status, 'error');
    assert.match(planErr.toolCall.details, /Plan write failed/);

    // update_todos (9)
    const todosStep = decodeStepBlob(makeToolCallStep({
      toolCallId: 'tc-todos',
      toolField: 9,
      toolPayload: msg(
        fBytes(1, msg(
          fBytes(1, msg(fString(1, '1'), fString(2, 'Write tests'), fVarint(3, 3))),
          fBytes(1, msg(fString(1, '2'), fString(2, 'Implement'), fVarint(3, 2))),
          fBytes(1, msg(fString(1, '3'), fString(2, 'Drop old'), fVarint(3, 4))),
        )),
        fBytes(2, msg(fBytes(1, new Uint8Array(0)))),
      ),
    }));
    assert.ok(todosStep && todosStep.kind === 'tool');
    assert.equal(todosStep.toolCall.toolName, 'update_todos');
    assert.deepEqual(todosStep.toolCall.todos, [
      { id: '1', content: 'Write tests', status: 'completed' },
      { id: '2', content: 'Implement', status: 'in_progress' },
      { id: '3', content: 'Drop old', status: 'cancelled' },
    ]);

    // web_search (18)
    const webSearchStep = decodeStepBlob(makeToolCallStep({
      toolCallId: 'tc-ws',
      toolField: 18,
      toolPayload: msg(
        fBytes(1, msg(fString(1, 'proto3 wire format spec'))),
        fBytes(2, msg(fBytes(1, new Uint8Array(0)))),
      ),
    }));
    assert.ok(webSearchStep && webSearchStep.kind === 'tool');
    assert.equal(webSearchStep.toolCall.toolName, 'web_search');
    assert.match(webSearchStep.toolCall.details, /proto3 wire format spec/);

    // fetch (24) & web_fetch (37)
    const fetch24 = decodeStepBlob(makeToolCallStep({
      toolCallId: 'tc-fetch-24',
      toolField: 24,
      toolPayload: msg(
        fBytes(1, msg(fString(1, 'https://example.com/a'))),
        fBytes(2, msg(fBytes(1, new Uint8Array(0)))),
      ),
    }));
    assert.ok(fetch24 && fetch24.kind === 'tool');
    assert.equal(fetch24.toolCall.toolName, 'web_fetch');
    assert.match(fetch24.toolCall.details, /https:\/\/example\.com\/a/);

    const fetch37 = decodeStepBlob(makeToolCallStep({
      toolCallId: 'tc-fetch-37',
      toolField: 37,
      toolPayload: msg(
        fBytes(1, msg(fString(1, 'https://example.com/b'))),
        fBytes(2, msg(fBytes(1, new Uint8Array(0)))),
      ),
    }));
    assert.ok(fetch37 && fetch37.kind === 'tool');
    assert.equal(fetch37.toolCall.toolName, 'web_fetch');
    assert.match(fetch37.toolCall.details, /https:\/\/example\.com\/b/);

    // fetch/web_fetch error: 1 url | 2 error (must select field 2 error, not duplicate url)
    const fetchErr = decodeStepBlob(makeToolCallStep({
      toolCallId: 'tc-fetch-err',
      toolField: 37,
      toolPayload: msg(
        fBytes(1, msg(fString(1, 'https://example.com/404'))),
        fBytes(2, msg(fBytes(2, msg(fString(1, 'https://example.com/404'), fString(2, 'HTTP 404 Not Found'))))),
      ),
    }));
    assert.ok(fetchErr && fetchErr.kind === 'tool');
    assert.equal(fetchErr.toolCall.status, 'error');
    assert.equal(fetchErr.toolCall.details, 'https://example.com/404\nHTTP 404 Not Found');

    // web_fetch rejected: WebFetchRejected has 1 reason (no url field)
    const fetchRej = decodeStepBlob(makeToolCallStep({
      toolCallId: 'tc-fetch-rej',
      toolField: 37,
      toolPayload: msg(
        fBytes(1, msg(fString(1, 'https://example.com/blocked'))),
        fBytes(2, msg(fBytes(3, msg(fString(1, 'Blocked by user'))))),
      ),
    }));
    assert.ok(fetchRej && fetchRej.kind === 'tool');
    assert.equal(fetchRej.toolCall.status, 'cancelled');
    assert.equal(fetchRej.toolCall.details, 'https://example.com/blocked\nBlocked by user');

    // task (19): SubagentType submessage (3 custom { 1 name } & 4 explore) and TaskResult field 2 = TaskError
    const taskStep = decodeStepBlob(makeToolCallStep({
      toolCallId: 'tc-task',
      toolField: 19,
      toolPayload: msg(
        fBytes(1, msg(
          fString(1, 'Audit proto parser'),
          fString(2, 'Check bounds'),
          fBytes(3, msg(fBytes(3, msg(fString(1, 'reviewer'))))),
        )),
        fBytes(2, msg(fBytes(1, new Uint8Array(0)))),
      ),
    }));
    assert.ok(taskStep && taskStep.kind === 'tool');
    assert.equal(taskStep.toolCall.toolName, 'task');
    assert.equal(taskStep.toolCall.status, 'completed');
    assert.equal(taskStep.toolCall.action, 'Task (reviewer)');
    assert.match(taskStep.toolCall.details, /Audit proto parser/);

    const taskExploreErr = decodeStepBlob(makeToolCallStep({
      toolCallId: 'tc-task-err',
      toolField: 19,
      toolPayload: msg(
        fBytes(1, msg(
          fString(1, 'Explore repo'),
          fString(2, 'Find entrypoints'),
          fBytes(3, msg(fBytes(4, new Uint8Array(0)))),
        )),
        fBytes(2, msg(fBytes(2, msg(fString(1, 'Subagent exceeded step budget'))))),
      ),
    }));
    assert.ok(taskExploreErr && taskExploreErr.kind === 'tool');
    assert.equal(taskExploreErr.toolCall.toolName, 'task');
    assert.equal(taskExploreErr.toolCall.status, 'error');
    assert.equal(taskExploreErr.toolCall.action, 'Task (explore)');
    assert.match(taskExploreErr.toolCall.details, /Subagent exceeded step budget/);

    // ask_question (23)
    const askStep = decodeStepBlob(makeToolCallStep({
      toolCallId: 'tc-ask',
      toolField: 23,
      toolPayload: msg(
        fBytes(1, msg(fString(1, 'Choose target platform'))),
        fBytes(2, msg(fBytes(3, new Uint8Array(0)))),
      ),
    }));
    assert.ok(askStep && askStep.kind === 'tool');
    assert.equal(askStep.toolCall.toolName, 'ask_question');
    assert.equal(askStep.toolCall.status, 'cancelled');
    assert.match(askStep.toolCall.details, /Choose target platform/);

    // switch_mode (25)
    const switchStep = decodeStepBlob(makeToolCallStep({
      toolCallId: 'tc-switch',
      toolField: 25,
      toolPayload: msg(
        fBytes(1, msg(fString(1, 'plan'))),
        fBytes(2, msg(fBytes(1, new Uint8Array(0)))),
      ),
    }));
    assert.ok(switchStep && switchStep.kind === 'tool');
    assert.equal(switchStep.toolCall.toolName, 'switch_mode');
    assert.equal(switchStep.toolCall.status, 'completed');

    // unknown tool field 999 degrades gracefully to generic completed tool call
    const unknownTool = decodeStepBlob(makeToolCallStep({
      toolCallId: 'tc-future',
      toolField: 999,
      toolPayload: msg(
        fBytes(1, msg(fString(1, 'future-arg'))),
        fString(3, 'Future experimental tool'),
      ),
    }));
    assert.ok(unknownTool && unknownTool.kind === 'tool');
    assert.equal(unknownTool.toolCall.toolName, 'tool');
    assert.equal(unknownTool.toolCall.status, 'completed');
    assert.equal(unknownTool.toolCall.toolCallId, 'tc-future');
    assert.match(unknownTool.toolCall.details, /Future experimental tool/);

    // Binary nested submessages inside args must NOT leak control chars into details
    const unknownBinaryTool = decodeStepBlob(makeToolCallStep({
      toolCallId: 'tc-future-bin',
      toolField: 999,
      toolPayload: msg(
        fBytes(1, msg(fBytes(1, msg(fString(1, 'abc'))))),
        fBytes(2, msg(fBytes(1, msg(fVarint(1, 7))))),
      ),
    }));
    assert.ok(unknownBinaryTool && unknownBinaryTool.kind === 'tool');
    assert.equal(unknownBinaryTool.toolCall.toolName, 'tool');
    assert.equal(unknownBinaryTool.toolCall.details, 'tool #999');

    // ToolCall metadata field 54 (hook_additional_contexts) or unknown metadata field before a known tool must not trigger fallback
    const hookBeforeRead = decodeStepBlob(msg(
      fBytes(2, msg(
        fBytes(54, msg(fString(1, 'hook context'))),
        fBytes(8, msg(
          fBytes(1, msg(fString(1, 'src/app.ts'))),
          fBytes(2, msg(fBytes(1, new Uint8Array(0)))),
        )),
        fString(57, 'tc-hook-read'),
      )),
    ));
    assert.ok(hookBeforeRead && hookBeforeRead.kind === 'tool');
    assert.equal(hookBeforeRead.toolCall.toolName, 'read');
    assert.equal(hookBeforeRead.toolCall.filename, 'src/app.ts');

    const unknownMetaBeforeShell = decodeStepBlob(msg(
      fBytes(2, msg(
        fBytes(55, msg(fString(1, 'future metadata'))),
        fBytes(1, msg(
          fBytes(1, msg(fString(1, 'ls'))),
          fBytes(2, msg(fBytes(1, msg(fVarint(3, 0), fString(10, 'file.txt'))))),
        )),
        fString(57, 'tc-meta-shell'),
      )),
    ));
    assert.ok(unknownMetaBeforeShell && unknownMetaBeforeShell.kind === 'tool');
    assert.equal(unknownMetaBeforeShell.toolCall.toolName, 'shell');
    assert.match(unknownMetaBeforeShell.toolCall.details, /file\.txt/);

    // unknown/empty ConversationStep returns null
    assert.equal(decodeStepBlob(new Uint8Array(0)), null);
    assert.equal(decodeStepBlob(msg(fString(42, 'ignored'))), null);
  });
});

describe('GrokBuildBlobStore', () => {
  it('exports the default cache/batch limits matching the daemon GetSessionBlobs cap', () => {
    assert.equal(DEFAULT_BLOB_CACHE_MAX_ENTRIES, 4096);
    assert.equal(DEFAULT_BLOB_CACHE_MAX_BYTES, 32 * 1024 * 1024);
    assert.equal(DEFAULT_BLOB_BATCH_SIZE, 64);
  });

  it('caps default GetSessionBlobs batches at 64 blobIds per request', async () => {
    const batchSizes: number[] = [];
    const blobs = new Map<string, Uint8Array>();
    const put = (bytes: Uint8Array): { hash: Uint8Array; id: string } => {
      const hash = sha256Bytes(bytes);
      const id = toBase64(hash);
      blobs.set(id, bytes);
      return { hash, id };
    };

    const stepHashes: Uint8Array[] = [];
    for (let i = 0; i < 70; i++) {
      const step = put(msg(fBytes(1, msg(fString(1, `reply-${i}`)))));
      stepHashes.push(step.hash);
    }
    const turn = put(msg(fBytes(1, msg(...stepHashes.map(h => fBytes(2, h))))));

    const client: GrokBuildBlobFetcher = {
      async getSessionBlobs(_sid, blobIds) {
        batchSizes.push(blobIds.length);
        assert.ok(blobIds.length <= 64, `expected <= 64 blobIds per call, got ${blobIds.length}`);
        return {
          blobs: blobIds.map(id => ({ blobId: id, data: toBase64(blobs.get(id)!) })),
        };
      },
    };

    const store = new GrokBuildBlobStore();
    const turns = await store.loadTurns(client, 'sess-cap', [turn.id]);
    assert.equal(turns.length, 1);
    assert.equal(turns[0].kind, 'agent');
    assert.equal(turns[0].steps.length, 70);
    assert.deepEqual(batchSizes, [1, 64, 6]);
  });

  it('decodes turns end-to-end, dereferences UserMessage text_blob_id when inline text is empty, and serves cached blobs with zero RPCs on second call', async () => {
    const blobs = new Map<string, Uint8Array>();
    const put = (bytes: Uint8Array): { hash: Uint8Array; id: string } => {
      const hash = sha256Bytes(bytes);
      const id = toBase64(hash);
      blobs.set(id, bytes);
      return { hash, id };
    };

    const bigText = put(new TextEncoder().encode('Dereferenced prompt text from text_blob_id'));
    const userMsg = put(msg(
      fString(2, 'um-1'),
      fVarint(4, 3), // PLAN
      fBytes(18, bigText.hash),
      fVarint(25, 1797488080043),
    ));
    const thinkStep = put(msg(fBytes(3, msg(fString(1, 'Planning...'), fVarint(2, 500)))));
    const replyStep = put(msg(fBytes(1, msg(fString(1, 'Here is the plan.')))));
    const agentTurn = put(msg(fBytes(1, msg(
      fBytes(1, userMsg.hash),
      fBytes(2, thinkStep.hash),
      fBytes(2, replyStep.hash),
      fString(7, 'Grok 4.7'),
      fString(10, 'um-1'),
    ))));
    const shellCmd = put(msg(fString(1, 'pwd')));
    const shellOut = put(msg(fString(1, '/repo\n'), fVarint(3, 0)));
    const shellTurn = put(msg(fBytes(2, msg(
      fBytes(1, shellCmd.hash),
      fBytes(2, shellOut.hash),
    ))));

    const calls: string[][] = [];
    const client: GrokBuildBlobFetcher = {
      async getSessionBlobs(_sessionId, blobIds) {
        calls.push([...blobIds]);
        return {
          blobs: blobIds
            .filter(id => blobs.has(id))
            .map(id => ({ blobId: id, data: toBase64(blobs.get(id)!) })),
        };
      },
    };

    const store = new GrokBuildBlobStore();
    const turns = await store.loadTurns(client, 'sess-1', [agentTurn.id, shellTurn.id]);

    assert.equal(turns.length, 2);
    assert.equal(turns[0].kind, 'agent');
    assert.equal(turns[0].routedModelDisplayName, 'Grok 4.7');
    assert.equal(turns[0].userMessage?.text, 'Dereferenced prompt text from text_blob_id');
    assert.equal(turns[0].userMessage?.mode, 'PLAN');
    assert.equal(turns[0].steps.length, 2);
    assert.equal(turns[0].steps[0].kind, 'thinking');
    assert.equal(turns[0].steps[1].kind, 'assistant');

    assert.equal(turns[1].kind, 'shell');
    assert.equal(turns[1].command, 'pwd');
    assert.equal(turns[1].output, '/repo\n');
    assert.equal(turns[1].exitCode, 0);

    // Hop 1 (turns), Hop 2 (userMsg + steps + shellCmd + shellOut combined), Hop 3 (text_blob_id)
    assert.equal(calls.length, 3);
    assert.deepEqual(calls[0], [agentTurn.id, shellTurn.id]);
    assert.deepEqual(calls[1], [userMsg.id, thinkStep.id, replyStep.id, shellCmd.id, shellOut.id]);
    assert.deepEqual(calls[2], [bigText.id]);

    // Second call must hit LRU cache with ZERO RPC calls
    const turns2 = await store.loadTurns(client, 'sess-1', [agentTurn.id, shellTurn.id]);
    assert.equal(calls.length, 3);
    assert.deepEqual(turns2, turns);

    // clear() empties cache so subsequent load re-fetches (Hop 1 shellTurn + Hop 2 shellCmd/shellOut)
    store.clear();
    await store.loadTurns(client, 'sess-1', [shellTurn.id]);
    assert.equal(calls.length, 5);
  });

  it('batches requests exceeding batchSize and loops cleanly when remainingBlobIds is returned', async () => {
    const blobs = new Map<string, Uint8Array>();
    const turnIds: string[] = [];
    for (let i = 0; i < 5; i++) {
      // Agent turn with routed model only (1-hop) so batch counting isolates turn-level batching
      const b = msg(fBytes(1, msg(fString(7, `model-${i}`), fString(10, `um-${i}`))));
      const id = toBase64(sha256Bytes(b));
      blobs.set(id, b);
      turnIds.push(id);
    }

    const receivedBatches: string[][] = [];
    const client: GrokBuildBlobFetcher = {
      async getSessionBlobs(_sessionId, blobIds): Promise<GrokBuildGetBlobsResponse> {
        receivedBatches.push([...blobIds]);
        assert.ok(blobIds.length <= 2, `batch exceeded batchSize=2: ${blobIds.length}`);
        // Server simulates response-size pagination: return only 1 blob per RPC and put the rest in remainingBlobIds
        const [first, ...rest] = blobIds;
        return {
          blobs: first && blobs.has(first) ? [{ blobId: first, data: toBase64(blobs.get(first)!) }] : [],
          remainingBlobIds: rest,
        };
      },
    };

    const store = new GrokBuildBlobStore({ batchSize: 2 });
    const turns = await store.loadTurns(client, 'sess-batch', turnIds);

    assert.equal(turns.length, 5);
    for (let i = 0; i < 5; i++) {
      const turn = turns[i];
      assert.equal(turn.kind, 'agent');
      assert.equal(turn.routedModelDisplayName, `model-${i}`);
      assert.equal(turn.userMessageId, `um-${i}`);
    }
    assert.equal(receivedBatches.length, 5);
    assert.ok(receivedBatches.every(b => b.length <= 2));
  });

  it('degrades missingBlobIds, oversizeBlobIds, and stalled remainingBlobIds gracefully without throwing', async () => {
    const blobs = new Map<string, Uint8Array>();
    const put = (bytes: Uint8Array): { hash: Uint8Array; id: string } => {
      const hash = sha256Bytes(bytes);
      const id = toBase64(hash);
      blobs.set(id, bytes);
      return { hash, id };
    };

    const missingTextHash = sha256Bytes(new TextEncoder().encode('missing-text'));
    const missingTextId = toBase64(missingTextHash);
    const oversizeStepHash = sha256Bytes(new TextEncoder().encode('oversize-step'));
    const oversizeStepId = toBase64(oversizeStepHash);
    const missingStepHash = sha256Bytes(new TextEncoder().encode('missing-step'));
    const missingStepId = toBase64(missingStepHash);
    const okStep = put(msg(fBytes(1, msg(fString(1, 'Survived!')))));

    const userWithMissingText = put(msg(
      fString(2, 'um-missing-text'),
      fBytes(18, missingTextHash),
    ));
    const healthyTurnWithPartialBlobs = put(msg(fBytes(1, msg(
      fBytes(1, userWithMissingText.hash),
      fBytes(2, oversizeStepHash),
      fBytes(2, missingStepHash),
      fBytes(2, okStep.hash),
      fString(10, 'um-missing-text'),
    ))));

    const missingTurnId = toBase64(sha256Bytes(new TextEncoder().encode('missing-turn')));
    const oversizeTurnId = toBase64(sha256Bytes(new TextEncoder().encode('oversize-turn')));
    const stalledTurnId = toBase64(sha256Bytes(new TextEncoder().encode('stalled-turn')));
    const shellCmdOk = put(msg(fString(1, 'cat big.log')));
    const oversizeShellOutHash = sha256Bytes(new TextEncoder().encode('oversize-shell-out'));
    const oversizeShellOutId = toBase64(oversizeShellOutHash);
    const degradedShellTurn = put(msg(fBytes(2, msg(
      fBytes(1, shellCmdOk.hash),
      fBytes(2, oversizeShellOutHash),
    ))));

    const oversizeIds = new Set([oversizeTurnId, oversizeStepId, oversizeShellOutId]);
    const missingIds = new Set([missingTurnId, missingStepId, missingTextId]);

    let rpcCount = 0;
    const client: GrokBuildBlobFetcher = {
      async getSessionBlobs(_sessionId, blobIds): Promise<GrokBuildGetBlobsResponse> {
        rpcCount++;
        const outBlobs: Array<{ blobId: string; data: string }> = [];
        const outMissing: string[] = [];
        const outOversize: string[] = [];
        const outRemaining: string[] = [];
        for (const id of blobIds) {
          if (id === stalledTurnId)
            outRemaining.push(id);
          else if (oversizeIds.has(id))
            outOversize.push(id);
          else if (missingIds.has(id))
            outMissing.push(id);
          else if (blobs.has(id))
            outBlobs.push({ blobId: id, data: toBase64(blobs.get(id)!) });
        }
        return {
          blobs: outBlobs,
          missingBlobIds: outMissing,
          oversizeBlobIds: outOversize,
          remainingBlobIds: outRemaining,
        };
      },
    };

    const store = new GrokBuildBlobStore();
    const turns = await store.loadTurns(client, 'sess-degrade', [
      missingTurnId,
      oversizeTurnId,
      stalledTurnId,
      healthyTurnWithPartialBlobs.id,
      degradedShellTurn.id,
    ]);

    assert.ok(rpcCount < 10, `must not infinite-loop on stalled remainingBlobIds (rpcCount=${rpcCount})`);
    assert.equal(turns.length, 5);

    // Missing & oversize turns degrade to placeholders
    assert.equal(turns[0].kind, 'agent');
    assert.equal(turns[0].degraded, 'missing');
    assert.equal(turns[1].kind, 'agent');
    assert.equal(turns[1].degraded, 'oversize');
    assert.equal(turns[2].kind, 'agent');
    assert.equal(turns[2].degraded, 'missing');

    // Healthy turn preserves ok step while degrading missing text_blob_id + oversize/missing steps
    const t3 = turns[3];
    assert.equal(t3.kind, 'agent');
    assert.equal(t3.userMessage?.degraded, 'missing');
    assert.ok(t3.userMessage && t3.userMessage.text.length > 0);
    assert.equal(t3.steps.length, 3);
    assert.equal(t3.steps[0].kind, 'tool');
    assert.equal(t3.steps[0].degraded, 'oversize');
    assert.equal(t3.steps[1].kind, 'tool');
    assert.equal(t3.steps[1].degraded, 'missing');
    assert.equal(t3.steps[2].kind, 'assistant');
    assert.equal(t3.steps[2].text, 'Survived!');

    // Shell turn with oversize shell_output degrades output gracefully while keeping command
    const t4 = turns[4];
    assert.equal(t4.kind, 'shell');
    assert.equal(t4.command, 'cat big.log');
    assert.equal(t4.degraded, 'oversize');
    assert.match(t4.output, /too large/i);
  });

  it('evicts least-recently-used entries when maxEntries or maxBytes is exceeded', async () => {
    const blobs = new Map<string, Uint8Array>();
    const makeSingleHopTurn = (label: string, payloadLen = 8): string => {
      const b = msg(fBytes(1, msg(fString(7, label), fString(10, 'x'.repeat(payloadLen)))));
      const id = toBase64(sha256Bytes(b));
      blobs.set(id, b);
      return id;
    };

    const fetched: string[][] = [];
    const client: GrokBuildBlobFetcher = {
      async getSessionBlobs(_sessionId, blobIds) {
        fetched.push([...blobIds]);
        return {
          blobs: blobIds
            .filter(id => blobs.has(id))
            .map(id => ({ blobId: id, data: toBase64(blobs.get(id)!) })),
        };
      },
    };

    // 1. maxEntries eviction with LRU promotion
    const idA = makeSingleHopTurn('A');
    const idB = makeSingleHopTurn('B');
    const idC = makeSingleHopTurn('C');
    const byEntries = new GrokBuildBlobStore({ maxEntries: 2 });

    await byEntries.loadTurns(client, 's', [idA, idB]);
    assert.equal(fetched.length, 1);

    // Touch A so B becomes least-recently-used
    await byEntries.loadTurns(client, 's', [idA]);
    assert.equal(fetched.length, 1);

    // Load C → must evict B, keeping A and C
    await byEntries.loadTurns(client, 's', [idC]);
    assert.equal(fetched.length, 2);

    // A and C are cached (0 new RPCs)
    await byEntries.loadTurns(client, 's', [idA, idC]);
    assert.equal(fetched.length, 2);

    // B was evicted (triggers 1 RPC)
    await byEntries.loadTurns(client, 's', [idB]);
    assert.equal(fetched.length, 3);
    assert.deepEqual(fetched[2], [idB]);

    // 2. maxBytes eviction
    fetched.length = 0;
    const big1 = makeSingleHopTurn('big1', 80);
    const big2 = makeSingleHopTurn('big2', 80);
    const huge = makeSingleHopTurn('huge', 220); // exceeds maxBytes=150 on its own
    const byBytes = new GrokBuildBlobStore({ maxEntries: 100, maxBytes: 150 });

    await byBytes.loadTurns(client, 's', [big1]);
    await byBytes.loadTurns(client, 's', [big2]);
    // big1 (~90B) + big2 (~90B) > 150B → big1 must be evicted, big2 kept
    assert.equal(fetched.length, 2);

    await byBytes.loadTurns(client, 's', [big2]);
    assert.equal(fetched.length, 2);

    await byBytes.loadTurns(client, 's', [big1]);
    assert.equal(fetched.length, 3);
    assert.deepEqual(fetched[2], [big1]);

    // Single blob larger than maxBytes decodes cleanly without evicting cache or throwing
    const hugeTurns = await byBytes.loadTurns(client, 's', [huge]);
    assert.equal(hugeTurns.length, 1);
    assert.equal(hugeTurns[0].kind, 'agent');
    assert.equal(hugeTurns[0].routedModelDisplayName, 'huge');

    // big1 stayed cached because huge (> maxBytes) did not evict existing entries
    const countBefore = fetched.length;
    await byBytes.loadTurns(client, 's', [big1]);
    assert.equal(fetched.length, countBefore);
  });

  it('deduplicates repeated blob IDs, degrades missing user_message & oversize text_blob_id, and honors AbortSignal', async () => {
    const blobs = new Map<string, Uint8Array>();
    const put = (bytes: Uint8Array): { hash: Uint8Array; id: string } => {
      const hash = sha256Bytes(bytes);
      const id = toBase64(hash);
      blobs.set(id, bytes);
      return { hash, id };
    };

    const missingUserHash = sha256Bytes(new TextEncoder().encode('missing-user'));
    const missingUserId = toBase64(missingUserHash);
    const oversizeTextHash = sha256Bytes(new TextEncoder().encode('oversize-text'));
    const oversizeTextId = toBase64(oversizeTextHash);
    const sharedStep = put(msg(fBytes(1, msg(fString(1, 'Shared reply')))));

    const userWithOversizeText = put(msg(
      fString(2, 'um-oversize'),
      fBytes(18, oversizeTextHash),
    ));
    const turnMissingUser = put(msg(fBytes(1, msg(
      fBytes(1, missingUserHash),
      fBytes(2, sharedStep.hash),
      fString(10, 'um-missing'),
    ))));
    const turnOversizeText = put(msg(fBytes(1, msg(
      fBytes(1, userWithOversizeText.hash),
      fBytes(2, sharedStep.hash),
      fString(10, 'um-oversize'),
    ))));

    const requestedBatches: string[][] = [];
    let receivedSignal: AbortSignal | undefined;
    const client: GrokBuildBlobFetcher = {
      async getSessionBlobs(_sessionId, blobIds, opts) {
        requestedBatches.push([...blobIds]);
        receivedSignal = opts?.signal;
        return {
          blobs: blobIds.filter(id => blobs.has(id)).map(id => ({ blobId: id, data: toBase64(blobs.get(id)!) })),
          missingBlobIds: blobIds.filter(id => id === missingUserId),
          oversizeBlobIds: blobIds.filter(id => id === oversizeTextId),
        };
      },
    };

    const store = new GrokBuildBlobStore();
    const ac = new AbortController();
    const turns = await store.loadTurns(
      client,
      'sess-dedup',
      [turnMissingUser.id, turnOversizeText.id, turnMissingUser.id],
      { signal: ac.signal },
    );

    assert.equal(receivedSignal, ac.signal);
    assert.equal(turns.length, 3);
    // Hop 1 deduplicated duplicate turnMissingUser.id
    assert.deepEqual(requestedBatches[0], [turnMissingUser.id, turnOversizeText.id]);
    // Hop 2 deduplicated sharedStep.id across both turns
    assert.equal(requestedBatches[1].filter(id => id === sharedStep.id).length, 1);

    assert.equal(turns[0].kind, 'agent');
    assert.equal(turns[0].userMessage?.degraded, 'missing');
    assert.equal(turns[0].userMessage?.messageId, 'um-missing');
    assert.equal(turns[1].kind, 'agent');
    assert.equal(turns[1].userMessage?.degraded, 'oversize');
    assert.match(turns[1].userMessage?.text ?? '', /too large/i);

    // Pre-aborted AbortSignal rejects immediately without RPC
    const aborted = new AbortController();
    aborted.abort(new Error('cancelled-by-caller'));
    const beforeCalls = requestedBatches.length;
    await assert.rejects(
      () => store.loadTurns(client, 'sess-dedup', [turnMissingUser.id], { signal: aborted.signal }),
      /cancelled-by-caller/,
    );
    assert.equal(requestedBatches.length, beforeCalls);
  });
});
