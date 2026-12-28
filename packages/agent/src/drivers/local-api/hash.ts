import type { ChatElement } from '@lifeline/protocol';

/** 32-bit unsigned content hash: equal lengths with different statuses must still differ. */
export function stableHash(value: string): number {
  let hash = 0;
  for (let i = 0; i < value.length; i++)
    hash = (Math.imul(hash, 31) + value.charCodeAt(i)) | 0;
  return hash >>> 0;
}

export function buildSizes(messages: ChatElement[]): Map<string, number> {
  const sizes = new Map<string, number>();
  for (const message of messages)
    sizes.set(message.id, stableHash(JSON.stringify(message)));
  return sizes;
}
