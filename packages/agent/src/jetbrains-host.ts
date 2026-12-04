/**
 * JetBrains / IntelliJ IDEA 宿主发现（CodeBuddy JetBrains 插件）。
 *
 * 本机实测（IDEA 2025.3.1 + coding-copilot-jetbrains 4.12）：插件的聊天面板
 * 是 JCEF webview（idea.log 里 `WebviewBrowser` / `JcefEnvironmentConfigurator`），
 * 不是 Electron workbench；`fusion` 进程只走 stdio，没有可注入的 HTTP 端口。
 * 唯一能读写 webview DOM 的通道是 JCEF 自带的 DevTools（CDP）。
 *
 * JCEF 的调试端口有两个来源（IDEA 2025.3 的 app.jar 里能查到这两个注册表键，
 * 以及 `--remote-debugging-port` / `DevToolsActivePort`）：
 *   1. `idea.properties` 里 `ide.browser.jcef.debug.port=<固定端口>`；
 *   2. `ide.browser.jcef.debug.port.random.enabled=true` 时随机端口，
 *      由 JCEF 写进 `jcef_cache/DevToolsActivePort`。
 * 两条路本模块都支持：固定端口进 `jetbrainsCdpUrl()`，随机端口进
 * `jetbrainsActivePortFileCandidates()`（交给 `resolveEndpoint` 读回）。
 *
 * ⚠️ 这里只读本机文件，**绝不重启、也绝不改写 IDEA**：开启调试端口是用户动作
 * （Help → Edit Custom Properties，加两行后重启一次 IDEA）。改端口属于用户资产，
 * 自动重启会丢掉未保存的工作。
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, posix, win32 } from 'node:path';

/** 插件目录名（<配置目录>/plugins/ 下）。 */
export const JETBRAINS_PLUGIN_DIR = 'coding-copilot-jetbrains';

/** macOS 上 AXRaise / 进程探针用的应用名。 */
export const JETBRAINS_APP_NAMES = ['IntelliJ IDEA'] as const;

/**
 * JetBrains 槽的缺省回环端口。
 * 9222 cursor / 9223 codebuddy / 9225 vscode / 9226 insiders，9224 被本机微信占用，
 * 所以 JetBrains 用 9227。
 */
export const JETBRAINS_DEFAULT_PORT = 9227;

/** IDEA 2025.3 app.jar 中确认存在的两个 JCEF 注册表键。 */
export const JCEF_DEBUG_PORT_KEY = 'ide.browser.jcef.debug.port';
export const JCEF_DEBUG_PORT_RANDOM_KEY = 'ide.browser.jcef.debug.port.random.enabled';

/** 用户需要在 `idea.properties` 里加的两行（固定端口 + 关掉随机端口）。 */
export const JCEF_DEBUG_SETUP_LINES = [
  `${JCEF_DEBUG_PORT_KEY}=${JETBRAINS_DEFAULT_PORT}`,
  `${JCEF_DEBUG_PORT_RANDOM_KEY}=false`,
] as const;

export interface JetBrainsHostDeps {
  home?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  exists?: (path: string) => boolean;
  readFile?: (path: string) => string | undefined;
  readdir?: (path: string) => string[];
}

interface ResolvedDeps {
  home: string;
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  exists: (path: string) => boolean;
  readFile: (path: string) => string | undefined;
  readdir: (path: string) => string[];
}

function resolve(deps: JetBrainsHostDeps): ResolvedDeps {
  return {
    home: deps.home ?? homedir(),
    platform: deps.platform ?? process.platform,
    env: deps.env ?? process.env,
    exists: deps.exists ?? existsSync,
    readFile: deps.readFile ?? ((p: string) => {
      try { return readFileSync(p, 'utf8'); }
      catch { return undefined; }
    }),
    readdir: deps.readdir ?? ((p: string) => {
      try { return readdirSync(p, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name); }
      catch { return []; }
    }),
  };
}

/** 所有 JetBrains 产品的配置根目录（每个产品一个子目录，如 `IntelliJIdea2025.3`）。 */
export function jetbrainsConfigRoot(deps: JetBrainsHostDeps = {}): string {
  const { home, platform, env } = resolve(deps);
  if (platform === 'darwin')
    return posix.join(home, 'Library', 'Application Support', 'JetBrains');
  if (platform === 'win32')
    return win32.join(env.APPDATA ?? win32.join(home, 'AppData', 'Roaming'), 'JetBrains');
  return posix.join(home, '.config', 'JetBrains');
}

/** JCEF 缓存根目录（`jcef_cache/DevToolsActivePort` 在随机端口模式下写在这里）。 */
export function jetbrainsCacheRoot(deps: JetBrainsHostDeps = {}): string {
  const { home, platform, env } = resolve(deps);
  if (platform === 'darwin')
    return posix.join(home, 'Library', 'Caches', 'JetBrains');
  if (platform === 'win32')
    return win32.join(env.LOCALAPPDATA ?? win32.join(home, 'AppData', 'Local'), 'JetBrains');
  return posix.join(home, '.cache', 'JetBrains');
}

