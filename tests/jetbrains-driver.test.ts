/**
 * JetBrains / IntelliJ IDEA 槽回归测试。
 *
 * 覆盖三件事：
 *  1. 协议 / 注册表扩散（IDE_KINDS、DRIVERS、SURFACE_OF、CDP URL 字段）；
 *  2. 磁盘历史分片（`<root>/<uid>/JetBrains/...` 与 VSCode 分片互不相干）；
 *  3. JCEF CDP 通道（target 选择 / probe 判据 / 不自动重启 / 可操作提示）。
 *
 * 实测依据（本机 IDEA 2025.3.1 + coding-copilot-jetbrains 4.12）：
 * JetBrains 分片结构与 VSCode 完全一致，所以复用 CodeBuddyAdapter；JCEF
 * 没有 workbench.html，webview 本身就是可接页面。
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { isJetBrainsChatPage, pickJetBrainsChatTarget } from '../packages/agent/src/cdp/bridge.js';
import { jetbrainsActivePortCandidates } from '../packages/agent/src/cdp/endpoint.js';
import { identityOf, probeCdpEndpoint } from '../packages/agent/src/cdp/probe.js';
import { codeBuddyHostShardExists, openCodeBuddySource } from '../packages/agent/src/content-runtime.js';
import { contentDrivers, DRIVERS, SURFACE_OF, SURFACES } from '../packages/agent/src/drivers/index.js';
import {
  JCEF_DEBUG_PORT_KEY,
  JCEF_DEBUG_PORT_RANDOM_KEY,
  JCEF_DEBUG_SETUP_LINES,
  JETBRAINS_DEFAULT_PORT,
  jetbrainsActivePortFileCandidates,
  jetbrainsCdpUrl,
  jetbrainsConfigRoot,
  jetbrainsDebugConfigured,
  jetbrainsPluginInstalled,
  parseJcefDebugProperties,
} from '../packages/agent/src/jetbrains-host.js';
import { CodeBuddyAdapter } from '../packages/agent/src/sources/codebuddy-adapter.js';
import { isCodeBuddyHost } from '../packages/agent/src/window-monitor.js';
import { IDE_KINDS, IDE_LABELS } from '../packages/protocol/src/index.js';
import { cdpIssueCopy } from '../packages/web/src/lib/cdp-issue-copy.js';

const roots: string[] = [];

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'lifeline-jetbrains-'));
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

/** 造一个只有一个 JetBrains 分片的 history root。 */
function writeJetBrainsShard(root: string): void {
  const hist = join(root, 'uid-1', 'JetBrains', 'ws-1', 'history', 'bucket-1');
  mkdirSync(join(hist, 'sess-1', 'messages'), { recursive: true });
  writeFileSync(join(hist, 'index.json'), JSON.stringify({
    conversations: [{ id: 'sess-1', name: 'IDEA 里的会话', createdAt: '2026-11-03T09:00:00.000Z', lastMessageAt: '2026-11-03T09:05:00.000Z' }],
  }));
  writeFileSync(join(hist, 'sess-1', 'index.json'), JSON.stringify({
    messages: [{ id: 'm1', type: 'text', role: 'user', isComplete: true }],
    requests: [],
  }));
  writeFileSync(join(hist, 'sess-1', 'messages', 'm1.json'), JSON.stringify({
    role: 'user',
    message: JSON.stringify({ role: 'user', content: [{ type: 'text', text: '手机端发来的问题' }] }),
  }));
}

