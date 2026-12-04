# IDE Drivers（agent 侧的可插拔 IDE 适配层）

[English](../ide-drivers.md) | **简体中文**

## 拓扑

```
index.ts（遍历 registeredDrivers() 组装）
  └─ createIdeSlot(kind)            ← 纯骨架：查 DRIVERS[kind]，生命周期唯一
       ├─ driver.bridgeOptions()     CDP 桥差异（titleSuffixes/appNames/relauncher）
       ├─ driver.createExtractor()   DOMExtractor | CodeBuddyExtractor
       ├─ driver.createExecutor()    CommandExecutor | CodeBuddyExecutor
       ├─ driver.attachLive(handle)  连上后怎么接活态（差异最深处）
       └─ WindowMonitor              kind + driver.windowMonitor（声明式差异）
```

**一个 driver = 一种 IDE 的全部接线**：`cdpUrlOf`（config 字段映射）、`portCandidates`（DevToolsActivePort 发现）、`argvPaths`（CLI 写 argv.json）、`hasLiveApp`（探测，**只做安静策略绝不做闸门**）、`openDiskAdapter`（磁盘会话源：cursor SQLite / codebuddy JSON）、`capabilities`（命令能力矩阵，如 `getPlanFull`）。

## 关键设计决策（改的时候别推翻）

1. **活态连接策略整体归 driver，不做钩子回调**：CodeBuddy 是双连接模型——workbench CDP 之外，活态走 coding-copilot webview 的直连 `CdpClient`，带代际（liveGen）与 `nextReconnectDelay` 退避自愈（引擎在 `cdp/relaunch-engine.ts`）。这套状态机留在 slot 里只会重新长出 `kind ===` 分叉，所以整段搬进 `drivers/codebuddy/driver.ts`。Cursor 的 `attachLive` 就三行（直挂 workbench client）。
2. **per-slot 状态用 WeakMap**：driver 是单例，live 状态（gen/重试/客户端）挂 driver 实例会串槽——`codebuddy/driver.ts` 的 `liveStates = new WeakMap<LiveSlotHandle, LiveState>()`。测试建多个同 kind 槽互不干扰。
3. **driver 经 `LiveSlotHandle` 操作面驱动活态**，不碰 slot 私有状态——操作面（cdp / stateManager / extractor / executor / currentCdpUrl / 测试钩子）由 `createIdeSlot` 组装时构建，`CreateIdeSlotOptions` 的测试钩子原样透传。
4. **window-monitor 只外提声明式差异**：wsUrl 过滤（`otherWindowsRequireWsUrl`）进了 driver；`pollWindowParallel` 派发与 `extractFromClient` 防御保留在 monitor 内部（`pollCodeBuddyWindow` 深度绑定 monitor 私有状态，外提接口爆炸；新 IDE 本就需要新的窗口轮询实现）。
5. **connection:status 是 per-ide 的**：agent 按 driver 各报各的（payload 带 `ide`），server `applyConnection` 写对应槽；老 agent（≤0.1.72）不带 `ide` 回落 cursor 槽。旧的 `reportsConnectionStatus` quirk（只报 cursor）已废除。

## 加新 IDE 的清单

1. `packages/protocol/src/wire.ts`：`IDE_KINDS` 加一项（类型/zod/标签/清单全部自动扩散）
2. `packages/agent/src/drivers/<kind>/`：一个目录装下该 IDE 的全部实现——`driver.ts`（探测、端口、argv、磁盘源、capabilities 接线）+ `extractor.ts` / `executor.ts` / `live.ts` / `relaunch.ts` 等（**IDE 本身的差异实现，躲不掉**；结构对照 `cursor/` 与 `codebuddy/`，两边对称）
3. `drivers/index.ts`：注册
4. `window-monitor.ts`：该 IDE 的窗口轮询实现（见决策 4）
5. CLI 的 argv ensure/remove 若该 IDE 需要（函数层表驱动）
6. server 侧零改动（`Partial<Record<IdeKind, …>>` 已扩散）

## JetBrains / IntelliJ IDEA 槽（`jetbrains`，2026-12-04）

CodeBuddy 的 IDEA 插件（`coding-copilot-jetbrains`）是单独的宿主槽，不是 `codebuddy` 的一个 host 后缀。实测 IDEA 2025.3.1 + 插件 4.12：