/** 本机所有已存在的 JetBrains 产品配置目录（按名字排序，稳定输出）。 */
export function jetbrainsConfigDirs(deps: JetBrainsHostDeps = {}): string[] {
  const d = resolve(deps);
  const root = jetbrainsConfigRoot(d);
  if (!d.exists(root))
    return [];
  return d.readdir(root)
    .map(name => join(root, name))
    .filter(dir => d.exists(dir))
    .sort();
}

/** 本机所有已存在的 JetBrains 产品缓存目录。 */
export function jetbrainsCacheDirs(deps: JetBrainsHostDeps = {}): string[] {
  const d = resolve(deps);
  const root = jetbrainsCacheRoot(d);
  if (!d.exists(root))
    return [];
  return d.readdir(root)
    .map(name => join(root, name))
    .filter(dir => d.exists(dir))
    .sort();
}

/**
 * 是否装了 CodeBuddy JetBrains 插件。
 * 这是 `jetbrains` 槽的存在性门控：没装插件的机器不该凭空多一个空槽。
 * 历史分片是否存在是另一道门（见 `codeBuddyHostShardExists('jetbrains')`），
 * 一台只恢复了数据目录的机器仍要能只读回答 `session:get`。
 */
export function jetbrainsPluginInstalled(deps: JetBrainsHostDeps = {}): boolean {
  const d = resolve(deps);
  return jetbrainsConfigDirs(d).some(dir => d.exists(join(dir, 'plugins', JETBRAINS_PLUGIN_DIR)));
}

export interface JcefDebugProperties {
  /** `ide.browser.jcef.debug.port` 的固定端口；未配置或非法为 undefined。 */
  port?: number;
  /** `ide.browser.jcef.debug.port.random.enabled` 是否被显式打开。 */
  random?: boolean;
}

/** 解析 `idea.properties` 内容（支持 `#` / `!` 注释、`key=value` / `key:value`）。 */
export function parseJcefDebugProperties(text: string): JcefDebugProperties {
  const out: JcefDebugProperties = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith('!'))
      continue;
    const eq = line.indexOf('=');
    if (eq < 0)
      continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    if (key === JCEF_DEBUG_PORT_KEY) {
      const n = Number(value);
      if (Number.isInteger(n) && n >= 1 && n <= 65535)
        out.port = n;
    }
    else if (key === JCEF_DEBUG_PORT_RANDOM_KEY) {
      out.random = value.toLowerCase() === 'true';
    }
  }
  return out;
}

/** 所有可能被 IDEA 读取的 `idea.properties`（用于诊断与端口发现）。 */
export function jetbrainsIdeaPropertiesPaths(deps: JetBrainsHostDeps = {}): string[] {
  return jetbrainsConfigDirs(deps).map(dir => join(dir, 'idea.properties'));
}

/** 从本机 `idea.properties` 读固定调试端口；随机端口模式返回 undefined（交给端口文件）。 */
export function readJcefDebugProperties(deps: JetBrainsHostDeps = {}): JcefDebugProperties {
  const d = resolve(deps);
  for (const path of jetbrainsIdeaPropertiesPaths(d)) {
    const text = d.readFile(path);
    if (!text)
      continue;
    const parsed = parseJcefDebugProperties(text);
    if (parsed.port !== undefined)
      return parsed;
  }
  return {};
}

/** 是否已经按推荐方式固定了 JCEF 调试端口（用于启动时给一句可操作的提示）。 */
export function jetbrainsDebugConfigured(deps: JetBrainsHostDeps = {}): boolean {
  const props = readJcefDebugProperties(deps);
  return props.port !== undefined && props.random !== true;
}

/**
 * JetBrains 槽的 CDP URL。优先级：
 * 显式 `JETBRAINS_CDP_URL` > `idea.properties` 里固定的 JCEF 端口 > 缺省 9227。
 * 随机端口模式不在这里猜端口，`resolveEndpoint` 会读 `DevToolsActivePort`。
 */
export function jetbrainsCdpUrl(deps: JetBrainsHostDeps = {}): string {
  const d = resolve(deps);
  const explicit = d.env.JETBRAINS_CDP_URL?.trim();
  if (explicit)
    return explicit;
  const props = readJcefDebugProperties(d);
  const port = props.port !== undefined && props.random !== true ? props.port : JETBRAINS_DEFAULT_PORT;
  return `http://127.0.0.1:${port}`;
}

/**
 * JCEF 随机端口模式下 `DevToolsActivePort` 的候选路径。
 * 只列 JetBrains 自己的缓存目录，绝不碰 VSCode / CodeBuddy IDE 的端口文件——
 * 两个宿主共用一个候选表会让先读到的文件赢，正是分槽要消除的冲突。
 */
export function jetbrainsActivePortFileCandidates(deps: JetBrainsHostDeps = {}): string[] {
  const d = resolve(deps);
  const out: string[] = [];
  for (const dir of jetbrainsCacheDirs(d))
    out.push(join(dir, 'jcef_cache', 'DevToolsActivePort'));
  // 个别版本把 JCEF 缓存放在配置目录里（老的 in-process 模式）。
  for (const dir of jetbrainsConfigDirs(d))
    out.push(join(dir, 'jcef_cache', 'DevToolsActivePort'));
  return out;
}
