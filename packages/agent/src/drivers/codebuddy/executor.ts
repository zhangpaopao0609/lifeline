import type { PasteFile } from '../../attach-files.js';
import type { CdpClient } from '../../cdp/client.js';
import type { CommandResult, SendMessageOptions, SwitchTabTarget } from '../../types.js';
import type { WindowSessionTab } from '../../window-session.js';
import { isPermissionModeId } from '../../../../protocol/src/index.js';
import { interpretPasteAttach, pasteAttachmentsExpression } from '../../attach-files.js';
import { timingLog, timingPreview } from '../../timing-log.js';
import { pickWindowSession } from '../../window-session.js';
import {
  CODEBUDDY_FRAME_JS,
  CODEBUDDY_MODEL_ROWS_JS,
  CODEBUDDY_MODEL_TRIGGER_SEL,
  CODEBUDDY_PANE_JS,
  CODEBUDDY_PERMISSION_ITEM_SEL,
  CODEBUDDY_PERMISSION_TRIGGER_SEL,
  CODEBUDDY_SINGLE_OPTION_MARK,
  CODEBUDDY_TAB_SEL,
  CODEBUDDY_TAB_TITLE_SEL,
  codebuddyClickByValueExpression,
  codebuddyClickExpression,
  codebuddyClickModelExpression,
  codebuddyClickTabByIdExpression,
  codebuddySingleOptionClickExpression,
} from './extractor.js';
import {
  composerStillContains,
  FIBER_COMPOSER_TEXT_JS,
  FIBER_ENTER_JS,
  fiberInsertExpression,
  interpretFiberSendResult,
} from './fiber-script.js';
import { DENY_RE } from './live.js';

const INSERT_WAIT_MS = 300;
/**
 * How long to keep watching the composer after onEnter before calling the send a failure. The plugin
 * clears the editor on its own schedule (the send is already in flight), so an immediate read is not
 * proof of anything.
 */
const SEND_VERIFY_BUDGET_MS = 1500;
const SEND_VERIFY_POLL_MS = 150;
/** One retry after a missed/mislanded tab click: the sidebar re-renders a beat after a window switch. */
const TAB_CLICK_ATTEMPTS = 2;
const TAB_CLICK_RETRY_PAUSE_MS = 250;
/**
 * 读回 active tab 的等待预算。4.x 的 VSCode 插件切会话会异步重挂载 webview，
 * 实测 DOM 的 active class 在命令返回之后才更新（2026-12-04：原 800ms 预算误报
 * 「落到别的会话」，但 IDE 随后确实切到了目标）。第一次给足，重试只给短预算。
 */
const TAB_LAND_BUDGET_MS = 3500;
const TAB_LAND_RETRY_BUDGET_MS = 1200;
const TAB_LAND_POLL_MS = 80;
const DROPDOWN_WAIT_MS = 250;
const NOT_IMPLEMENTED = 'not implemented';

const WORKBENCH_EXT_NEW_CHAT_SELECTOR = [
  '.codicon-codingcopilot-new-chat',
  'a[aria-label="Start New Chat"]',
  'a[aria-label^="Start New Chat ("]',
  'a[aria-label="创建新对话"]',
  'a[aria-label^="创建新对话 ("]',
  'a[aria-label="建立新對話"]',
  'a[aria-label^="建立新對話 ("]',
  '[aria-label="新建会话"]',
].join(', ');

const AUX_BAR_CONTAINERS_SELECTOR = [
  '#workbench\\.parts\\.auxiliarybar .composite.title .actions-container',
  '#workbench\\.parts\\.auxiliarybar .pane-header .actions-container',
].join(', ');

const AUX_NATIVE_NEW_CHAT_SELECTOR = [
  'a[aria-label="New Chat"]',
  'a[aria-label^="New Chat ("]',
  'a[aria-label="新建对话"]',
  'a[aria-label^="新建对话 ("]',
  '[aria-label="New Chat"]',
  '[aria-label="新建对话"]',
].join(', ');

const AUX_NATIVE_ADD_ICON_SELECTOR = 'a.codicon-add, a.codicon-plus, .codicon-add, .codicon-plus';

/**
 * CodeBuddy CN 2026-09 moved the "+" new-chat control out of the coding-copilot
 * webview into the workbench action bar (panel title). Runs against the
 * workbench page target, NOT the webview.
 *
 * Pass 1 targets the CodeBuddy extension's own action-bar button. Pass 2 is
 * emitted only when `allowNativeChat` is true (standalone CodeBuddy 5.0
 * `nativeChat`), searching `#workbench.parts.auxiliarybar` while keeping
 * `vscode` host isolation intact.
 */