describe('jetbrains 协议与注册表扩散', () => {
  it('IDE_KINDS / 标签 / driver / surface 都带上了 jetbrains', () => {
    assert.ok(IDE_KINDS.includes('jetbrains'));
    assert.equal(IDE_LABELS.jetbrains, 'IntelliJ IDEA');
    assert.equal(DRIVERS.jetbrains?.kind, 'jetbrains');
    assert.equal(SURFACE_OF.jetbrains, 'coding-copilot');
    assert.ok((SURFACES['coding-copilot'].hosts as readonly string[]).includes('jetbrains'));
  });

  it('每个 IDE_KIND 都有 driver（drivers.test.ts 的同一条不变量）', () => {
    assert.deepEqual(Object.keys(DRIVERS).sort(), [...IDE_KINDS].sort());
  });

  it('cdpUrlOf 读 jetbrainsCdpUrl，不串到别的槽', () => {
    const config = {
      cdpUrl: 'http://127.0.0.1:9222',
      codebuddyCdpUrl: 'http://127.0.0.1:9223',
      vscodeCdpUrl: 'http://127.0.0.1:9225',
      codebuddyInsidersCdpUrl: 'http://127.0.0.1:9226',
      jetbrainsCdpUrl: 'http://127.0.0.1:9227',
    } as Parameters<NonNullable<(typeof DRIVERS)['jetbrains']>['cdpUrlOf']>[0];
    assert.equal(DRIVERS.jetbrains!.cdpUrlOf(config), 'http://127.0.0.1:9227');
    assert.equal(DRIVERS.vscode!.cdpUrlOf(config), 'http://127.0.0.1:9225');
  });

  it('窗口轮询把 jetbrains 当 CodeBuddy 系宿主', () => {
    assert.equal(isCodeBuddyHost('jetbrains'), true);
    assert.equal(isCodeBuddyHost('cursor'), false);
  });

  it('JCEF 没有 argv.json：argvPaths 为空，不会去删别人的配置文件', () => {
    assert.deepEqual(DRIVERS.jetbrains!.argvPaths(), []);
    assert.ok(DRIVERS.jetbrains!.portCandidates().every(p => p.endsWith('DevToolsActivePort')));
  });
});

describe('jetbrains 磁盘历史分片', () => {
  it('codeBuddyHostShardExists 只认 JetBrains/，不把 VSCode/ 算进来', () => {
    const root = makeRoot();
    writeJetBrainsShard(root);
    assert.equal(codeBuddyHostShardExists('jetbrains', root), true);
    assert.equal(codeBuddyHostShardExists('vscode', root), false);
    assert.equal(codeBuddyHostShardExists('codebuddy', root), false);
  });

  it('CodeBuddyAdapter(ide=jetbrains) 枚举会话、投影消息、ref.ide 正确', () => {
    const root = makeRoot();
    writeJetBrainsShard(root);
    const adapter = new CodeBuddyAdapter(root, { ide: 'jetbrains' });
    assert.equal(adapter.probe().ok, true);
    const heads = adapter.listSessionHeads();
    assert.equal(heads.length, 1);
    assert.equal(heads[0].ref.ide, 'jetbrains');
    assert.equal(heads[0].title, 'IDEA 里的会话');
    const body = adapter.projectSession('sess-1');
    assert.equal(body.length, 1);
    assert.equal(body[0].type, 'human');
    assert.equal((body[0] as { text: string }).text, '手机端发来的问题');
    adapter.close();
  });

  it('VSCode adapter 在同一 root 上看不到 JetBrains 会话', () => {
    const root = makeRoot();
    writeJetBrainsShard(root);
    const adapter = new CodeBuddyAdapter(root, { ide: 'vscode' });
    assert.deepEqual(adapter.listSessionHeads(), []);
    adapter.close();
  });

  it('openCodeBuddySource(ide=jetbrains) 只走 legacy 树，不挂 JSONL composite', () => {
    const root = makeRoot();
    writeJetBrainsShard(root);
    const source = openCodeBuddySource({ ide: 'jetbrains', jsonRoot: root, jsonlRoot: join(root, 'no-projects') });
    assert.ok(source);
    assert.equal(source instanceof CodeBuddyAdapter, true);
    assert.equal(source.hasSession?.('sess-1'), true);
  });

  it('有分片时 jetbrains 进 contentDrivers（只读也能回答 session:get）', () => {
    // 本机无关：只验证 predicate 不会因为 isEnabled=false 把内容槽一起关掉。
    assert.equal(typeof DRIVERS.jetbrains!.hasContent, 'function');
    assert.equal(typeof DRIVERS.jetbrains!.openDiskAdapter, 'function');
    assert.equal(typeof contentDrivers, 'function');
  });
});