- **聊天面板是 JCEF webview**（`idea.log` 里的 `WebviewBrowser` / `JcefEnvironmentConfigurator`），`fusion` 进程只走 stdio，没有可注入的 HTTP 通道；能读写 DOM 的只有 JCEF 自带的 DevTools（CDP）。
- **磁盘历史与 VSCode 分片同构**：`<CodeBuddyExtension/Data>/<uid>/JetBrains/<workspaceId>/history/<bucket>/` 里同样是 `{ conversations: [...] }` + `index.json` + `messages/<id>.json`，`probe().versionMismatch === false`。因此只给 `CodeBuddyAdapter` 加一个 `JetBrains` hostDir，不写新适配器；`codeBuddyHostShardExists('jetbrains')` 是内容门控，`session:get` 在端口没开时也照常只读可用。
- **只有一条 CDP 连接**：JCEF 没有 `workbench.html`，`isWorkbenchPage` 恒为 false。`probe.ts` 对 `jetbrains` 改用 `isJetBrainsChatPage`（`type: page` + 有 ws + 非 `devtools://`），`CDPBridgeOptions.pickTarget` / `isWindowPage` 由 driver 注入 `pickJetBrainsChatTarget` / `isJetBrainsChatPage`；`attachLive` 不跑 CodeBuddy 的双连接状态机，直接把 bridge 已连上的 client 交给 extractor / executor。**其余槽完全走原路径**（`pickTarget` / `isWindowPage` 不传即默认）。
- **绝不自动重启 IDEA**：JCEF 调试端口要用户改 `idea.properties` 并重启一次才会出现；退出/重开一个正在编辑的 IDE 会丢未保存的工作。`relauncher` 固定返回 `skipped-jcef-debug-off`，`cdp-bridge` 报出可操作提示后走安静 30s 轮询，控制台文案在 `web/src/lib/cdp-issue-copy.ts`。
- **端口发现**：`jetbrains-host.ts` 只读本机文件——`JETBRAINS_CDP_URL` > `idea.properties` 的 `ide.browser.jcef.debug.port` > 缺省 `9227`（9222/9223/9225/9226 已被其它槽占，9224 跳过）；随机端口模式由 `resolveEndpoint` 读 `jcef_cache/DevToolsActivePort`。插件存在性门控是 `<配置目录>/plugins/coding-copilot-jetbrains`。

用户侧一次性配置（**Help → Edit Custom Properties**，然后重启一次 IDEA）：

```properties
ide.browser.jcef.debug.port=9227
ide.browser.jcef.debug.port.random.enabled=false
```

端口只监听回环地址；不要把它暴露到局域网。装好前历史会话仍可在手机端只读查看，装好后 `command:send_message` / 切会话 / 审批与 VSCode 槽走同一套 CodeBuddy DOM 逻辑。

## 踩坑（判据）