export function workbenchNewChatExpression(allowNativeChat = true): string {
  const nativePass = allowNativeChat
    ? `
  const containers = Array.from(document.querySelectorAll(${JSON.stringify(AUX_BAR_CONTAINERS_SELECTOR)}));
  const labeled = [];
  for (const c of containers) {
    labeled.push(...Array.from(c.querySelectorAll(${JSON.stringify(AUX_NATIVE_NEW_CHAT_SELECTOR)})));
  }
  const labeledTarget = pickVisible(labeled);
  if (labeledTarget) {
    labeledTarget.click();
    return { ok: true };
  }
  const addBtns = [];
  for (const c of containers) {
    if (!c.querySelector('.codicon-history')) continue;
    addBtns.push(...Array.from(c.querySelectorAll(${JSON.stringify(AUX_NATIVE_ADD_ICON_SELECTOR)})));
  }
  const addTarget = pickVisible(addBtns);
  if (addTarget) {
    addTarget.click();
    return { ok: true };
  }`
    : '';

  return `(() => {
  const pickVisible = (els) => els.find((b) => b.offsetParent || b.getClientRects().length) || els[0];
  const extBtns = Array.from(document.querySelectorAll(${JSON.stringify(WORKBENCH_EXT_NEW_CHAT_SELECTOR)}));
  const extTarget = pickVisible(extBtns);
  if (extTarget) {
    extTarget.click();
    return { ok: true };
  }${nativePass}
  return { ok: false, error: 'New Chat button not found' };
})()`;
}

/**
 * Stop the current generation (= click the composer bottom-right submit
 * button in its swapped identity).
 *
 * Measured 2026-09-18 probe: this button has **no** stop class and no
 * aria-label on the DOM; `[class*="stop"]` never hits (idle is a paper-plane
 * icon + `icon-button-module_disabled_*`; while generating it becomes a
 * square icon and drops disabled, other classes identical). The only stable
 * handle is the React fiber: that submit-button layer's props are
 * `loading / disabled / disabledTooltip / onSend / onCancel`; while
 * generating `loading === true`, and `onCancel` is "stop".
 * So walk up from every [role=button] in the composer looking for a fiber
 * with onSend+onCancel, and call onCancel **only when loading is true** —
 * do not guess icons, and do not treat "not generating" as success.
 */
export const CODEBUDDY_STOP_JS = `(() => {
  ${CODEBUDDY_FRAME_JS}
  ${CODEBUDDY_PANE_JS}
  const host = pane.querySelector('[class*="chat-input-module_container"]');
  const scope = host ? (host.closest('[class*="chat-input-module"]') || host) : pane;
  let submitButtons = 0;
  for (const el of Array.from(scope.querySelectorAll('[role="button"], button'))) {
    const key = Object.keys(el).find((k) => k.startsWith('__reactFiber$'));
    if (!key) continue;
    let fiber = el[key];
    for (let depth = 0; fiber && depth < 12; depth++) {
      const props = fiber.memoizedProps;
      if (props && typeof props.onSend === 'function' && typeof props.onCancel === 'function') {
        submitButtons += 1;
        if (props.loading === true) {
          try {
            props.onCancel();
          } catch (e) {
            return { ok: false, error: 'onCancel threw: ' + String(e).slice(0, 160) };
          }
          return { ok: true, via: 'fiber.onCancel' };
        }
        break;
      }
      fiber = fiber.return;
    }
  }
  return { ok: false, error: submitButtons > 0 ? 'Not generating' : 'Stop button not found' };
})()`;

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function notImplemented(commandId: string): CommandResult {
  return { commandId, ok: false, error: NOT_IMPLEMENTED };
}

export interface CodeBuddyExecutorOptions {
  wait?: (ms: number) => Promise<void>;
  /** 可注入的时钟，让「慢切页」测试无需真实等待。 */
  now?: () => number;
  /**
   * Allow Pass 2 fallback against CodeBuddy 5.0's native auxiliary-bar chat
   * header (`#workbench.parts.auxiliarybar`). Standalone CodeBuddy sets `true`;
   * the `vscode` host slot sets `false` so it never clicks VS Code's built-in
   * Copilot Chat "+".
   */
  allowNativeChat?: boolean;
}

function clickResult(commandId: string, value: unknown): CommandResult {
  if (value && typeof value === 'object' && (value as { ok?: boolean }).ok === true) {
    return { commandId, ok: true };
  }
  const error = value && typeof value === 'object'
    ? (value as { error?: string }).error
    : undefined;
  return { commandId, ok: false, error: error || 'Element not found' };
}

/**
 * CodeBuddy command path: Slate fiber insertText, wait one beat, then onEnter.
 * Clicks use Runtime.evaluate querySelector(path).click() inside #active-frame.
 */
export class CodeBuddyExecutor {
  private client: CdpClient | null = null;
  private workbenchClient: CdpClient | null = null;
  private readonly wait: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly allowNativeChat: boolean;

