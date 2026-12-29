import type { CdpIdeDriver, ExecutorFactoryContext, ExtractorFactoryContext } from '../types.js';
import { cursorArgvPath } from '../../../../cli/src/cdp-argv-file.js';
import { cursorActivePortCandidates } from '../../cdp/endpoint.js';
import { getDefaultSelectors } from '../../config.js';
import { tryOpenCursorAdapter } from '../../content-runtime.js';
import { CommandExecutor } from './executor.js';
import { DOMExtractor } from './extractor.js';
import { isLegacyCursorPresent } from './presence.js';
import { createCursorCdpRelauncher, defaultCursorCdpRelaunchDeps } from './relaunch.js';

/**
 * Cursor: single-connection strategy — workbench CDP is everything (extract /
 * execute / window poll all use the bridge client).
 * Strictly gated on legacy Cursor (< 3.32.4) whose Electron inspect fuse is `'enabled'`.
 * Agents overview window differences come from the extractor factory's
 * activeWindowKind.
 */
export const cursorDriver: CdpIdeDriver = {
  kind: 'cursor',

  cdpUrlOf: config => config.cdpUrl,
  isEnabled: () => isLegacyCursorPresent(),
  portCandidates: cursorActivePortCandidates,
  argvPaths: () => [cursorArgvPath()],

  hasLiveApp(exists, home, platform, env) {
    return isLegacyCursorPresent({ exists, home, platform, env });
  },

  bridgeOptions: () => {
    const deps = defaultCursorCdpRelaunchDeps();
    return {
      titleSuffixes: [' - Cursor'],
      appNames: ['Cursor'],
      relauncher: createCursorCdpRelauncher({ deps }),
      // win32 tasklist is synchronous (100ms+, timeout 5s), so loosen the 2s tick.
      quietWake: {
        isRunning: deps.isCursorRunning,
        pollMs: process.platform === 'win32' ? 5_000 : undefined,
      },
    };
  },
  windowMonitor: { otherWindowsRequireWsUrl: true },

  openDiskAdapter: opts => tryOpenCursorAdapter(undefined, opts),
  hasContent: () => isLegacyCursorPresent(),
  capabilities: { getPlanFull: true },

  createExtractor(ctx: ExtractorFactoryContext) {
    return new DOMExtractor(ctx.selectors ?? getDefaultSelectors(), ctx.onExtraction, ctx.activeWindowTitle, {
      activeWindowKind: ctx.activeWindowKind,
    });
  },

  createExecutor(ctx: ExecutorFactoryContext) {
    const executor = new CommandExecutor(ctx.selectors ?? getDefaultSelectors());
    executor.setWindowKindProvider(ctx.windowKindProvider);
    return executor;
  },

  attachLive(slot) {
    const client = slot.cdp.getClient();
    slot.executor.setClient(client);
    if (client)
      slot.extractor.start(client, slot.pollIntervalMs);
  },

  detachLive(slot) {
    slot.executor.setClient(null);
    slot.extractor.stop();
  },

  async waitUntilReady() {
    return true;
  },
};