- **runtime 回调签名带 `ide` 参数位**：`ContentLiveRuntime` 的 onSessionFull/Append/Patch/Sync 是 `(sessionId, messages, ide, seq)`——runtime 自己传 `adapter.ide`，别用外层循环变量遮蔽（等价但少了参数位会 TS 报错）。
- **`ContentSource.close()` 是可选方法**：调用要 `adapter.close?.()`。
- **`CursorWindow['kind']` 可选**（`kind?`）：driver 接口的 windowKind 标注用 `WindowKind`，调用方自己 `?? 'project'` 兜底。
- **extractor 回调的 errorMessage 是 `string | null | undefined`**：工厂上下文类型按此标注。
- **Electron Fuse 关闭远程调试时绝不退出/重启 IDE**（实测 2026-11-25，Cursor 3.32.4 正式版，Electron 43.8.9）：正式版将 Electron v1 Fuse 第 3 位（`EnableNodeCliInspectArguments`）由 `'1'` 翻为 `'0'`，且 `out/main.js` 新增 `electronFuses.js` 启动校验——传入 `--remote-debugging-port`、`--remote-debugging-pipe` 或 `--inspect*` 时立刻打印报错并 `process.exit(1)`。若继续退出重拉会导致 Cursor 反复被关掉且拉不起来。`cdp/electron-fuses.ts` 以分块只读方式检查目标二进制（macOS 扫 `Electron Framework`，Windows 扫 `Cursor.exe`，按 `(mtimeMs, size)` 缓存、无法读取时 fail-open），`relaunch-engine.ts` 在 `isUpdaterRunning()` 之后、`graceMs`/冷却之前检查 `isCdpDisabled()` → 返回 `skipped-cdp-disabled`（一次都不退，控制台提示已降级只读，安静 30s 轮询；磁盘适配器照常投影历史记录，降级回开启 Fuse 的版本时缓存自动失效恢复自愈）。
- **Cursor Agents Window 把消息头搬进了 `composerConvHeaders` 分块**（实测 2026-10-31，Windows Cursor，`state.vscdb` 三张表：`ItemTable` / `composerHeaders` / `cursorDiskKV`）：新形态会话的 `composerData.fullConversationHeadersOnly` 是**空数组**、`conversationMap` 是空对象，头改存 `cursorDiskKV` 的 `composerConvHeaders:<composerId>:<6 位补零 chunk>`（`chunkSize` 256 条一块），由 `composerData.headerLog {chunkSize, chunkCount, count, generation}` 指路；正文仍是老 key `bubbleId:<sid>:<bid>`，分块头里的 `bubbleId` 直接带 `/s:N` 后缀，正好等于正文 key 的后半段。老会话的内联数组还在，且**两者 `_v` 都是 18**——不能按版本号分支，只能看 `headerLog`。只读内联数组 → 列表有条目、点开「会话为空」。`cursor-adapter.ts` 的 `readHeaders()` 是唯一入口（按 `chunkCount` 截掉 trim 遗留的陈旧尾块；chunk 还没落地时回退内联数组）。
- **composer 附件走 `command:send_message`，不走上传接口。** 字节以 base64 放在命令载荷里，agent 写到 `~/.lifeline/uploads` 后二选一：原生粘贴给 IDE，或把本地路径打进 prompt。`commandPayloadSchema` 是普通 `z.object`，旧版 server 或 agent 会把 `attachments` **静默剥掉**而文字照发——消息到了、文件没了。三端必须一起升（见 `packages/agent/src/attachments.ts` 与 `packages/protocol/src/attachments.ts`）。
- **粘贴打的是「前台」那个 composer，所以 `landOnOpenChat` 必须跑在 `materializeAttachments` 之前**（`command-router.ts`）：反过来的话文件粘进上一个会话、文字发进这一个。原生粘贴的成功判据是 composer 里**附件节点数真的增加**，绝不看 `preventDefault`——编辑器会吞掉一个它保不住的粘贴。只吃进一部分（4 个里 2 个）按失败处理，改走路径文本：模型看不见的 chip 比一条能读的路径更糟。别把判据放宽成「IDE 没报错」。
- **`preserveComposer` 的含义是编辑器里已经躺着原生附件。** 不要再来一遍「全选 + 重打」：`codebuddy/executor.ts` 在纯附件发送时跳过 insert，`cursor/executor.ts` 保留 chip 节点。重打会删掉附件，消息带着文字发出去、文件没了。
- **Cursor 侧边栏「运行中」图标是 glass 点阵 loader**（CDP 实测 2026-10-10，Cursor 3.24.9）：运行中的会话行，前导图标是 `.agent-sidebar-cell-icon .ui-dot-grid-loader[data-shape="sine_3x3"]`（与 Agents 窗口的行同一个组件）；**旧 `.spinning-loader` / `.cursor-icon-modifier-spin` 在项目窗口里已不再出现**。`cursor/extractor.ts` 的 `cellIsRunning` 漏掉它就报 `active`，而 web 侧「行状态优先于窗口级 live」（`hasRowStatus`）→ 顶部写"空闲"、composer 不锁（用户反馈：会话明明在跑）。判定必须限定在 `.agent-sidebar-cell-icon` 槽位内：已完成行那里是 `.ui-agent-status-dot[data-variant=done-seen]`，不要把它当 running。
- **CodeBuddy 还能以 VSCode 插件形态运行，所有 VSCode 相关行为都必须过插件门控**（实测 2026-11-03，VSCode + `tencent-cloud.coding-copilot`）：coding-copilot 面板本质是扩展 webview，所以同一个 `codebuddy` IDE 种类即可覆盖两种宿主 —— webview DOM 相同（extractor/executor 零改动）、历史根目录同为 `CodeBuddyExtension/Data`（插件写在 `<uid>/VSCode/`，IDE 写在 `<uid>/CodeBuddyIDE/`，adapter 两者都扫）。**2026-11-04 已对真实 VSCode 1.144.1 端到端实测**（临时 `--user-data-dir` 实例）：插件 webview 的 CDP target URL 形如 `vscode-webview://<hash>/index.html?...&extensionId=Tencent-Cloud.coding-copilot&...` —— 原版 VSCode 把扩展身份编码在 query 参数里（CodeBuddy IDE fork 则直接用 origin 命名），**两种形态都含小写 `coding-copilot` 子串**，`pickCodingCopilotTarget` 的过滤器无需改动；在该 webview 上真实跑 `dumpCodeBuddyLive` 能取到 Craft/Auto 模式-模型字段（DOM 一致）。另实测：**已有实例在跑时 `open -a "Visual Studio Code" --args --remote-debugging-port=N` 不生效**（单例转发丢参——新进程打了 `DevTools listening` 就退出），这正是 relauncher 必须 quit-first 的原因。差异只在启动/路径，门控是 `vscodeCodeBuddyPluginInstalled()`（`~/.vscode/extensions/tencent-cloud.coding-copilot*`）：**不加门控的话，每台装了裸 VSCode 的机器都会被写 argv 端口、被自愈重启**（VSCode 几乎人手一份，CodeBuddy IDE 不是）。规则：① VSCode 只有通过门控才加入 `isRunning`/quit/open 这个「家族」；② quit 必须记住退的是哪个产品、open 重开**同一个**（退了插件版 VSCode 却拉起 CodeBuddy 比不自愈更糟），并且**只能有单目标**：两个平台都是「有 CodeBuddy 镜像就只退它，否则只退 Code.exe」（Windows 侧是 `pickCodeBuddyQuitImagesWin`）。⚠️「杀哪些」和「等谁退出」必须是同一个集合——`quitProcessWin` 缺省就从被杀列表推导轮询，别另传一个家族谓词：传了之后 `taskkill` 只打到 CodeBuddy、轮询却把还在跑的 `Code.exe` 算进来，quit 永远等不到退出 → `skipped-quit-pending` → Windows 上插件机器永远不自愈；③ 端口/argv 候选列表保持**纯函数**——driver 显式传门控、函数默认「不含 VSCode」，测试才不依赖所在机器（默认走真实 IO 的门控曾让 `codeBuddyArgvCandidates` 在开发机返回 7 条、CI 上 6 条）；④ VSCode 的 argv.json 在**所有**平台都读 `~/.vscode/argv.json`——不像 Cursor/CodeBuddy 在 userDataDir；`removeCodeBuddyCdpArgv` 永远包含它（机器可能在卸载前就删了插件）；⚠️ **写入必须「每个装了的宿主各写一份」，不能「第一个装的产品赢」**（`resolveCodeBuddyArgvPaths`）：那条规则只对 CN/国际版互斥安装成立，VSCode 是**可以同时使用的第二个宿主**——只写独立 IDE 那份时，用户自己打开的 VSCode 永远没调试端口，于是每次都被自愈退出重开。**Linux** 上这份文件照样会写，尽管 agent 在那里从不控制 IDE（只是内容源）——Cursor / CodeBuddy IDE 一直是这个行为，现在扩展到 VSCode 那份；保持不加以让卸载逻辑对称，而且打开 `LIFELINE_LINUX_CDP=1` 后它是真的有用；⑤ probe（`probe.ts`）对 `codebuddy` 把 VSCode 的 workbench/UA 视为「不认识，放行」（自家人），仅对 `cursor` 视为 foreign；⑥ VSCode 窗口标题分隔符在 macOS 是 em dash（` — Visual Studio Code`）——`CODEBUDDY_TITLE_SUFFIXES` 两种横线都收；⑦ **`host` 是展示信息，来自连接的端点、不来自安装清单**：`hostOf`（probe）先看 workbench 的安装路径，其次看 UA（` Code/<n>`）；缺省 = 未知 → 控制台只显示产品名。**绝不能默认成 `ide`**：只有插件的机器会被提示去开一个它没装的程序。插件宿主的自愈/状态文案要说 **VS Code**（`ideSubject`），因为被退掉又重开的就是它。⑧ 端口发现要**走过没人应答的文件，绝不走过有人应答的**：宿主崩溃（而不是干净退出）会把 `DevToolsActivePort` 留在原地，而两个宿主各有一份——停在第一个能读的候选上，双装机器就永远读不到活着的那份，VSCode 每次冷启动都被退出重开。**只有 `no-listener` 才允许继续**（有人应答就采纳，这是 review R3 的教训）；返回给 bridge 的 `fileMtime` **和端点缓存的键**都必须跟着**实际采纳**的那份走：`cdp-bridge` 用它判断「重启后这张文件有没有变」，而第一个候选可能是另一个宿主的残留。⑨ **macOS 上判断「app 在不在跑」绝不能只信 `pgrep`**：2026-11-05 实测，CodeBuddy CN 的主进程对 `pgrep` 完全不可见（`-f "<App>.app/Contents/MacOS/"`、`-f CodeBuddy`、甚至 `-x Electron` 都不命中），而 `ps -axo pid=,command=` 能列出来——同一用户同一会话，Dock 启动和 `open --args` 启动都一样；同机 WorkBuddy 的 `Electron` 进程却能看见。后果：`isCodeBuddyRunning` 对运行中的 IDE 返回 false，家族判定被 VSCode 满足，自愈于是**退掉了 VSCode**，而不是那个没有端口的独立 IDE。所以有 `isDarwinProcessRunning`：`pgrep` 不中就用 `ps` 兜底（5 秒一份快照，所有 pattern 共用）。Windows 不需要对应处理：`tasklist` 按镜像名精确匹配，不依赖 argv。
- **CodeBuddy 5.0 适配约束（多代存储归因、Insiders 门控、keep-alive 作用域与新 DOM 契约）**：
  1. **存储归因与 `sessionSourceKey` 全量重置**：`codebuddy` 槽同时持有 `['codebuddy-ide-4', 'cbc']`（`CODEBUDDY_PROVIDERS`），复合源按 `[jsonl, legacy]` 顺序优先取 JSONL；`codebuddy.db` 存在 `deleted_at` 列时查询加 `AND deleted_at IS NULL` 过滤。发生 `legacy → jsonl` 迁移时，`ContentLiveRuntime` 全生命周期追踪 `sessionSourceKey`（`hasSourceChanged` / `remember` / `sync`），一旦归属子源变化或旧版 watermark 缺 `sourceKey` 必须强制重置为 `session:full`（绝不走 `patch-all` 或 `sync`）。
  2. **`codebuddy-insiders` 存在性门控与孤立槽清理**：`isCodeBuddyInsidersPresent()` 只看 `hasLiveApp` 或 `CODEBUDDY_INSIDERS_CDP_URL`（绝不把残留 `~/.codebuddycn-insiders` / `userDataDir` 当作存在依据），磁盘源仅开 JSONL（`['cbc']`）。agent 注册上报 `routableSlots()`（`drivers` ∪ `contentDrivers()`，绝不报 `registeredDrivers()`）；server `AgentDirectory.register()` 调用 `pruneOrphanedSlots()` 清理 `sessions` / `messages` / `session_seq` 与内存状态及 `missingSessionsAt` 中的废弃槽，并在裁剪时无条件发送 `state:full`；web `recoverSelectedIde()` 在当前 `selectedIde` 消失时自动切换到可用槽。
  3. **5.0 keep-alive `.chat-body-slot--hidden` 与分屏 `.chat-group--focused` 作用域**：5.0 切页保留隐藏 DOM（`.chat-body-slot--hidden`，带 `visibility: hidden` + `inert` 且保留非零 bounding rect），仅靠 `offsetParent`/`getClientRects()` 会误命中隐藏页的输入框和审批。extractor（`paneScopeSel`）、fiber 发送（`FIBER_HELPERS_JS`）、stop、`attach-files.ts` 与 `executor.ts` 必须限定在 `.chat-group--focused .chat-body-slot[data-chat-slot-active="true"]`（回退活动槽 / `root`），显式排除 `[inert], .chat-body-slot--hidden` 与 `visibility: hidden`；`buildSelectorPath` 需加 `${paneScopeSel} ` 后代空格前缀（非 `>`）并用 `CSS.escape()` 转义 CSS Module / 方括号类名。
  4. **5.0 webview 发现与 DOM 契约**：`isUnnamedCodingCopilotTargetUrl` 要求 URL 含空 `extensionId=` 参数（`/[?&]extensionId=(?:&|$)/`）并排除 `extensionId=CodeBuddy.overlay`（两段式选取始终优先具名目标）。5.0 webview DOM 侧：tab 状态识别 `AgentStateIndicator` 类名（`agent-state-running/preparing/summarizing/cancelling/waiting_background_agents/waiting_user_input`）及 `aria-label`（`Running` / `Waiting for confirmation`）；审批支持 `.tool-approval-menu` / `.approval-menu-item`，存在浮动 `highCreditApproval_` 时对双挂载的 `[data-high-credit-inline]` 去重，Bash `<pre>`/`<code>` 命令回退限定在 `.execute-command` 内以免误抓非 Bash 工具，且 `approveAll` 每菜单只点一次并优先单次放行（跳过会话级始终允许）；统一分页问卷 `question-floating-module`（无 `singleQuestion_` / `multiQuestion_` 容器）选项单击选中并从 `pageInfo_` 提取 `totalLabel`（`"N/M"`），web `questionnaireProgressText` 仅对单题且匹配 `/^\d+\s*\/\s*\d+$/` 的 `totalLabel` 显示 `"第 N/M 题"` 以兼容 Cursor（`"1 of 2"`）和 4.x；New Chat 保持宿主隔离，`codebuddy` / `codebuddy-insiders` 启用 `allowNativeChat: true`（在 `#workbench.parts.auxiliarybar` 内以 `.codicon-history` 卫兵防误触），`vscode` 槽固定 `allowNativeChat: false`。
  5. **5.0 的 mode id 与显示标签已分家**：历史 id `craft` 现在显示为 **Standard**（中文：标准 / 標準），下拉还新增 Plan / PTC，并且行上只有 IDE 本地化后的标签（没有 data-id）。web 的 mode 列表由 `dumpCodeBuddyLive` 提供（用 `.chat-body-slot` / `.cb-tab-strip__tab` 或 Standard/PTC 标签识别 5.0，4.x 继续 Craft/Ask），`craft` 统一显示为 Standard 以让勾选态对得上；`command:set_mode` 必须把 canonical id 映射到任一已知标签（`standard/标准/標準/craft`、`plan/计划/計劃`、`ask/仅回答/僅回答`、`ptc`）。绝不能拿原始 `modeId` 去匹配行文本：给 5.0 发 `craft` 匹配不到 "Standard" 行，静默失败后 web 还停在旧 mode。
  6. **工具执行权限与 Agent mode 是两个独立维度**（2026-11-30 经 CodeBuddy CN CDP 实测）：composer 触发器为 `[class*="permission-selector-module_permissionButton"]`，当前标签位于 `permission-selector-module_currentLabel_`；菜单行是 `[class*="permission-selector-module_dropdownItem_"]`（行标签位于 `permission-selector-module_itemLabel_`），选中行内含 `permission-selector-module_checkIcon_`。触发器从活动 `pane` 读取并排除 `[inert], .chat-body-slot--hidden`，portal 菜单行从 `root` 查找；菜单已展开时不重复点击触发器，未命中行时自动收起已打开的菜单。`dumpCodeBuddyLive` 提供 canonical `default` / `full-access` 选项；没有触发器的旧版返回 `permission: null`，因此旧 CodeBuddy 和 Cursor 不显示权限选择器。`command:set_permission_mode` 在协议 schema、command-router 和点击器三层白名单约束为 `PERMISSION_MODES`（`default` | `full-access`），仅匹配 `itemLabel_`（禁止对整行描述文本做 `includes` 模糊匹配），并在执行后触发 `REFRESH_AFTER_EVENTS` 即时刷新；绝不把权限选项混进 `command:set_mode`（mode 与权限可同时存在）。web 切换到 Full Access 前必须二次确认，确认态与串行 pending 按 `(machine, ide)` 隔离，危险高亮使用 `tokens.css` 中未分层的 `.pill-danger` / `.menu-item-danger`（避免 Tailwind v4 `@layer utilities` 被 `.pill`/`.menu-item` 覆盖），pending 时禁用触发器且不得本地乐观写入权限，显示只以真实状态补丁为准。注：此前实机探针仅点击了当前已选中的 Full Access 行（空操作），上线前建议实测一次真实 `Default ↔ Full Access` 切换以确认 CodeBuddy 内部不会弹出二次确认框。