  constructor(options: CodeBuddyExecutorOptions = {}) {
    this.wait = options.wait ?? sleep;
    this.now = options.now ?? Date.now;
    this.allowNativeChat = options.allowNativeChat ?? true;
  }

  setClient(client: CdpClient | null): void {
    this.client = client;
  }

  /** Client connected to the workbench page (action-bar buttons live there). */
  setWorkbenchClient(client: CdpClient | null): void {
    this.workbenchClient = client;
  }

  isReady(): boolean {
    return !!this.client?.isConnected();
  }

  private requireClient(): { ok: false; error: string } | CdpClient {
    const client = this.client;
    if (!client || !client.isConnected()) {
      return { ok: false, error: 'Not connected to CodeBuddy' };
    }
    return client;
  }

  /**
   * Paste files into the CodeBuddy composer (the IDE takes them as native attachments, images become
   * multimodal parts). Failure just means the router types the local paths instead.
   */
  async attachFiles(commandId: string, files: PasteFile[]): Promise<CommandResult> {
    const client = this.requireClient();
    if (!('evaluate' in client))
      return { commandId, ...client };
    try {
      const value = await client.evaluate(pasteAttachmentsExpression(files));
      const outcome = interpretPasteAttach(value);
      timingLog('codebuddy-attach', {
        commandId,
        n: files.length,
        ok: outcome.ok,
        // Partial: the IDE kept some of the files — that is why the send falls back to path text.
        attached: outcome.attached,
        error: outcome.error,
      });
      return { commandId, ...outcome };
    }
    catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      timingLog('codebuddy-attach', { commandId, n: files.length, ok: false, error });
      return { commandId, ok: false, error };
    }
  }

  async sendMessage(commandId: string, text: string, options: SendMessageOptions = {}): Promise<CommandResult> {
    const client = this.requireClient();
    if (!('evaluate' in client)) {
      return { commandId, ...client };
    }

    try {
      const started = Date.now();
      timingLog('codebuddy-send:begin', { commandId, chars: text.length, preview: timingPreview(text) });
      const insertStarted = Date.now();
      // `preserveComposer` means a native attachment already sits in the editor. Inserting "" would
      // only drop an empty text leaf next to it, so a files-only send goes straight to Enter.
      const skipInsert = options.preserveComposer === true && text.trim().length === 0;
      let inserted: { ok?: boolean; err?: string } | null = { ok: true };
      if (!skipInsert)
        inserted = await client.evaluate(fiberInsertExpression(text)) as { ok?: boolean; err?: string } | null;
      timingLog('codebuddy-send:insert', {
        commandId,
        ms: Date.now() - insertStarted,
        ok: !!(inserted && !inserted.err),
        error: inserted?.err,
      });
      if (!inserted || inserted.err) {
        return { commandId, ok: false, error: inserted?.err ?? 'no editor' };
      }

      await this.wait(INSERT_WAIT_MS);

      const enterStarted = Date.now();
      const entered = await client.evaluate(FIBER_ENTER_JS) as
        | { called?: boolean; err?: string; error?: string }
        | null;
      timingLog('codebuddy-send:enter', {
        commandId,
        ms: Date.now() - enterStarted,
        called: entered?.called,
        error: entered?.err || entered?.error,
      });
      let snapshot: unknown;
      let stillContains = false;
      try {
        // The plugin empties the editor **asynchronously** after onEnter: a snapshot taken right after
        // the callback still shows the text of a message that WAS sent (measured 2026-11-09 on the
        // vscode slot: the turn reached the disk, yet the send reported "onEnter returned early" and
        // the page offered 重试/填回 — retrying would have duplicated the message). Poll until the
        // composer clears, but only while Enter actually ran: anything other than `called === true`
        // (false / absent / an onEnter error) means nothing was submitted, so waiting the whole budget
        // there is pure latency — and with an occluded window each evaluate can take 12s.
        const deadline = Date.now() + SEND_VERIFY_BUDGET_MS;
        for (;;) {
          const snapshotStarted = Date.now();
          snapshot = await client.evaluate(FIBER_COMPOSER_TEXT_JS);
          stillContains = composerStillContains(snapshot, text);
          timingLog('codebuddy-send:snapshot', {
            commandId,
            ms: Date.now() - snapshotStarted,
            stillContains,
          });
          if (!stillContains || Date.now() >= deadline || entered?.called !== true)
            break;
          await this.wait(SEND_VERIFY_POLL_MS);
        }
      }
      catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        timingLog('codebuddy-send:verify-skip', { commandId, error });
        const ok = entered?.called !== false && !entered?.err && !entered?.error;
        timingLog('codebuddy-send:done', { commandId, ok, error, ms: Date.now() - started });
        // A skipped verification is exactly the "Enter ran but we could not prove it" case: say
        // unverified instead of passing it off as confirmed.
        return ok
          ? { commandId, ok, data: { unverified: true, reason: 'verify-skipped' } }
          : { commandId, ok };
      }
      // Enter ran and the text never left the composer within the budget. That is **not** proof of a
      // failed send — the plugin can clear later (the same async clear that caused the original false
      // negative). Reporting a failure here makes the page offer 重试, and a retry duplicates a message
      // that already went out; an unverified "sent" only costs a stuck bubble. Say so explicitly.
      if (stillContains && entered?.called === true && !entered.err && !entered.error) {
        timingLog('codebuddy-send:done', {
          commandId,
          ok: true,
          unverified: true,
          ms: Date.now() - started,
        });
        return { commandId, ok: true, data: { unverified: true, reason: 'composer-still-contains' } };
      }
      const outcome = interpretFiberSendResult({
        inserted,
        entered,
        stillContains,
      });
      timingLog('codebuddy-send:done', {
        commandId,
        ok: outcome.ok,
        error: outcome.error,
        ms: Date.now() - started,
      });
      return { commandId, ...outcome };
    }
    catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      timingLog('codebuddy-send:error', { commandId, error });
      return { commandId, ok: false, error };
    }
  }

  private async clickPath(commandId: string, path: string): Promise<CommandResult> {
    const client = this.requireClient();
    if (!('evaluate' in client)) {
      return { commandId, ...client };
    }
    if (!path)
      return { commandId, ok: false, error: 'Missing selectorPath' };
    try {
      const value = await client.evaluate(codebuddyClickExpression(path));
      return clickResult(commandId, value);
    }
    catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      return { commandId, ok: false, error };
    }
  }

  /**
   * Single-question questionnaire option: needs select-then-confirm, not a plain click
   * (see codebuddySingleOptionClickExpression). Multi mode's `option_` rows stay on clickPath.
   */
  private async clickSingleOption(commandId: string, path: string): Promise<CommandResult> {
    const client = this.requireClient();
    if (!('evaluate' in client)) {
      return { commandId, ...client };
    }
    try {
      const value = await client.evaluate(codebuddySingleOptionClickExpression(path));
      return clickResult(commandId, value);
    }
    catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      return { commandId, ok: false, error };
    }
  }

  async clickApproval(commandId: string, selectorPath: string): Promise<CommandResult> {
    return this.clickPath(commandId, selectorPath);
  }

  async approveAll(commandId: string): Promise<CommandResult> {
    const client = this.requireClient();
    if (!('evaluate' in client)) {
      return { commandId, ...client };
    }
    try {
      const value = await client.evaluate(`(() => {
        ${CODEBUDDY_FRAME_JS}
        ${CODEBUDDY_PANE_JS}
        function textOf(el) {
          return ((el && (el.textContent || el.getAttribute('aria-label'))) || '').replace(/\\s+/g, ' ').trim();
        }
        let n = 0;

        // Transcript tool menu: Run / Skip / Reject. Match Run positively —
        // clicking "the first .menu-item" would Skip the command instead.
        for (const menu of Array.from(pane.querySelectorAll('.tool-menu'))) {
          if (menu.closest('[inert], .chat-body-slot--hidden')) continue;
          for (const item of Array.from(menu.querySelectorAll('.menu-item'))) {
            if (item.closest('[inert], .chat-body-slot--hidden')) continue;
            const label = textOf(item);
            if (!/^(run|运行|allow|允许|accept|接受)$/i.test(label)) continue;
            if (/${DENY_RE.source}/.test(label.toLowerCase())) continue;
            item.click();
            n++;
          }
        }

        // 5.0 ToolApprovalMenu (ToolPermissionBar + high-credit-approval-floating-module).
        // Prefer a single-shot approval over session-wide allowlists, click at most one
        // item per menu, and deduplicate dual-mounted high-credit inline + floating copies.
        const hasFloatingHighCredit = Array.from(
          pane.querySelectorAll('[class*="high-credit-approval-floating-module_highCreditApproval_"] .tool-approval-menu'),
        ).some(
          m => !m.closest('[data-high-credit-inline]')
            && !m.classList.contains('tool-approval-menu--disabled')
            && !m.closest('[inert], .chat-body-slot--hidden'),
        );
        const approvalApproveRe = /^(run|运行|allow|允许|accept|接受|confirm|确认|always allow|本?次?会话内?(?:始终)?允许|始终允许)/i;
        const sessionScopeRe = /always|in this session|始终|本?次?会话内?/i;
        for (const menu of Array.from(pane.querySelectorAll('.tool-approval-menu'))) {
          if (menu.classList.contains('tool-approval-menu--disabled')) continue;
          if (menu.closest('[inert], .chat-body-slot--hidden')) continue;
          if (hasFloatingHighCredit && menu.closest('[data-high-credit-inline]')) continue;
          const candidates = Array.from(menu.querySelectorAll('.approval-menu-item')).filter((item) => {
            if (item.classList.contains('approval-menu-item--disabled')) return false;
            if (item.getAttribute('aria-disabled') === 'true') return false;
            if (item.closest('[inert], .chat-body-slot--hidden')) return false;
            const label = textOf(item);
            if (/${DENY_RE.source}/.test(label.toLowerCase())) return false;
            if (/skip|跳过/i.test(label)) return false;
            return approvalApproveRe.test(label);
          });
          const target = candidates.find(item => !sessionScopeRe.test(textOf(item))) || candidates[0];
          if (target) {
            target.click();
            n++;
          }
        }

        // Floating confirmations are single-button, so a deny-label guard is
        // enough. card-buttons is NOT here: its only button is
        // "Run in Background", which is not an approval.
        const sel = [
          '[class*="execute-command-compact__btn--allow"]',
          '[class*="high-credit-approval-floating-module_confirm"]',
          '[class*="roots-confirm-card__actions"] button',
        ].join(',');
        for (const el of Array.from(pane.querySelectorAll(sel))) {
          if (el.closest('[inert], .chat-body-slot--hidden')) continue;
          const t = textOf(el).toLowerCase();
          if (/${DENY_RE.source}/.test(t)) continue;
          el.click();
          n++;
        }
        return n > 0 ? { ok: true } : { ok: false, error: 'No approve buttons' };
      })()`);
      return clickResult(commandId, value);
    }
    catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      return { commandId, ok: false, error };
    }
  }

  async reject(commandId: string, selectorPath: string): Promise<CommandResult> {
    return this.clickPath(commandId, selectorPath);
  }

  /** Stop the current generation; if not generating, return `Not generating` (not success). See CODEBUDDY_STOP_JS. */
  async stop(commandId: string): Promise<CommandResult> {
    const client = this.requireClient();
    if (!('evaluate' in client)) {
      return { commandId, ...client };
    }
    try {
      const value = await client.evaluate(CODEBUDDY_STOP_JS);
      return clickResult(commandId, value);
    }
    catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      return { commandId, ok: false, error };
    }
  }

  /**
   * After a click, "which row is showing now": read data-session-tab-id on
   * the active row. Unreadable (old DOM / not in the webview) returns empty
   * — the caller treats that as "unverified", not failure.
   */
  private async activeTabId(client: CdpClient): Promise<string> {
    try {
      const id = await client.evaluate(`(() => {
        ${CODEBUDDY_FRAME_JS}
        const scope = root.querySelector('.chat-group--focused') || root;
        const el = Array.from(scope.querySelectorAll(${JSON.stringify(CODEBUDDY_TAB_SEL)})).find(
          (t) => t.classList.contains('session-tab-active')
            || t.classList.contains('cb-tab-strip__tab--active')
            || t.getAttribute('aria-selected') === 'true'
        );
        return el ? (el.getAttribute('data-session-tab-id') || '') : '';
      })()`);
      return typeof id === 'string' ? id : '';
    }
    catch {
      return '';
    }
  }

  /**
   * 等 active 行变成目标 id，超时返回当前读到的值。
   * 用注入的时钟判定预算：生产环境 wait 真的睡，测试里可用虚拟时钟模拟慢切页。
   */
  private async awaitLandedTab(client: CdpClient, wantId: string, budgetMs = TAB_LAND_BUDGET_MS): Promise<string> {
    const deadline = this.now() + budgetMs;
    let landed = await this.activeTabId(client);
    while (landed !== wantId && this.now() < deadline) {
      await this.wait(TAB_LAND_POLL_MS);
      landed = await this.activeTabId(client);
    }
    return landed;
  }

  /**
   * Switch to a session. Three keys, ordered by how stable they are:
   *   1. composerId — the row's own `data-session-tab-id`, ground truth;
   *   2. selectorPath — old DOM path chain (goes stale on reorder; fallback only);
   *   3. title — exact → prefix fallback (same-title sessions only hit the first).
   * After an id / title hit, re-read the active row's id: landing on another
   * session is failure, not a fake success.
   */
  async switchTab(
    commandId: string,
    tabTitle: string,
    selectorPath?: string,
    target?: SwitchTabTarget,
  ): Promise<CommandResult> {
    const client = this.requireClient();
    if (!('evaluate' in client)) {
      return { commandId, ...client };
    }
    if (!tabTitle && !selectorPath)
      return { commandId, ok: false, error: 'Missing tabTitle' };
    const wantId = target?.composerId ?? '';
    try {
      // 1) Click by id: the expression compares data-session-tab-id first (the title branch will not false-hit an id)
      if (wantId) {
        // Switching windows re-renders the sidebar asynchronously: the first click can hit nothing (row not in
        // the DOM yet) and the "landed" read then reports the target window's previous session. Retry once
        // before calling it a failure (measured 2026-11-09: 点了「X」但落到别的会话, over and over).
        let clicked = false;
        let landed = '';
        // Last **definite** landing (never-falsy): an empty read on a later attempt must not erase a
        // real misland we already saw, or a retry could launder a wrong switch into a fake success.
        let lastSeen = '';
        for (let attempt = 0; attempt < TAB_CLICK_ATTEMPTS; attempt++) {
          if (attempt > 0) {
            await this.wait(TAB_CLICK_RETRY_PAUSE_MS);
            if (clicked) {
              // 上一次点击已发出，可能只是切页慢：重试前先读一次 active，
              // 别把已经切好的会话再点一遍（重复点击会触发重挂载/切回去）。
              const already = await this.activeTabId(client);
              if (already === wantId) {
                landed = already;
                break;
              }
            }
          }
          const byId = await client.evaluate(codebuddyClickTabByIdExpression(wantId));
          if (!(byId && (byId as { ok?: boolean }).ok === true))
            continue; // row not there yet — retry, then fall through to the old paths
          clicked = true;
          landed = await this.awaitLandedTab(
            client,
            wantId,
            attempt === 0 ? TAB_LAND_BUDGET_MS : TAB_LAND_RETRY_BUDGET_MS,
          );
          if (landed)
            lastSeen = landed;
          if (landed === wantId)
            break;
          if (!landed && attempt === TAB_CLICK_ATTEMPTS - 1)
            break; // unreadable on the last attempt: nothing more to learn
        }
        if (clicked) {
          const finalLanded = landed === wantId ? landed : lastSeen;
          if (finalLanded && finalLanded !== wantId) {
            // Landed on another session (same title / order changed): fail; do not let the web leave highlight on the target as if it succeeded
            const short = finalLanded.slice(0, 8);
            timingLog('codebuddy-switch:miss', {
              commandId,
              want: wantId,
              wantShort: wantId.slice(0, 8),
              landed: short,
              landedFull: finalLanded,
              via: 'id',
              attempts: TAB_CLICK_ATTEMPTS,
              budgetMs: TAB_LAND_BUDGET_MS,
            });
            return {
              commandId,
              ok: false,
              error: `点了「${tabTitle}」但落到别的会话（${short}…）`,
              data: { landedComposerId: finalLanded, via: 'id' },
            };
          }
          timingLog('codebuddy-switch', { commandId, byId: true, verified: !!landed });
          return { commandId, ok: true, data: { landedComposerId: landed || wantId, via: 'id' } };
        }
      }
      // 2) Old path: DOM selectorPath (goes stale on reorder; still verify after the click)
      if (selectorPath) {
        const byPath = await this.clickPath(commandId, selectorPath);
        if (byPath.ok) {
          const landed = wantId ? await this.awaitLandedTab(client, wantId, TAB_LAND_RETRY_BUDGET_MS) : '';
          if (wantId && landed && landed !== wantId) {
            return {
              commandId,
              ok: false,
              error: `点了「${tabTitle}」但落到别的会话（${landed.slice(0, 8)}…）`,
              data: { landedComposerId: landed, via: 'selectorPath' },
            };
          }
          timingLog('codebuddy-switch', { commandId, byId: false, via: 'selectorPath', verified: !!landed });
          return { commandId, ok: true, data: { landedComposerId: landed, via: 'selectorPath' } };
        }
        if (!tabTitle)
          return byPath;
      }
      // 3) By title
      if (!tabTitle)
        return { commandId, ok: false, error: 'Tab not found: (no title)' };
      const value = await client.evaluate(codebuddyClickByValueExpression('tab', tabTitle));
      const result = clickResult(commandId, value);
      if (!result.ok)
        return result;
      const landed = wantId ? await this.awaitLandedTab(client, wantId) : '';
      if (wantId && landed && landed !== wantId) {
        return {
          commandId,
          ok: false,
          error: `点了「${tabTitle}」但落到别的会话（${landed.slice(0, 8)}…）`,
          data: { landedComposerId: landed, via: 'title' },
        };
      }
      timingLog('codebuddy-switch', { commandId, byId: false, verified: !!landed });
      return { commandId, ok: true, data: { landedComposerId: landed, via: 'title' } };
    }
    catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      return { commandId, ok: false, error };
    }
  }

  async activateCurrentTab(commandId: string): Promise<CommandResult> {
    const client = this.requireClient();
    if (!('evaluate' in client)) {
      return { commandId, ...client };
    }
    try {
      const listed = await client.evaluate(`(() => {
        ${CODEBUDDY_FRAME_JS}
        const scope = root.querySelector('.chat-group--focused') || root;
        return Array.from(scope.querySelectorAll(${JSON.stringify(CODEBUDDY_TAB_SEL)})).map((el) => {
          const titleEl = el.querySelector(${JSON.stringify(CODEBUDDY_TAB_TITLE_SEL)});
          const title = ((titleEl || el).textContent || '').replace(/\\s+/g, ' ').trim();
          const isActive = el.classList.contains('session-tab-active')
            || el.classList.contains('cb-tab-strip__tab--active')
            || el.getAttribute('aria-selected') === 'true';
          return { title, isActive };
        }).filter((t) => t.title);
      })()`);
      const tabs = (Array.isArray(listed) ? listed : []) as WindowSessionTab[];
      const title = pickWindowSession(tabs);
      if (!title) {
        timingLog('codebuddy-activate', { commandId, activated: false, n: tabs.length });
        return { commandId, ok: true, data: { activated: false } };
      }
      const clicked = await this.switchTab(commandId, title);
      if (!clicked.ok)
        return clicked;
      timingLog('codebuddy-activate', { commandId, activated: true, title });
      return {
        ...clicked,
        data: {
          ...(clicked.data && typeof clicked.data === 'object' ? clicked.data : {}),
          activated: true,
          title,
        },
      };
    }
    catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      return { commandId, ok: false, error };
    }
  }

  async newChat(commandId: string): Promise<CommandResult> {
    // New UI: the "+" lives in the workbench action bar, outside the webview.
    const workbench = this.workbenchClient;
    if (workbench && workbench.isConnected()) {
      try {
        const value = await workbench.evaluate(workbenchNewChatExpression(this.allowNativeChat));
        const result = clickResult(commandId, value);
        if (result.ok)
          return result;
      }
      catch {
        // fall through to the webview cascade (older CodeBuddy builds)
      }
    }
    // Old UI fallback: the "+" was a sibling inside the webview session tab bar.
    const client = this.requireClient();
    if (!('evaluate' in client)) {
      return { commandId, ...client };
    }
    try {
      const value = await client.evaluate(codebuddyClickByValueExpression('new_chat', ''));
      return clickResult(commandId, value);
    }
    catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      return { commandId, ok: false, error };
    }
  }

  async setMode(commandId: string, modeId: string): Promise<CommandResult> {
    const client = this.requireClient();
    if (!('evaluate' in client)) {
      return { commandId, ...client };
    }
    if (!modeId)
      return { commandId, ok: false, error: 'Missing modeId' };
    try {
      const opened = await client.evaluate(`(() => {
        ${CODEBUDDY_FRAME_JS}
        ${CODEBUDDY_PANE_JS}
        const el = pane.querySelector('[class*="mode-selector-module_modeButton"]');
        if (!el) return { ok: false, error: 'Mode dropdown not found' };
        el.click();
        return { ok: true };
      })()`);
      if (!opened || (opened as { ok?: boolean }).ok !== true) {
        return clickResult(commandId, opened);
      }
      await this.wait(DROPDOWN_WAIT_MS);
      const value = await client.evaluate(codebuddyClickByValueExpression('mode', modeId));
      return clickResult(commandId, value);
    }
    catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      return { commandId, ok: false, error };
    }
  }

  async setPermissionMode(commandId: string, permissionId: string): Promise<CommandResult> {
    const client = this.requireClient();
    if (!('evaluate' in client)) {
      return { commandId, ...client };
    }
    if (!permissionId)
      return { commandId, ok: false, error: 'Missing permissionId' };
    if (!isPermissionModeId(permissionId))
      return { commandId, ok: false, error: `Unknown permission mode: ${permissionId}` };
    try {
      const opened = await client.evaluate(`(() => {
        ${CODEBUDDY_FRAME_JS}
        ${CODEBUDDY_PANE_JS}
        const openItem = Array.from(root.querySelectorAll(${JSON.stringify(CODEBUDDY_PERMISSION_ITEM_SEL)}))
          .find(item => !item.closest('[inert], .chat-body-slot--hidden'));
        if (openItem) return { ok: true, alreadyOpen: true };
        const el = Array.from(pane.querySelectorAll(${JSON.stringify(CODEBUDDY_PERMISSION_TRIGGER_SEL)}))
          .find(btn => !btn.closest('[inert], .chat-body-slot--hidden'));
        if (!el) return { ok: false, error: 'Permission dropdown not found' };
        el.click();
        return { ok: true, alreadyOpen: false };
      })()`);
      if (!opened || (opened as { ok?: boolean }).ok !== true) {
        return clickResult(commandId, opened);
      }
      const openedByUs = (opened as { alreadyOpen?: boolean }).alreadyOpen !== true;
      if (openedByUs)
        await this.wait(DROPDOWN_WAIT_MS);
      const value = await client.evaluate(codebuddyClickByValueExpression('permission', permissionId));
      const result = clickResult(commandId, value);
      if (!result.ok && openedByUs) {
        // Leave the IDE as found when we opened the popover and no matching row was clicked.
        await client.evaluate(`(() => {
          ${CODEBUDDY_FRAME_JS}
          ${CODEBUDDY_PANE_JS}
          const openItem = Array.from(root.querySelectorAll(${JSON.stringify(CODEBUDDY_PERMISSION_ITEM_SEL)}))
            .find(item => !item.closest('[inert], .chat-body-slot--hidden'));
          if (!openItem) return { ok: true };
          const el = Array.from(pane.querySelectorAll(${JSON.stringify(CODEBUDDY_PERMISSION_TRIGGER_SEL)}))
            .find(btn => !btn.closest('[inert], .chat-body-slot--hidden'));
          if (el) el.click();
          return { ok: true };
        })()`).catch(() => {});
      }
      return result;
    }
    catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      return { commandId, ok: false, error };
    }
  }

  async setModel(commandId: string, modelId: string): Promise<CommandResult> {
    const client = this.requireClient();
    if (!('evaluate' in client)) {
      return { commandId, ...client };
    }
    if (!modelId)
      return { commandId, ok: false, error: 'Missing modelId' };
    try {
      const opened = await client.evaluate(`(() => {
        ${CODEBUDDY_FRAME_JS}
        ${CODEBUDDY_PANE_JS}
        const el = pane.querySelector(${JSON.stringify(CODEBUDDY_MODEL_TRIGGER_SEL)});
        if (!el) return { ok: false, error: 'Model dropdown not found' };
        el.click();
        return { ok: true };
      })()`);
      if (!opened || (opened as { ok?: boolean }).ok !== true) {
        return clickResult(commandId, opened);
      }
      await this.wait(DROPDOWN_WAIT_MS);
      const value = await client.evaluate(codebuddyClickModelExpression(modelId));
      return clickResult(commandId, value);
    }
    catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      return { commandId, ok: false, error };
    }
  }

  /**
   * Read the model list from the composer's model popover.
   *
   * Verified live against CodeBuddy CN 2026-09. The popover renders one
   * `model-select-module_modelItem` per model, with the clean name in a nested
   * `model-select-module_modelName` — the row's own textContent glues badges and
   * pricing onto the name ("Deepseek-V4.1-FlashHigh错峰使用0.11x"), so it must
   * not be used as the label. Group headers are `groupLabel`, not `modelItem`,
   * so the row selector already excludes them.
   *
   * Returns `{ options }` — the same shape as the Cursor executor, because the
   * web client reads `data.options`.
   */
  async getModelOptions(commandId: string): Promise<CommandResult> {
    const client = this.requireClient();
    if (!('evaluate' in client)) {
      return { commandId, ...client };
    }
    try {
      const opened = await client.evaluate(`(() => {
        ${CODEBUDDY_FRAME_JS}
        ${CODEBUDDY_PANE_JS}
        const el = pane.querySelector(${JSON.stringify(CODEBUDDY_MODEL_TRIGGER_SEL)});
        if (!el) return { ok: false, error: 'Model dropdown not found' };
        el.click();
        return { ok: true };
      })()`);
      if (!opened || (opened as { ok?: boolean }).ok !== true) {
        return clickResult(commandId, opened);
      }

      await this.wait(DROPDOWN_WAIT_MS);

      const options = await client.evaluate(`(() => {
        ${CODEBUDDY_FRAME_JS}
        ${CODEBUDDY_MODEL_ROWS_JS}
        return collectCodeBuddyModels();
      })()`) as { id: string; label: string }[];

      // The popover is only open because we opened it — leave the IDE as found.
      await client.evaluate(`(() => {
        ${CODEBUDDY_FRAME_JS}
        ${CODEBUDDY_PANE_JS}
        const el = pane.querySelector(${JSON.stringify(CODEBUDDY_MODEL_TRIGGER_SEL)});
        if (el) el.click();
        return { ok: true };
      })()`);

      if (!Array.isArray(options) || options.length === 0) {
        return { commandId, ok: false, error: 'Model list came back empty' };
      }
      return { commandId, ok: true, data: { options } };
    }
    catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      return { commandId, ok: false, error };
    }
  }

  async getPlanModelOptions(commandId: string, _selectorPath: string): Promise<CommandResult> {
    return notImplemented(commandId);
  }

  async setPlanModel(
    commandId: string,
    _selectorPath: string,
    _planModelId: string,
  ): Promise<CommandResult> {
    return notImplemented(commandId);
  }

  async clickAction(
    commandId: string,
    selectorPath: string,
    _actionLabel?: string,
  ): Promise<CommandResult> {
    if (selectorPath.includes('question-floating-module_singleQuestion_') && selectorPath.includes(CODEBUDDY_SINGLE_OPTION_MARK))
      return this.clickSingleOption(commandId, selectorPath);
    return this.clickPath(commandId, selectorPath);
  }
}
