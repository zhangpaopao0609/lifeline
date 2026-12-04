/**
 * `jetbrains` 槽：IntelliJ IDEA 里的 CodeBuddy 插件（coding-copilot-jetbrains）。
 *
 * 与 `vscode` 槽的关系：两者都是「宿主进程 + 同一个 coding-copilot webview」，
 * 磁盘历史结构也完全一样（只是 hostDir 从 `VSCode/` 换成 `JetBrains/`），
 * 所以 extractor / executor / DOM 契约全部复用 CodeBuddy 那一套。
 *
 * 两个关键差别：
 *  1. **只有一条 CDP 连接**。VSCode 有 Electron workbench（主连接）+ webview
 *     （第二条 live 连接）；IDEA 的 JCEF 直接把 webview 当页面暴露，没有
 *     workbench.html。所以这里不跑 `attachCodingCopilot` 的双连接状态机，
 *     而是把 bridge 已连上的那个 client 直接交给 extractor / executor。
 *  2. **绝不自动重启**。JCEF 调试端口要用户改 `idea.properties` 并重启一次
 *     IDEA 才会出现；agent 退出/重开一个正在编辑的 IDE 会丢未保存的工作。
 *     relauncher 只回报一个可操作的 hint，让控制台给出照抄即可的两行配置。
 *
 * 读取历史与发送命令是两条链路：历史走磁盘分片（只读也永远可用），
 * 发送 / 切会话 / 审批走 JCEF CDP 注入。端口没开时槽仍然存在，历史照常可见。
 */

import type { CdpRelauncher } from '../../cdp/bridge.js';
import type { IdeDriver, LiveSlotHandle } from '../types.js';
import {
  isJetBrainsChatPage,
  pickJetBrainsChatTarget,
} from '../../cdp/bridge.js';
import { jetbrainsActivePortCandidates } from '../../cdp/endpoint.js';
import { cdpPortFromUrl } from '../../cdp/relaunch-engine.js';
import { codeBuddyHostShardExists, tryOpenCodeBuddyAdapter } from '../../content-runtime.js';
import {
  JCEF_DEBUG_SETUP_LINES,
  JETBRAINS_APP_NAMES,
  jetbrainsDebugConfigured,
  jetbrainsPluginInstalled,
} from '../../jetbrains-host.js';
import { CodeBuddyExecutor } from '../codebuddy/executor.js';
import { CodeBuddyExtractor } from '../codebuddy/extractor.js';

/** IDEA 不是我们能安全退出/重开的东西：只回报原因，不采取任何动作。 */
const NO_RESTART_RELAUNCHER: CdpRelauncher = {
  maybeRelaunch: async () => 'skipped-jcef-debug-off',
};

function hintIfDebugOff(): void {
  if (jetbrainsDebugConfigured())
    return;
  console.warn(
    `[jetbrains] 尚未固定 JCEF 调试端口：历史会话仍可只读查看，但手机端发消息需要在 idea.properties 加 ${JCEF_DEBUG_SETUP_LINES.join(' 和 ')}，`
    + '然后重启一次 IntelliJ IDEA（agent 不会自行重启 IDE）',
  );
}

export const jetbrainsDriver: IdeDriver = {
  kind: 'jetbrains',

  cdpUrlOf: config => config.jetbrainsCdpUrl,
  portCandidates: () => jetbrainsActivePortCandidates(),
  // JCEF 没有 argv.json：端口来自 idea.properties（用户侧）或 DevToolsActivePort。
  // 保持空数组，卸载逻辑就不会去删一个根本不存在、也不归我们写的文件。
  argvPaths: () => [],

  hasLiveApp(exists, home, platform, env) {
    return jetbrainsPluginInstalled({ exists, home, platform, env });
  },

  // 存在性门控：没装插件且没显式指定端口的机器不该多一个死槽。
  // 内容门控是分开的（下面 hasContent），只恢复了数据目录的机器仍能只读。
  isEnabled: () => jetbrainsPluginInstalled() || Boolean(process.env.JETBRAINS_CDP_URL?.trim()),

  bridgeOptions() {
    hintIfDebugOff();
    return {
      // JCEF target 的 title 由插件自己给，没有 Electron 的 " - Visual Studio Code"
      // 后缀；不传后缀，parseCdpTitle 直接返回原标题。
      titleSuffixes: [],
      appNames: [...JETBRAINS_APP_NAMES],
      pickTarget: pickJetBrainsChatTarget,
      isWindowPage: isJetBrainsChatPage,
      relauncher: NO_RESTART_RELAUNCHER,
    };
  },

  openDiskAdapter: opts => tryOpenCodeBuddyAdapter(undefined, { ...opts, ide: 'jetbrains' }),
  hasContent: () => codeBuddyHostShardExists('jetbrains'),
  capabilities: { getPlanFull: false },

  windowMonitor: { otherWindowsRequireWsUrl: false },

  createExtractor(ctx) {
    return new CodeBuddyExtractor(ctx.onExtraction);
  },

  createExecutor(_ctx) {
    return new CodeBuddyExecutor({ allowNativeChat: false });
  },

  /**
   * 单连接：bridge 连上的就是 chat webview 本身。
   * `setWorkbenchClient` 也指向同一个 client——新建会话「+」等少数命令会在
   * workbench 上点，JCEF 里没有独立 workbench，落到同一个 document 即可。
   */
  attachLive(slot: LiveSlotHandle): void {
    const client = slot.cdp.getClient();
    if (!client) {
      slot.stateManager.setLiveIssue({
        kind: 'attach-failed',
        scope: 'live',
        cdpUrl: slot.currentCdpUrl(),
        port: cdpPortFromUrl(slot.currentCdpUrl()),
        detail: 'JCEF webview 已连接但拿不到 CDP client',
        at: slot.now(),
        endpointSource: slot.endpointSource(),
      });
      return;
    }
    slot.stateManager.setLiveIssue(null);
    slot.extractor.start(client, slot.pollIntervalMs);
    slot.executor.setClient(client);
    if (slot.executor instanceof CodeBuddyExecutor)
      slot.executor.setWorkbenchClient(client);
  },

  detachLive(slot: LiveSlotHandle): void {
    slot.extractor.stop();
    slot.executor.setClient(null);
    if (slot.executor instanceof CodeBuddyExecutor)
      slot.executor.setWorkbenchClient(null);
    slot.stateManager.setLiveIssue(null);
  },

  async waitUntilReady(slot: LiveSlotHandle): Promise<boolean> {
    const buddy = slot.executor;
    if (!(buddy instanceof CodeBuddyExecutor) || typeof buddy.isReady !== 'function')
      return true;
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      if (buddy.isReady())
        return true;
      await new Promise(r => setTimeout(r, 50));
    }
    return buddy.isReady();
  },
};
