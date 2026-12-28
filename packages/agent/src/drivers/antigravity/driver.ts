import type { HubApiIdeDriver } from '../types.js';
import type { HubDaemon } from './discovery.js';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { getHubContext } from './context.js';
import { discoverAntigravityHub } from './discovery.js';
import { createHubSlot } from './slot.js';
import { AntigravitySource } from './source.js';

/**
 * Whether the Antigravity GUI is installed or a live Hub daemon is running here.
 *
 * App-bundle paths are measured on macOS; non-default install locations and
 * other platforms still activate whenever a live `hub_*.json` daemon is
 * discovered, matching `lifeline status`.
 */
export function hubInstalled(
  exists: (path: string) => boolean = existsSync,
  home: string = homedir(),
  platform: NodeJS.Platform = process.platform,
  discover?: () => HubDaemon | null,
): boolean {
  if (platform === 'darwin' && (
    exists('/Applications/Antigravity.app')
    || exists(join(home, 'Applications', 'Antigravity.app'))
  )) {
    return true;
  }
  const probe = discover ?? (
    exists === existsSync && home === homedir() && platform === process.platform
      ? discoverAntigravityHub
      : () => null
  );
  return probe() !== null;
}

/**
 * The `antigravity` slot is driven over the Hub's local JSON API (HTTPS or
 * loopback HTTP on Hub 2.43+), not CDP/DOM: this driver exists so the disk
 * projection and routing gates have a registry entry, while `createHubSlot`
 * owns the runtime.
 *
 * Both gates follow the installed app bundle, so a machine without the Hub
 * gains no phantom rail row (and no poller waiting on an app that is absent).
 */
export const antigravityDriver: HubApiIdeDriver = {
  kind: 'antigravity',
  transport: 'hub-api',

  isEnabled: () => hubInstalled(),
  hasContent: () => hubInstalled(),

  hasLiveApp(exists, home, platform) {
    return hubInstalled(exists, home, platform);
  },

  openDiskAdapter: opts => new AntigravitySource(getHubContext('antigravity'), opts),
  capabilities: { getPlanFull: false },
  createSlot: opts => createHubSlot(opts),
};
