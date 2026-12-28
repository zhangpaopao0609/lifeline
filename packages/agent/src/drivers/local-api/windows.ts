import type { ChatTab } from '@lifeline/protocol';
import { basename, dirname } from 'node:path';

export const HUB_WINDOW_ID = 'hub';
export const HUB_WORKSPACE_PREFIX = 'hub:ws:';
export const HUB_UNGROUPED_TITLE = '未归属项目';

const DEFAULT_FALLBACK_TITLE = 'Antigravity Hub';
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface WindowBucket {
  id: string;
  projectId?: string;
  workspacePath?: string;
  tabs: ChatTab[];
}

export function resolveBucketTitles(
  buckets: WindowBucket[],
  hasGroupedProject: boolean,
  defaultTitle = DEFAULT_FALLBACK_TITLE,
): Map<string, string> {
  const baseById = new Map<string, string>();
  const baseCounts = new Map<string, number>();

  for (const bucket of buckets) {
    let base: string;
    if (bucket.id === HUB_WINDOW_ID) {
      base = hasGroupedProject ? HUB_UNGROUPED_TITLE : defaultTitle;
    }
    else if (bucket.workspacePath !== undefined) {
      base = basename(bucket.workspacePath) || bucket.workspacePath;
    }
    else {
      base = fallbackProjectTitle(bucket.projectId ?? bucket.id);
    }
    baseById.set(bucket.id, base);
    baseCounts.set(base, (baseCounts.get(base) ?? 0) + 1);
  }

  const withParent = new Map<string, string>();
  const parentCounts = new Map<string, number>();
  for (const bucket of buckets) {
    const base = baseById.get(bucket.id) ?? defaultTitle;
    let label = base;
    if ((baseCounts.get(base) ?? 0) > 1 && bucket.workspacePath !== undefined) {
      const parent = basename(dirname(bucket.workspacePath));
      if (parent && parent !== '.' && parent !== '/')
        label = `${parent}/${base}`;
    }
    withParent.set(bucket.id, label);
    parentCounts.set(label, (parentCounts.get(label) ?? 0) + 1);
  }

  const resolved = new Map<string, string>();
  for (const bucket of buckets) {
    const label = withParent.get(bucket.id) ?? defaultTitle;
    if ((parentCounts.get(label) ?? 0) > 1 && bucket.projectId) {
      resolved.set(bucket.id, `${label} (${bucket.projectId.slice(0, 8)})`);
    }
    else {
      resolved.set(bucket.id, label);
    }
  }
  return resolved;
}

function fallbackProjectTitle(projectId: string): string {
  if (UUID_PATTERN.test(projectId) || projectId.length > 24)
    return `项目 ${projectId.slice(0, 8)}`;
  return `项目 ${projectId}`;
}