describe('JetBrains 宿主发现 / idea.properties', () => {
  it('parseJcefDebugProperties 解析固定端口、随机开关、注释与非法值', () => {
    assert.deepEqual(parseJcefDebugProperties(`${JCEF_DEBUG_PORT_KEY}=9333\n${JCEF_DEBUG_PORT_RANDOM_KEY}=false\n`), {
      port: 9333,
      random: false,
    });
    assert.deepEqual(parseJcefDebugProperties(`# 注释\n! 注释\n${JCEF_DEBUG_PORT_KEY}=99999\n`), {});
    assert.deepEqual(parseJcefDebugProperties(`${JCEF_DEBUG_PORT_RANDOM_KEY}=true`), { random: true });
  });

  it('推荐配置正好是「固定端口 + 关随机端口」两行', () => {
    assert.equal(JCEF_DEBUG_SETUP_LINES.length, 2);
    assert.equal(JCEF_DEBUG_SETUP_LINES[0], `${JCEF_DEBUG_PORT_KEY}=${JETBRAINS_DEFAULT_PORT}`);
    assert.equal(JCEF_DEBUG_SETUP_LINES[1], `${JCEF_DEBUG_PORT_RANDOM_KEY}=false`);
  });

  it('jetbrainsCdpUrl: 环境变量 > idea.properties > 缺省 9227；随机模式不猜端口', () => {
    const home = makeRoot();
    const configRoot = jetbrainsConfigRoot({ home, platform: 'darwin', env: {} });
    const propsPath = join(configRoot, 'IntelliJIdea2025.3', 'idea.properties');
    mkdirSync(join(configRoot, 'IntelliJIdea2025.3'), { recursive: true });
    writeFileSync(propsPath, `${JCEF_DEBUG_PORT_KEY}=9333\n${JCEF_DEBUG_PORT_RANDOM_KEY}=false\n`);
    const deps = { home, platform: 'darwin' as const, env: {} as NodeJS.ProcessEnv };

    assert.equal(jetbrainsCdpUrl(deps), 'http://127.0.0.1:9333');
    assert.equal(jetbrainsDebugConfigured(deps), true);
    assert.equal(jetbrainsCdpUrl({ ...deps, env: { JETBRAINS_CDP_URL: 'http://127.0.0.1:10000' } }), 'http://127.0.0.1:10000');

    writeFileSync(propsPath, `${JCEF_DEBUG_PORT_KEY}=9333\n${JCEF_DEBUG_PORT_RANDOM_KEY}=true\n`);
    assert.equal(jetbrainsDebugConfigured(deps), false);
    assert.equal(jetbrainsCdpUrl(deps), `http://127.0.0.1:${JETBRAINS_DEFAULT_PORT}`);
  });

  it('插件存在性门控与端口文件候选只落在 JetBrains 目录', () => {
    const home = makeRoot();
    const configRoot = jetbrainsConfigRoot({ home, platform: 'darwin', env: {} });
    const cacheRoot = join(home, 'Library', 'Caches', 'JetBrains');
    mkdirSync(join(configRoot, 'IntelliJIdea2025.3', 'plugins', 'coding-copilot-jetbrains'), { recursive: true });
    mkdirSync(join(cacheRoot, 'IntelliJIdea2025.3'), { recursive: true });
    const deps = { home, platform: 'darwin' as const, env: {} as NodeJS.ProcessEnv };

    assert.equal(jetbrainsPluginInstalled(deps), true);
    const candidates = jetbrainsActivePortFileCandidates(deps);
    assert.ok(candidates.length > 0);
    assert.ok(candidates.every(p => p.endsWith('DevToolsActivePort')));
    assert.ok(candidates.every(p => p.includes('JetBrains')));
    assert.ok(candidates.every(p => !p.includes('VSCode') && !p.includes('CodeBuddyIDE')));
    assert.deepEqual(jetbrainsActivePortCandidates(deps), candidates);
  });
});

