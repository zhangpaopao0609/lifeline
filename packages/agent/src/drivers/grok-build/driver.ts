import type { HubApiIdeDriver } from '../types.js';
import { getGrokBuildContext } from './context.js';
import { grokBuildInstalled } from './discovery.js';
import { createGrokBuildSlot } from './slot.js';
import { GrokBuildSource } from './source.js';

/**
 * The `grok-build` slot talks to the local `grok-agents` Connect-RPC daemon
 * over Unix socket / Windows named pipe, not CDP/DOM.
 *
 * Both `isEnabled` and `hasContent` obey `grokBuildInstalled()` (which supports
 * `darwin`, `win32`, and headless `linux` local IPC via app-bundle / exe /
 * `~/.grok/agent-host-daemon` / live-daemon presence, without requiring CDP or
 * `LIFELINE_LINUX_CDP=1`), so machines without Grok Build gain no phantom rail
 * row or idle stream loop.
 */
export const grokBuildDriver: HubApiIdeDriver = {
  kind: 'grok-build',
  transport: 'hub-api',

  isEnabled: () => grokBuildInstalled(),
  hasContent: () => grokBuildInstalled(),

  hasLiveApp(exists, home, platform, env) {
    return grokBuildInstalled(exists, home, platform, env);
  },

  openDiskAdapter: opts => new GrokBuildSource(getGrokBuildContext('grok-build'), {
    ide: 'grok-build',
    includeProcess: opts.includeProcess,
  }),
  capabilities: { getPlanFull: false },
  createSlot: opts => createGrokBuildSlot(opts),
};
