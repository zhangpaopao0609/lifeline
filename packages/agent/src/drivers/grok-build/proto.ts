/**
 * Zero-dependency proto3 wire format reader for Grok Build content-addressed blobs.
 *
 * Handles wire types 0 (varint), 1 (64-bit fixed), 2 (length-delimited), and
 * 5 (32-bit fixed). Malformed or truncated inputs stop parsing safely without
 * throwing, preserving any valid prefix fields already decoded.
 */

export type ProtoWireType = 0 | 1 | 2 | 5;

export interface ProtoField {
  field: number;
  wireType: ProtoWireType;
  varint?: bigint;
  bytes?: Uint8Array;
  fixed32?: number;
  fixed64?: bigint;
}

const MAX_FIELD_NUMBER = 0x1FFF_FFFF;
const utf8Decoder = new TextDecoder('utf-8', { fatal: false });

function readVarint(buf: Uint8Array, start: number): { value: bigint; next: number } | null {
  let value = 0n;
  let shift = 0n;
  let offset = start;
  while (offset < buf.byteLength && shift < 70n) {
    const byte = buf[offset++];
    value |= BigInt(byte & 0x7F) << shift;
    if ((byte & 0x80) === 0)
      return { value: BigInt.asUintN(64, value), next: offset };
    shift += 7n;
  }
  return null;
}

function decodeProtoFieldsInternal(buf: Uint8Array): { fields: ProtoField[]; complete: boolean } {
  const fields: ProtoField[] = [];
  let offset = 0;
  let view: DataView | null = null;

  while (offset < buf.byteLength) {
    const tagRes = readVarint(buf, offset);
    if (!tagRes)
      return { fields, complete: false };
    const tag = tagRes.value;
    offset = tagRes.next;
    if (tag === 0n || tag > 0xFFFF_FFFFn)
      return { fields, complete: false };

    const wireType = Number(tag & 0x7n);
    const field = Number(tag >> 3n);
    if (field <= 0 || field > MAX_FIELD_NUMBER)
      return { fields, complete: false };

    if (wireType === 0) {
      const valRes = readVarint(buf, offset);
      if (!valRes)
        return { fields, complete: false };
      offset = valRes.next;
      fields.push({ field, wireType: 0, varint: valRes.value });
    }
    else if (wireType === 1) {
      if (offset + 8 > buf.byteLength)
        return { fields, complete: false };
      view ??= new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
      fields.push({ field, wireType: 1, fixed64: view.getBigUint64(offset, true) });
      offset += 8;
    }
    else if (wireType === 2) {
      const lenRes = readVarint(buf, offset);
      if (!lenRes)
        return { fields, complete: false };
      offset = lenRes.next;
      const remaining = BigInt(buf.byteLength - offset);
      if (lenRes.value > remaining)
        return { fields, complete: false };
      const len = Number(lenRes.value);
      fields.push({ field, wireType: 2, bytes: buf.subarray(offset, offset + len) });
      offset += len;
    }
    else if (wireType === 5) {
      if (offset + 4 > buf.byteLength)
        return { fields, complete: false };
      view ??= new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
      fields.push({ field, wireType: 5, fixed32: view.getUint32(offset, true) });
      offset += 4;
    }
    else {
      // Deprecated proto2 group wire types (3, 4) or invalid wire types (6, 7).
      return { fields, complete: false };
    }
  }

  return { fields, complete: true };
}

/** Decode all top-level proto3 fields in `buf`; stops safely without throwing on malformed/truncated input. */
export function decodeProtoFields(buf: Uint8Array): ProtoField[] {
  return decodeProtoFieldsInternal(buf).fields;
}

/** Strict variant returning `null` if any trailing/malformed byte prevents full-buffer consumption. */
export function decodeProtoFieldsStrict(buf: Uint8Array): ProtoField[] | null {
  const res = decodeProtoFieldsInternal(buf);
  return res.complete ? res.fields : null;
}

/** Decode raw UTF-8 bytes without throwing on invalid sequences. */
export function decodeUtf8(bytes: Uint8Array): string {
  return utf8Decoder.decode(bytes);
}

/** Return the first decoded field matching `fieldNumber`, or `undefined`. */
export function firstField(fields: readonly ProtoField[], fieldNumber: number): ProtoField | undefined {
  return fields.find(f => f.field === fieldNumber);
}

/** Return all decoded fields matching `fieldNumber` in wire order. */
export function allFields(fields: readonly ProtoField[], fieldNumber: number): ProtoField[] {
  return fields.filter(f => f.field === fieldNumber);
}

/** Read a length-delimited field as a UTF-8 string, or `undefined` if absent/wrong wire type. */
export function readString(field: ProtoField | undefined): string | undefined {
  if (!field || field.wireType !== 2 || field.bytes === undefined)
    return undefined;
  return utf8Decoder.decode(field.bytes);
}

/** Read a length-delimited field as raw bytes, or `undefined` if absent/wrong wire type. */
export function readBytes(field: ProtoField | undefined): Uint8Array | undefined {
  if (!field || field.wireType !== 2 || field.bytes === undefined)
    return undefined;
  return field.bytes;
}

/**
 * Read a varint field as a JavaScript number, interpreting 64-bit two's complement
 * negatives (e.g. negative `int32`/`int64` exit codes) while preserving 64-bit epoch
 * millisecond timestamps accurately.
 */
export function readVarintNumber(field: ProtoField | undefined): number | undefined {
  if (!field || field.wireType !== 0 || field.varint === undefined)
    return undefined;
  return Number(BigInt.asIntN(64, field.varint));
}

/** Read a varint field as a boolean (`varint !== 0n`), or `undefined` if absent/wrong wire type. */
export function readBool(field: ProtoField | undefined): boolean | undefined {
  if (!field || field.wireType !== 0 || field.varint === undefined)
    return undefined;
  return field.varint !== 0n;
}