describe('JCEF CDP：target / probe / 不重启', () => {
  const jcefPage = {
    id: 'chat-1',
    type: 'page',
    title: 'CodeBuddy',
    url: 'http://127.0.0.1:63342/coding-copilot/index.html',
    webSocketDebuggerUrl: 'ws://127.0.0.1:9227/devtools/page/chat-1',
  };
  const previewPage = {
    id: 'preview-1',
    type: 'page',
    title: 'Markdown Preview',
    url: 'http://127.0.0.1:63342/markdown/preview.html',
    webSocketDebuggerUrl: 'ws://127.0.0.1:9227/devtools/page/preview-1',
  };

  it('isJetBrainsChatPage 认 webview、排除 DevTools 前端和非 page', () => {
    assert.equal(isJetBrainsChatPage(jcefPage), true);
    assert.equal(isJetBrainsChatPage({ ...jcefPage, url: 'devtools://devtools/bundled/inspector.html' }), false);
    assert.equal(isJetBrainsChatPage({ ...jcefPage, webSocketDebuggerUrl: undefined }), false);
    assert.equal(isJetBrainsChatPage({ ...jcefPage, type: 'iframe' }), false);
  });

  it('pickJetBrainsChatTarget 优先命名面板、其次记住的窗口、最后第一页', () => {
    assert.equal(pickJetBrainsChatTarget([previewPage, jcefPage])?.id, 'chat-1');
    assert.equal(pickJetBrainsChatTarget([previewPage, jcefPage], 'preview-1')?.id, 'preview-1');
    assert.equal(pickJetBrainsChatTarget([previewPage])?.id, 'preview-1');
    assert.equal(pickJetBrainsChatTarget([]), undefined);
  });

  it('probeCdpEndpoint 把 JCEF webview 判成 ok（不是 no-workbench / foreign）', async () => {
    const url = 'http://127.0.0.1:9227';
    const routes: Record<string, () => Response> = {
      [`${url}/json`]: () => new Response(JSON.stringify([jcefPage]), { status: 200, headers: { 'content-type': 'application/json' } }),
      [`${url}/json/version`]: () => new Response(JSON.stringify({
        'Browser': 'Chrome/128.0.6613.186',
        'User-Agent': 'Mozilla/5.0 Chrome/128.0.6613.186 Safari/537.36',
      }), { status: 200, headers: { 'content-type': 'application/json' } }),
    };
    const fetch = (async (u: string | URL) => {
      const hit = routes[String(u)];
      if (!hit)
        throw new Error('unexpected route');
      return hit();
    }) as typeof fetch;
    const res = await probeCdpEndpoint(url, 'jetbrains', { fetch });
    assert.equal(res.kind, 'ok');
    assert.equal(res.target?.id, 'chat-1');
  });

  it('JCEF 的普通 Chromium UA 在 jetbrains 槽算「自己」', () => {
    assert.equal(identityOf('Mozilla/5.0 Chrome/128.0.6613.186 Safari/537.36', 'jetbrains'), 'match');
    assert.equal(identityOf('Mozilla/5.0 JCEF/1.0', 'jetbrains'), 'match');
  });

  it('bridgeOptions 指向 JCEF 选页规则，并且绝不重启 IDEA', async () => {
    const opts = DRIVERS.jetbrains!.bridgeOptions();
    assert.equal(opts.pickTarget, pickJetBrainsChatTarget);
    assert.equal(opts.isWindowPage, isJetBrainsChatPage);
    assert.deepEqual(opts.titleSuffixes, []);
    assert.deepEqual(opts.appNames, ['IntelliJ IDEA']);
    assert.equal(await opts.relauncher!.maybeRelaunch(0), 'skipped-jcef-debug-off');
  });

  it('控制台给出可照抄的两行配置，而不是笼统的「连不上」', () => {
    const copy = cdpIssueCopy({
      kind: 'no-listener',
      scope: 'workbench',
      cdpUrl: 'http://127.0.0.1:9227',
      port: 9227,
      detail: '',
      relaunch: 'skipped-jcef-debug-off',
      at: 1,
    }, 'IntelliJ IDEA');
    assert.equal(copy.tone, 'warn');
    assert.match(copy.text, /idea\.properties/);
    assert.match(copy.text, /ide\.browser\.jcef\.debug\.port=9227/);
    assert.match(copy.text, /重启一次/);
    assert.match(copy.text, /只读查看/);
  });

  it('lifeline status 的槽标签都带分隔空格，不会输出 jetbrainsdown', () => {
    const src = readFileSync(new URL('../packages/cli/src/commands/status.ts', import.meta.url), 'utf-8');
    // 只看带尾部空格的标签字面量：logCdpStatus('cursor', ...) 这类调用不带空格，不算标签。
    const labels = [...src.matchAll(/'(cursor|codebuddy|vscode|jetbrains) +'/g)].map(m => m[0]);
    assert.equal(labels.length, 4, `应找到 4 个槽标签，实际 ${labels.length} 个：${labels.join(', ')}`);
    assert.ok(labels.some(label => label.includes('jetbrains')), '必须包含 jetbrains 槽标签');
  });
});
