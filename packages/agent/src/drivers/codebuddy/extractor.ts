import type { CdpClient } from '../../cdp/client.js';
import type { AgentStatus, CursorState } from '../../types.js';
import type { CodeBuddyLiveDump } from './live.js';
import { timingLog } from '../../timing-log.js';
import { emptyCursorState } from '../../types.js';
import { mapCodeBuddyLive } from './live.js';

const EVALUATE_TIMEOUT_MS = 12000;
const MAX_POLL_BACKOFF_MS = 5000;

/** Enter the inner agent iframe when evaluating on the coding-copilot webview. */
export const CODEBUDDY_FRAME_JS = `
  const shell = document.getElementById('active-frame');
  let root = document;
  try { const cd = shell && shell.contentDocument; if (cd && cd.body) root = cd; } catch (e) {}
`;

/**
 * Scope per-session queries to the active keep-alive slot (5.0 mounts inactive tabs with
 * `.chat-body-slot--hidden` and `visibility: hidden`), preferring `.chat-group--focused` in split-screen.
 * Embed right after `CODEBUDDY_FRAME_JS`; falls back to `root` on 4.x / VS Code builds.
 */
export const CODEBUDDY_PANE_JS = `
  const activeGroup = root.querySelector('.chat-group--focused');
  const activeSlot = (activeGroup && activeGroup.querySelector('.chat-body-slot[data-chat-slot-active="true"]'))
    || root.querySelector('.chat-body-slot[data-chat-slot-active="true"]');
  const pane = activeSlot || root;
  const paneScopeSel = activeSlot
    ? (activeGroup && activeGroup.contains(activeSlot)
      ? '.chat-group--focused .chat-body-slot[data-chat-slot-active="true"]'
      : '.chat-body-slot[data-chat-slot-active="true"]')
    : '';
`;

/**
 * Pending-decision surfaces.
 *
 * `.tool-menu .menu-item` is the one that matters: CodeBuddy CN 2026-09 renders
 * a shell command's Run / Skip / Reject actions there while the decision is
 * pending (verified live, see `dumpCodeBuddyLive`).
 *
 * `.card-buttons` is deliberately absent — it only ever holds the "Ask Each
 * Time" mode chooser and the "Run in Background" escape hatch, so treating it
 * as an approval source produced a phantom "Run in Background" entry.
 */
/**
 * Composer model popover (verified live on CodeBuddy CN 2026-09).
 *
 * The row's own textContent glues badges and pricing onto the name
 * ("Deepseek-V4.1-FlashHigh错峰使用0.11x"), so labels must come from the nested
 * `modelName` node. Group headers use `groupLabel`, not `modelItem`, so the row
 * selector already excludes them.
 */
export const CODEBUDDY_MODEL_TRIGGER_SEL = '[class*="model-select-module_trigger"]';
export const CODEBUDDY_PERMISSION_TRIGGER_SEL = '[class*="permission-selector-module_permissionButton"]';
export const CODEBUDDY_PERMISSION_ITEM_SEL = '[class*="permission-selector-module_dropdownItem_"]';
export const CODEBUDDY_PERMISSION_LABEL_SEL = '[class*="permission-selector-module_itemLabel_"]';
export const CODEBUDDY_MODEL_ITEM_SEL = '[class*="model-select-module_modelItem"]';
export const CODEBUDDY_MODEL_NAME_SEL = '[class*="model-select-module_modelName"]';
export const CODEBUDDY_TAB_SEL = '.session-tab, .cb-tab-strip__tab';
export const CODEBUDDY_TAB_TITLE_SEL = '.session-tab-name, .cb-tab-strip__name-text';

/** Inject after CODEBUDDY_FRAME_JS inside an evaluate; call collectCodeBuddyModels(). */
export const CODEBUDDY_MODEL_ROWS_JS = `
  const collectCodeBuddyModels = () => {
    const seen = new Set();
    const out = [];
    for (const row of Array.from(root.querySelectorAll(${JSON.stringify(CODEBUDDY_MODEL_ITEM_SEL)}))) {
      const nameEl = row.querySelector(${JSON.stringify(CODEBUDDY_MODEL_NAME_SEL)});
      const label = ((nameEl || row).textContent || '').replace(/\\s+/g, ' ').trim();
      if (!label || seen.has(label)) continue;
      seen.add(label);
      out.push({ id: label, label });
    }
    return out;
  };
`;

/**
 * Click the model row by name. The row (not the inner span) owns the React
 * onClick, so the click must land on it.
 */
export function codebuddyClickModelExpression(modelName: string): string {
  return `(() => {
    ${CODEBUDDY_FRAME_JS}
    const want = ${JSON.stringify(modelName)}.trim().toLowerCase();
    for (const row of Array.from(root.querySelectorAll(${JSON.stringify(CODEBUDDY_MODEL_ITEM_SEL)}))) {
      const nameEl = row.querySelector(${JSON.stringify(CODEBUDDY_MODEL_NAME_SEL)});
      const label = ((nameEl || row).textContent || '').replace(/\\s+/g, ' ').trim().toLowerCase();
      if (label === want || label.startsWith(want)) {
        row.click();
        return { ok: true };
      }
    }
    return { ok: false, error: 'Model row not found' };
  })()`;
}

export interface CodingCopilotTargetFields {
  url: string;
  webSocketDebuggerUrl?: string;
  id?: string;
  parentId?: string;
  openerId?: string;
  browserContextId?: string;
  title?: string;
}

export interface CodingCopilotPickHint {
  /** Workbench page id to bind the webview to. */
  workbenchId?: string;
  /** Other-window polls must not fall back to the first coding-copilot panel. */
  requireUnique?: boolean;
}

/**
 * Is this CDP target **named** as the coding-copilot chat webview?
 *
 * Stable CN / international (and macOS) name the extension in the webview URL:
 * `...&extensionId=Tencent-Cloud.coding-copilot&...`.
 */
export function isNamedCodingCopilotTargetUrl(url: string): boolean {
  return url.includes('coding-copilot');
}

/**
 * Is this CDP target the coding-copilot chat webview **on a build that dropped
 * the extension id**?
 *
 * Measured on CodeBuddy CN Insiders: `...&swVersion=5&extensionId=&platform=...`
 * — the id is empty, so the named check matches nothing and the slot never
 * attaches: the console shows the window but no session and no send target,
 * while the IDE itself is perfectly healthy. The companion webview in every
 * product names itself (`extensionId=CodeBuddy.overlay`), so "a vscode-webview
 * that does not claim the overlay id" identifies the panel here.
 *
 * ⚠️ This is deliberately **not** used on its own: other extension webviews can
 * look like this too, so the picker only falls back to it when no target is
 * named (see `pickCodingCopilotTarget`).
 */
export function isUnnamedCodingCopilotTargetUrl(url: string): boolean {
  if (!url.startsWith('vscode-webview://') || url.includes('extensionId=CodeBuddy.overlay'))
    return false;
  return /[?&]extensionId=(?:&|$)/.test(url);
}

/**
 * Pick the coding-copilot webview for one workbench.
 *
 * Heuristic, in order (Electron `/json` often omits parent links):
 * 1. `parentId` or `openerId` equals the active workbench id
 * 2. same `browserContextId` as that workbench target
 * 3. first coding-copilot target with a websocket (single-window fallback)
 *
 * Panel discovery is two-pass: targets that **name** the extension always win;
 * the unnamed shape (Insiders) is only considered when nothing is named, so a
 * second extension webview can never displace a real coding-copilot panel.
 */
export function pickCodingCopilotTarget<T extends CodingCopilotTargetFields>(
  targets: T[],
  hint?: CodingCopilotPickHint,
): T | undefined {
  const withSocket = targets.filter(t => Boolean(t.webSocketDebuggerUrl));
  const named = withSocket.filter(t => isNamedCodingCopilotTargetUrl(t.url));
  const panels = named.length > 0
    ? named
    : withSocket.filter(t => isUnnamedCodingCopilotTargetUrl(t.url));
  if (panels.length === 0)
    return undefined;
  const workbenchId = hint?.workbenchId;
  if (!workbenchId)
    return panels[0];

  const byParent = panels.find(t => t.parentId === workbenchId || t.openerId === workbenchId);
  if (byParent)
    return byParent;

  const workbench = targets.find(t => t.id === workbenchId);
  const ctx = workbench?.browserContextId;
  if (ctx) {
    const byCtx = panels.find(t => t.browserContextId === ctx);
    if (byCtx)
      return byCtx;
  }
  if (hint?.requireUnique)
    return undefined;
  return panels[0];
}

export function codebuddyClickExpression(path: string): string {
  return `(() => {
    ${CODEBUDDY_FRAME_JS}
    const el = root.querySelector(${JSON.stringify(path)});
    if (!el) return { ok: false, error: 'Element not found' };
    el.click();
    return { ok: true };
  })()`;
}

/**
 * Marker of a **single-question** questionnaire option row (`question-floating-module_optionItem_`), vs multi mode's `..._option_`.
 *
 * ⚠️ Keep this as a *duplicate* of the literal inside `dumpCodeBuddyLive`, never a dedupe:
 * that function is serialized into the page with `fn.toString()` (see its own doc), so a reference
 * to this const would be a page-side ReferenceError while tests (in-process) stay green.
 */
export const CODEBUDDY_SINGLE_OPTION_MARK = 'question-floating-module_optionItem_';

/**
 * Click one option of a **single-question** questionnaire (single mode).
 *
 * Measured live 2026-10-05 (CodeBuddy CN 1.106.1, probe over CDP on the coding-copilot webview):
 * one `click()` only paints `selected_` — nothing is submitted. The IDE's own
 * `question-floating.react` does `onOptionSelect(v); setTimeout(() => onSubmit(), 0)`, and that
 * `onSubmit` closes over the **previous** `selectedAnswer` state: on the first click it is still
 * empty (`if (!w) return`), so the submit is skipped; the *next* click submits `w`, i.e. the option
 * selected by the **previous** click — click A then B and the answer on the wire is A.
 *
 * So a single option row needs the two clicks a human ends up doing, but packed correctly:
 *   1. click → wait for `selected_` on that very row (React's re-render, so the IDE state now holds it);
 *   2. click again → `onSubmit` now closes over this option and submits **it**.
 * If the row is already `selected_` before we click, one click is enough (that click is the submit) —
 * click twice there would only risk a double submit on a fixed IDE. The same guard runs after the
 * second click: the questionnaire root unmounting means the answer is in, stop.
 *
 * Only for single mode. Multi mode's `option_` rows are toggles (`answers.includes(x) ? remove : add`)
 * and multi-select questions would be *un*selected by a second click — never route them here.
 *
 * Entry when the overlay is already gone (answered by an earlier click / dismissed / collapsed — the
 * extractor treats collapsed as "no questionnaire"): report `ok` instead of `Element not found`.
 * The select-then-confirm round trip takes ~1s, so a user tapping a *second* option inside that window
 * would otherwise get a scary "选项没点上" for a question that is in fact already answered (the card
 * unmounts on the next extract). A row that is missing while the overlay is still open stays an error.
 */
export function codebuddySingleOptionClickExpression(path: string): string {
  return `(async () => {
    ${CODEBUDDY_FRAME_JS}
    const SELECTED = 'question-floating-module_selected_';
    const ROOT_SEL = '[class*="question-floating-module_singleQuestion_"]';
    const FLOATING_SEL = '[class*="question-floating-module_questionFloating_"]';
    const COLLAPSED = 'question-floating-module_collapsed_';
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const isSelected = (el) => !!el && typeof el.className === 'string' && el.className.includes(SELECTED);
    const alive = () => !!root.querySelector(FLOATING_SEL) && !!root.querySelector(${JSON.stringify(path)});
    const first = root.querySelector(${JSON.stringify(path)});
    if (!first) {
      const qRoot = root.querySelector(FLOATING_SEL);
      if (!qRoot) return { ok: true, via: 'questionnaire-gone' };
      if (typeof qRoot.className === 'string' && qRoot.className.includes(COLLAPSED))
        return { ok: true, via: 'questionnaire-collapsed' };
      return { ok: false, error: 'Element not found' };
    }
    if (!first.closest(ROOT_SEL)) return { ok: false, error: 'Not a single-question option' };
    const alreadySelected = isSelected(first);
    first.click();
    if (alreadySelected) {
      // The click was the submit (the IDE submits the answer already held in its state).
      for (let i = 0; i < 24 && alive(); i++) await sleep(25);
      return { ok: true, via: 'single-submit' };
    }
    // Wait for React to paint the selection — the next click must read it as the "previous" answer.
    let landed = null;
    for (let i = 0; i < 32; i++) {
      landed = root.querySelector(${JSON.stringify(path)});
      if (!landed || isSelected(landed)) break;
      await sleep(25);
    }
    if (!alive()) return { ok: true, via: 'single-submitted' };
    if (!isSelected(landed)) return { ok: true, via: 'single-select-unconfirmed' };
    // Grace beat: a fixed IDE that submits on the first click would drop the overlay here.
    await sleep(120);
    const again = root.querySelector(${JSON.stringify(path)});
    if (!again || !alive()) return { ok: true, via: 'single-submitted' };
    again.click();
    for (let i = 0; i < 40 && alive(); i++) await sleep(25);
    return { ok: true, via: 'single-confirm' };
  })()`;
}

/**
 * 只按 data-session-tab-id 精确点击会话行。
 *
 * codebuddyClickByValueExpression('tab', ...) 为了兼容按标题点击混用了
 * title.startsWith(want) / want.startsWith(title) 模糊匹配；当 want 是会话 id 时，
 * 空标题行会让 want.startsWith('') 恒真，首行被误点，进而「切到别的会话」。
 * 有真实 id 时必须走这里。
 */
export function codebuddyClickTabByIdExpression(sessionId: string): string {
  return `(() => {
    ${CODEBUDDY_FRAME_JS}
    const want = ${JSON.stringify(sessionId)}.trim().toLowerCase();
    const tabs = Array.from(root.querySelectorAll(${JSON.stringify(CODEBUDDY_TAB_SEL)}));
    const hit = tabs.find((t) => (t.getAttribute('data-session-tab-id') || '').toLowerCase() === want);
    if (!hit) return { ok: false, error: 'Element not found' };
    hit.click();
    return { ok: true };
  })()`;
}

/**
 * Click a row by value. For `kind = 'tab'`, prefer `codebuddyClickTabByIdExpression`
 * when the caller has a real session id; this expression matches a title
 * (exact → prefix fallback) and remains the fallback for id-less rows.
 */
export function codebuddyClickByValueExpression(kind: 'tab' | 'mode' | 'permission' | 'model' | 'new_chat', value: string): string {
  return `(() => {
    ${CODEBUDDY_FRAME_JS}
    const want = ${JSON.stringify(value)}.trim().toLowerCase();
    function textOf(el) {
      return (el && (el.textContent || el.getAttribute('aria-label') || '') || '').replace(/\\s+/g, ' ').trim();
    }
    function click(el) {
      if (!el) return { ok: false, error: 'Element not found' };
      el.click();
      return { ok: true };
    }
    const kind = ${JSON.stringify(kind)};
    if (kind === 'tab') {
      const tabs = Array.from(root.querySelectorAll(${JSON.stringify(CODEBUDDY_TAB_SEL)}));
      const hit = tabs.find((t) => {
        const id = (t.getAttribute('data-session-tab-id') || '').toLowerCase();
        const title = textOf(t.querySelector(${JSON.stringify(CODEBUDDY_TAB_TITLE_SEL)}) || t).toLowerCase();
        return id === want || title === want || title.startsWith(want) || want.startsWith(title);
      });
      return click(hit);
    }
    if (kind === 'mode') {
      // 5.0 keeps the historical craft id but renders it as "Standard"
      // (zh: 标准 / 標準) and adds Plan / PTC. Rows carry the IDE's localized
      // labels, so a canonical id must match any of its known labels.
      const aliases = {
        craft: ['standard', '标准', '標準', 'craft'],
        plan: ['plan', '计划', '計劃'],
        ask: ['ask', '仅回答', '僅回答'],
        ptc: ['ptc'],
      }[want] || [want];
      const rows = Array.from(root.querySelectorAll('[class*="mode-selector-dropdown-module_item"]'))
        .map(el => ({ el, t: textOf(el).toLowerCase() }));
      const hit = rows.find(row => aliases.indexOf(row.t) !== -1)
        || rows.find(row => row.t && aliases.some(a => row.t.startsWith(a) || a.startsWith(row.t) || row.t.includes(a)));
      return click(hit && hit.el);
    }
    if (kind === 'permission') {
      const aliases = {
        default: ['default', 'default permissions', '默认权限', '預設權限'],
        'full-access': ['full-access', 'full access', '完全访问', '完全訪問', '全部权限', '全部權限'],
      }[want];
      if (!aliases) return { ok: false, error: 'Unknown permission mode' };
      const rows = Array.from(root.querySelectorAll(${JSON.stringify(CODEBUDDY_PERMISSION_ITEM_SEL)}))
        .filter(el => !el.closest('[inert], .chat-body-slot--hidden'))
        .map((el) => {
          const labelEl = el.querySelector(${JSON.stringify(CODEBUDDY_PERMISSION_LABEL_SEL)});
          return { el, t: textOf(labelEl || el).toLowerCase() };
        });
      const hit = rows.find(row => aliases.indexOf(row.t) !== -1)
        || rows.find(row => row.t && aliases.some(a => row.t.startsWith(a)));
      return click(hit && hit.el);
    }
    if (kind === 'model') {
      const items = Array.from(root.querySelectorAll(
        '[class*="model-select"] [class*="item"], [class*="model-dropdown"] [class*="item"], [role="menuitem"], [role="option"]'
      ));
      const hit = items.find((el) => {
        const t = textOf(el).toLowerCase();
        return t === want || t.startsWith(want) || want.startsWith(t) || t.includes(want);
      });
      return click(hit);
    }
    const newChatSelectors = [
      '[class*="session-tab-add"]',
      '[class*="new-chat"]',
      '[class*="new-session"]',
      '[aria-label="New Chat"]',
      '[aria-label="New chat"]',
      '[aria-label="新建会话"]',
      '[aria-label="新建对话"]',
      '[title="New Chat"]',
    ];
    for (const sel of newChatSelectors) {
      try {
        const el = root.querySelector(sel);
        if (el) { el.click(); return { ok: true }; }
      } catch (e) {}
    }
    return { ok: false, error: 'New Chat button not found' };
  })()`;
}

/**
 * Runs inside the coding-copilot webview via Runtime.evaluate.
 * Must be self-contained (serialized with fn.toString). Live widgets only.
 */
export function dumpCodeBuddyLive(): CodeBuddyLiveDump | null {
  try {
    const shell = document.getElementById('active-frame');
    let root: Document = document;
    try {
      const cd = (shell as HTMLIFrameElement | null)?.contentDocument;
      if (cd && cd.body)
        root = cd;
    }
    catch { /* stay on document */ }

    const activeGroup = root.querySelector('.chat-group--focused');
    const activeSlot = (activeGroup && activeGroup.querySelector('.chat-body-slot[data-chat-slot-active="true"]'))
      || root.querySelector('.chat-body-slot[data-chat-slot-active="true"]');
    const pane: Document | Element = activeSlot || root;
    const paneScopeSel = activeSlot
      ? (activeGroup && activeGroup.contains(activeSlot)
          ? '.chat-group--focused .chat-body-slot[data-chat-slot-active="true"]'
          : '.chat-body-slot[data-chat-slot-active="true"]')
      : '';

    function textOf(el: Element | null): string {
      return (el?.textContent || el?.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
    }

    const esc = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
      ? (s: string) => CSS.escape(s)
      : (s: string) => s.replace(/([^\w-])/g, '\\$1').replace(/^(\d)/, '\\3$1 ');

    function buildSelectorPath(el: Element): string {
      const parts: string[] = [];
      let cur: Element | null = el;
      while (cur && cur !== pane && cur !== document.body && parts.length < 8) {
        let seg = cur.tagName.toLowerCase();
        if (cur.id) {
          seg += `#${esc(cur.id)}`;
          parts.unshift(seg);
          break;
        }
        const raw = typeof cur.className === 'string' ? cur.className : '';
        const cls = raw.trim().split(/\s+/).filter(Boolean).slice(0, 2);
        if (cls.length) {
          seg += `.${cls.map(c => esc(c)).join('.')}`;
        }
        const parent: Element | null = cur.parentElement;
        if (parent) {
          const siblings = Array.from(parent.children).filter(c => c.tagName === cur!.tagName);
          if (siblings.length > 1) {
            seg += `:nth-of-type(${siblings.indexOf(cur) + 1})`;
          }
        }
        parts.unshift(seg);
        cur = parent;
      }
      const path = parts.join(' > ');
      return paneScopeSel && pane.contains(el) ? `${paneScopeSel} ${path}` : path;
    }

    const input = pane.querySelector(
      '[class*="chat-input-module_container"] [data-slate-editor="true"]',
    ) || pane.querySelector('[data-slate-editor="true"]');

    // --- Pending approvals ------------------------------------------------
    //
    // Verified live against CodeBuddy CN 2026-09 (CDP 9223). A shell command
    // waiting for a decision renders its actions in the transcript card's
    // bottom menu, not as loose buttons:
    //
    //   div.assistant-message-tool.execute-command
    //     div.tool-inner.border.tool-status-pending
    //       div.card-bottom
    //         div.tool-menu                       ← exists only while pending
    //           div.menu-title                    "Run Command?"
    //                                             | "Contains dangerous command, run anyway?"
    //           div.menu-content
    //             div.menu-item  Run / Skip / Reject
    //
    // So one card = one approval carrying three actions, not three approvals.
    // `.card-buttons` is skipped on purpose: it holds only "Ask Each Time" and
    // "Run in Background".
    const pendingApprovals: CodeBuddyLiveDump['pendingApprovals'] = [];
    const seenApprovalCards = new Set<Element>();
    for (const menu of Array.from(pane.querySelectorAll('.tool-menu'))) {
      if (menu.closest('[inert], .chat-body-slot--hidden'))
        continue;
      const card = menu.closest('.assistant-message-tool');
      if (!card || seenApprovalCards.has(card))
        continue;
      const items = Array.from(menu.querySelectorAll('.menu-item'))
        .filter(item => !item.closest('[inert], .chat-body-slot--hidden'));
      if (items.length === 0)
        continue;
      seenApprovalCards.add(card);

      const actions = items.map((item) => {
        const label = textOf(item);
        const type: 'approve' | 'reject' = /^(run|运行|allow|允许|accept|接受)$/i.test(label)
          ? 'approve'
          : 'reject';
        return { label, type, selectorPath: buildSelectorPath(item) };
      });
      // Read the description from the header only. Verified live: the danger
      // menu's settings gear renders a Tooltip that leaves a stale
      // `.command-text` node (holding a PREVIOUS command) inside
      // `.menu-title-settings`, so an unscoped `.command-text` query can pick
      // up the wrong command.
      //
      // CommandTitle renders `.command-text`, or `.command-text-expanded` once
      // the result is expanded (defaultShowResult=true for execute-command, so
      // the expanded form is the common one). Non-shell cards (file writes,
      // deletes, ...) have no command text, so fall back to the header itself.
      const headerEl = card.querySelector('.card-header');
      const commandEl = headerEl?.querySelector('.command-text, .command-text-expanded')
        || headerEl?.querySelector('.card-header-top .left')
        || headerEl;
      const menuTitleEl = menu.querySelector('.menu-title-danger-text')
        || menu.querySelector('.menu-title');
      const description = textOf(commandEl)
        || textOf(menuTitleEl)
        || 'Pending approval';
      const approvePath = actions.find(a => a.type === 'approve')?.selectorPath ?? actions[0].selectorPath;
      pendingApprovals.push({
        id: `tool:${description.slice(0, 120)}`,
        selectorPath: approvePath,
        description,
        actions,
      });
    }

    // 5.0 ToolApprovalMenu (ToolPermissionBar & high-credit-approval-floating-module).
    // High-credit approvals can dual-mount an inline card and a floating tray copy;
    // prefer the floating copy when present and only fall back to inline otherwise.
    const seenApprovalIds = new Set<string>(pendingApprovals.map(p => p.id));
    const hasFloatingHighCredit = Array.from(
      pane.querySelectorAll('[class*="high-credit-approval-floating-module_highCreditApproval_"] .tool-approval-menu'),
    ).some(m => !m.closest('[data-high-credit-inline]')
      && !m.classList.contains('tool-approval-menu--disabled')
      && !m.closest('[inert], .chat-body-slot--hidden'));
    const approvalRejectRe = /deny|reject|cancel|skip|取消|拒绝|跳过/i;
    const approvalApproveRe = /^(?:run|运行|allow|允许|accept|接受|confirm|确认|always allow|本?次?会话内?(?:始终)?允许|始终允许)/i;
    for (const menu of Array.from(pane.querySelectorAll('.tool-approval-menu'))) {
      if (menu.classList.contains('tool-approval-menu--disabled'))
        continue;
      if (menu.closest('[inert], .chat-body-slot--hidden'))
        continue;
      if (hasFloatingHighCredit && menu.closest('[data-high-credit-inline]'))
        continue;
      const card = menu.closest('.assistant-message-tool');
      if (card && seenApprovalCards.has(card))
        continue;

      const items = Array.from(menu.querySelectorAll('.approval-menu-item')).filter(
        el => !el.classList.contains('approval-menu-item--disabled')
          && el.getAttribute('aria-disabled') !== 'true'
          && !el.closest('[inert], .chat-body-slot--hidden'),
      );
      if (items.length === 0)
        continue;
      if (card)
        seenApprovalCards.add(card);

      const titleEl = menu.querySelector('.approval-menu-title-text');
      const titleText = (titleEl?.getAttribute('aria-label') || '').trim() || textOf(titleEl);
      const subText = textOf(menu.querySelector('.approval-menu-subtitle'));
      // Scope fallback <pre>/<code> lookup to .execute-command so non-Bash tools
      // do not pull large JSON/diff payloads into the approval description.
      const ideContent = menu.closest('.ide-tool-content');
      const cmdEl = ideContent?.querySelector('.command-text, .command-text-expanded')
        || (menu.closest('.execute-command') ? ideContent?.querySelector('pre, code') : ideContent?.querySelector('.execute-command pre, .execute-command code'))
        || null;
      const cmdText = !subText ? textOf(cmdEl).slice(0, 200) : '';
      const detailText = subText || cmdText;
      const descParts: string[] = [];
      if (titleText)
        descParts.push(titleText);
      if (detailText && detailText !== titleText)
        descParts.push(detailText);
      const description = descParts.join(' — ') || 'Pending approval';

      const actions = items.map((item) => {
        const label = textOf(item);
        const type: 'approve' | 'reject' = !approvalRejectRe.test(label) && approvalApproveRe.test(label)
          ? 'approve'
          : 'reject';
        return { label, type, selectorPath: buildSelectorPath(item) };
      });

      const baseId = `approval:${description.slice(0, 120)}`;
      let id = baseId;
      let dupIdx = 1;
      while (seenApprovalIds.has(id)) {
        id = `${baseId}#${dupIdx}`;
        dupIdx += 1;
      }
      seenApprovalIds.add(id);

      pendingApprovals.push({
        id,
        selectorPath: actions.find(a => a.type === 'approve')?.selectorPath ?? actions[0].selectorPath,
        description,
        actions,
      });
    }

    // Floating / modal confirmations that are not transcript cards. Each is a
    // single button, so they keep the one-approval-per-button shape.
    const flatApprovalSel = [
      '[class*="execute-command-compact__btn--allow"]',
      '[class*="execute-command-compact__btn--deny"]',
      '[class*="roots-confirm-card__actions"] button',
      '[class*="checkpoint-confirm-dialog"] button',
      '[class*="high-credit-approval-floating-module_confirm"]',
      '[class*="high-credit-approval-floating-module_reject"]',
    ].join(',');
    Array.from(pane.querySelectorAll(flatApprovalSel))
      .filter(el => !el.closest('[inert], .chat-body-slot--hidden'))
      .forEach((el, i) => {
        const cls = typeof el.className === 'string' ? el.className : '';
        const isDeny = /deny|reject/.test(cls) || /deny|reject|取消|拒绝/.test(textOf(el).toLowerCase());
        pendingApprovals.push({
          id: el.id || `approval-${i}`,
          selectorPath: buildSelectorPath(el),
          description: textOf(el) || (isDeny ? 'Deny' : 'Allow'),
          isDeny,
        });
      });

    // Session tabs: both sidebar row data and the source of "which session
    // owns the questionnaire" (the overlay hangs on the current composer).
    // Extract before the questionnaire block so the questionnaire can see activeTab.
    //
    // ⚠️ **Two tab generations**, measured 2026-11-13 on CodeBuddy CN Insiders
    // 1.122.1: the pre-1.122 panel rendered `.session-tab` rows; the current one
    // renders `.cb-tab-strip__tab`. Both keep `data-session-tab-id` and
    // `aria-selected`, and neither class name is a prefix of the other, so a
    // combined selector is safe — hard-coding either alone silently yields zero
    // tabs, and the console then reads "暂无会话" while the disk index is full.
    const chatTabs = Array.from(root.querySelectorAll('.session-tab, .cb-tab-strip__tab')).map((el) => {
      const id = el.getAttribute('data-session-tab-id') || '';
      const titleEl = el.querySelector('.session-tab-name, .cb-tab-strip__name-text');
      const isActive = (!activeGroup || activeGroup.contains(el))
        && (el.classList.contains('session-tab-active')
          || el.classList.contains('cb-tab-strip__tab--active')
          || el.getAttribute('aria-selected') === 'true');
      return {
        id,
        title: textOf(titleEl || el),
        isActive,
        // Row-level "running": generating session tabs have agent-state-spinner (4.x) or
        // 5.0 AgentStateIndicator running variants / aria-label="Running".
        running: el.querySelector(
          '.agent-state-spinner, .agent-state-running, .agent-state-preparing, .agent-state-summarizing, .agent-state-cancelling, .agent-state-waiting_background_agents, .agent-state-indicator [aria-label="Running"]',
        ) !== null,
        // Row-level "needs attention": awaiting confirm (approval / questionnaire) tabs have
        // agent-state-question (4.x) or 5.0 waiting_user_input / aria-label="Waiting for confirmation".
        needsAttention: el.querySelector(
          '.agent-state-question, .agent-state-waiting_user_input, .agent-state-indicator [aria-label="Waiting for confirmation"]',
        ) !== null,
        // Row-level "finished, result not yet seen": terminal unread session
        // tabs have a small dot (agent-state-dot). Same origin as the two
        // above: genie's AgentStateIndicator: error > question > spinner > dot.
        unread: el.querySelector('.agent-state-dot') !== null,
        selectorPath: buildSelectorPath(el),
      };
    });

    const activeTab = chatTabs.find(t => t.isActive);

    // --- Questionnaire (AskQuestion overlay) --------------------------------
    //
    // Structure checked against CodeBuddy's own bundle source
    // (question-floating.react.js + CSS Modules):
    //   Root `question-floating-module_questionFloating_<hash>`; CSS Modules
    //   hashes change, so always prefix-match with `[class*="..."]`, **and
    //   keep the trailing underscore on the prefix** (`option_` / `optionItem_`
    //   written separately) so option / optionItem / options do not collide;
    //   when collapsed the content is not rendered at all (React conditional)
    //   — treat as no questionnaire.
    //   · single mode (one question, not multi-select): singleQuestion →
    //     questionText + optionItem (optionLetter / optionText / `selected_`
    //     class) + customInputRow (Other, input.customInput);
    //     **clicking an option submits; no footer** (Skip / Continue paths empty).
    //   · multi mode (several questions or one multi-select): multiQuestion →
    //     questionBlock × N (questionNumber / questionText / `multiBadge_`=
    //     multi-select / option rows) + footer (skipBtn / continueBtn;
    //     continue with `disabled_` class = unanswered questions remain).
    // ⚠️ Live trigger on this machine collided with the user using CodeBuddy
    //    (cannot send a test message into an active session), so this block
    //    follows the bundle structure and is **pending live verification**:
    //    when a real questionnaire appears, run
    //    `scripts/probes/probe-live-extract.ts` and inspect the questionnaire
    //    field in the dump.
    const hasQClass = (el: Element | null, marker: string): boolean =>
      !!el && typeof el.className === 'string' && el.className.includes(marker);
    const nthOfTypeOf = (el: Element): number => {
      const parent = el.parentElement;
      if (!parent)
        return 1;
      const sameTag = Array.from(parent.children).filter(c => c.tagName === el.tagName);
      return sameTag.indexOf(el) + 1;
    };
    let questionnaire: CodeBuddyLiveDump['questionnaire'] = null;
    const qRoot = pane.querySelector('[class*="question-floating-module_questionFloating_"]');
    if (qRoot && !hasQClass(qRoot, 'question-floating-module_collapsed_')) {
      type QOptions = NonNullable<CodeBuddyLiveDump['questionnaire']>['questions'][number]['options'];
      const qPrefix = paneScopeSel ? `${paneScopeSel} ` : '';
      let totalLabel = '';
      const questions: NonNullable<CodeBuddyLiveDump['questionnaire']>['questions'] = [];
      const single = qRoot.querySelector('[class*="question-floating-module_singleQuestion_"]');
      const multi = qRoot.querySelector('[class*="question-floating-module_multiQuestion_"]');
      if (single) {
        const options: QOptions = [];
        for (const el of Array.from(single.querySelectorAll('[class*="question-floating-module_optionItem_"]'))) {
          options.push({
            letter: textOf(el.querySelector('[class*="question-floating-module_optionLetter_"]')),
            label: textOf(el.querySelector('[class*="question-floating-module_optionText_"]')),
            isFreeform: false,
            selected: hasQClass(el, 'question-floating-module_selected_'),
            selectorPath:
              `${qPrefix}[class*="question-floating-module_singleQuestion_"]`
              + ` [class*="question-floating-module_optionItem_"]:nth-of-type(${nthOfTypeOf(el)})`,
          });
        }
        const customRow = single.querySelector('[class*="question-floating-module_customInputRow_"]');
        if (customRow) {
          options.push({
            letter: String.fromCharCode(65 + options.length),
            label: 'Other',
            isFreeform: true,
            selected: hasQClass(customRow, 'question-floating-module_selected_'),
            selectorPath: `${qPrefix}[class*="question-floating-module_singleQuestion_"] [class*="question-floating-module_customInputRow_"]`,
          });
        }
        questions.push({
          number: '1',
          text: textOf(single.querySelector('[class*="question-floating-module_questionText_"]')),
          options,
          isActive: true,
          multiSelect: false,
        });
      }
      else if (multi) {
        const blocks = Array.from(multi.querySelectorAll('[class*="question-floating-module_questionBlock_"]'));
        for (let bi = 0; bi < blocks.length; bi++) {
          const block = blocks[bi];
          const options: QOptions = [];
          for (const el of Array.from(block.querySelectorAll('[class*="question-floating-module_option_"]'))) {
            options.push({
              letter: textOf(el.querySelector('[class*="question-floating-module_optionLetter_"]')),
              label: textOf(el.querySelector('[class*="question-floating-module_optionText_"]')),
              isFreeform: false,
              selected: hasQClass(el, 'question-floating-module_selected_'),
              selectorPath:
                `${qPrefix}[class*="question-floating-module_questionBlock_"]:nth-of-type(${nthOfTypeOf(block)})`
                + ` [class*="question-floating-module_option_"]:nth-of-type(${nthOfTypeOf(el)})`,
            });
          }
          const customRow = block.querySelector('[class*="question-floating-module_customInputRow_"]');
          if (customRow) {
            options.push({
              letter: String.fromCharCode(65 + options.length),
              label: 'Other',
              isFreeform: true,
              selected: hasQClass(customRow, 'question-floating-module_selected_'),
              selectorPath:
                `${qPrefix}[class*="question-floating-module_questionBlock_"]:nth-of-type(${nthOfTypeOf(block)})`
                + ` [class*="question-floating-module_customInputRow_"]`,
            });
          }
          const rawNumber = textOf(block.querySelector('[class*="question-floating-module_questionNumber_"]'));
          questions.push({
            number: (rawNumber || String(bi + 1)).replace(/[.．、]\s*$/, '') || String(bi + 1),
            text: textOf(block.querySelector('[class*="question-floating-module_questionText_"]')),
            options,
            isActive: bi === 0,
            // "Multi-select" badge only renders on multiSelect questions (confirmed in JSX)
            multiSelect: !!block.querySelector('[class*="question-floating-module_multiBadge_"]'),
          });
        }
      }
      else if (qRoot.querySelector('[data-question-options]') || qRoot.querySelector('[class*="question-floating-module_optionItem_"]')) {
        const pageInfo = textOf(qRoot.querySelector('[class*="question-floating-module_pageInfo_"]'));
        const pageMatch = /^(\d+)\s*\/\s*(\d+)$/.exec(pageInfo);
        const number = pageMatch ? pageMatch[1] : '1';
        totalLabel = pageMatch ? `${pageMatch[1]}/${pageMatch[2]}` : '';
        const optionsRoot = qRoot.querySelector('[data-question-options]') || qRoot;
        const optionsSel = optionsRoot !== qRoot ? '[data-question-options] ' : '';
        const multiSelect = hasQClass(optionsRoot, 'question-floating-module_optionsMulti_')
          || !!optionsRoot.querySelector('[class*="question-floating-module_checkbox_"]');
        const options: QOptions = [];
        for (const el of Array.from(optionsRoot.querySelectorAll('[class*="question-floating-module_optionItem_"]'))) {
          const idx = options.length;
          options.push({
            letter: textOf(el.querySelector('[class*="question-floating-module_optionLetter_"]')) || String(idx + 1),
            label: textOf(el.querySelector('[class*="question-floating-module_optionText_"]')) || textOf(el),
            isFreeform: false,
            selected: hasQClass(el, 'question-floating-module_selected_'),
            selectorPath:
              `${qPrefix}[class*="question-floating-module_questionFloating_"]`
              + ` ${optionsSel}[class*="question-floating-module_optionItem_"]:nth-of-type(${nthOfTypeOf(el)})`,
          });
        }
        const customRow = qRoot.querySelector('[class*="question-floating-module_customInputRow_"]');
        if (customRow) {
          options.push({
            letter: String(options.length + 1),
            label: 'Other',
            isFreeform: true,
            selected: hasQClass(customRow, 'question-floating-module_selected_'),
            selectorPath: `${qPrefix}[class*="question-floating-module_questionFloating_"] [class*="question-floating-module_customInputRow_"]`,
          });
        }
        questions.push({
          number,
          text: textOf(qRoot.querySelector('[class*="question-floating-module_questionText_"]')),
          options,
          isActive: true,
          multiSelect,
        });
      }
      if (questions.length > 0) {
        const skipBtn = qRoot.querySelector('[class*="question-floating-module_skipBtn_"]');
        const closeBtn = !single && !multi ? qRoot.querySelector('[class*="question-floating-module_closeBtn_"]') : null;
        const continueBtn = qRoot.querySelector('[class*="question-floating-module_continueBtn_"]')
          || (!single && !multi ? qRoot.querySelector('[class*="question-floating-module_primaryBtn_"]') : null);
        // Button copy is IDE truth: CodeBuddy's primary is **Complete**
        // (bundle `questionFloating.complete`, with a ⏎ icon on the right),
        // unlike Cursor's Continue. Strip shortcut glyphs (⏎ may be an icon
        // or text); the web copies this label as-is.
        const actionTextOf = (el: Element | null): string =>
          // `^` = Windows Ctrl glyph (see the actionLabelOf note in dom-extractor.ts)
          textOf(el).replace(/[⌘⌃⌥⇧^⏎]/g, '').replace(/\s+/g, ' ').trim();
        const skipTarget = skipBtn || closeBtn;
        let skipSelectorPath = '';
        if (skipBtn)
          skipSelectorPath = `${qPrefix}[class*="question-floating-module_skipBtn_"]`;
        else if (closeBtn)
          skipSelectorPath = `${qPrefix}[class*="question-floating-module_closeBtn_"]`;
        const continueSelectorPath = continueBtn
          ? `${qPrefix}[class*="question-floating-module_${hasQClass(continueBtn, 'question-floating-module_primaryBtn_') ? 'primaryBtn_' : 'continueBtn_'}"]`
          : '';
        questionnaire = {
          composerId: activeTab?.id || '',
          questions,
          activeIndex: 0,
          totalLabel,
          skipSelectorPath,
          continueSelectorPath,
          continueDisabled: !!continueBtn && (continueBtn.hasAttribute('disabled') || hasQClass(continueBtn, 'question-floating-module_disabled_')),
          skipLabel: actionTextOf(skipTarget),
          continueLabel: actionTextOf(continueBtn),
        };
      }
    }

    // Generating = current session tab is spinning (IDE's own running truth,
    // same source as the web's row-level loading). The old path looked for
    // `[class*="stop"]` on the composer bottom-right stop button — measured
    // 2026-09-18 probe: that button has **no** stop class / aria-label, 0
    // hits in the whole tree, so the check was permanently dead (agentStatus
    // stayed idle for the whole generation).
    const statusEl = pane.querySelector('[class*="exec-status-text"], [role="status"]');
    const activity = textOf(statusEl) || null;

    let agentStatus: AgentStatus = 'idle';
    if (pendingApprovals.length > 0)
      agentStatus = 'waiting_approval';
    else if (activeTab?.running)
      agentStatus = 'generating';
    else if (activity && /runn|generat|think|tool/i.test(activity))
      agentStatus = 'generating';

    const modeBtn = pane.querySelector('[class*="mode-selector-module_modeButton"]');
    const modelBtn = pane.querySelector('[class*="model-select-module_trigger"]');
    // 5.0 renamed the `craft` mode to Standard (zh: 标准 / 標準) and added
    // Plan / PTC. Detect it from the 5.0-only keep-alive slot / tab strip or
    // from a 5.0-only label, so 4.x keeps its Craft/Ask list.
    const rawModeLabel = textOf(modeBtn) || '';
    const five = !!root.querySelector('.chat-body-slot, .cb-tab-strip__tab')
      || ['standard', '标准', '標準', 'ptc'].includes(rawModeLabel.toLowerCase());
    const modeCatalog = five
      ? [
          { id: 'craft', label: 'Standard', aliases: ['standard', '标准', '標準', 'craft'] },
          { id: 'plan', label: 'Plan', aliases: ['plan', '计划', '計劃'] },
          { id: 'ask', label: 'Ask', aliases: ['ask', '仅回答', '僅回答'] },
          { id: 'ptc', label: 'PTC', aliases: ['ptc'] },
        ]
      : [
          { id: 'craft', label: 'Craft', aliases: ['craft'] },
          { id: 'ask', label: 'Ask', aliases: ['ask'] },
        ];
    const modeLabel = modeCatalog.find(m => m.aliases.includes(rawModeLabel.toLowerCase()))?.label
      ?? (rawModeLabel || modeCatalog[0].label);
    const permissionBtn = Array.from(
      pane.querySelectorAll('[class*="permission-selector-module_permissionButton"]'),
    ).find(el => !el.closest('[inert], .chat-body-slot--hidden')) ?? null;
    const rawPermissionLabel = textOf(
      permissionBtn?.querySelector('[class*="permission-selector-module_currentLabel_"]') || permissionBtn,
    ) || '';
    const rawPermissionLower = rawPermissionLabel.toLowerCase();
    const permissionCatalog = [
      { id: 'default', label: 'Default Permissions', aliases: ['default', 'default permissions', '默认权限', '預設權限'] },
      { id: 'full-access', label: 'Full Access', aliases: ['full-access', 'full access', '完全访问', '完全訪問', '全部权限', '全部權限'] },
    ];
    const permissionLabel = (
      permissionCatalog.find(p => p.aliases.includes(rawPermissionLower))
      ?? permissionCatalog.find(p => rawPermissionLower && p.aliases.some(a => rawPermissionLower.startsWith(a)))
    )?.label ?? (rawPermissionLabel || 'Permissions');
    const modelLabel = textOf(modelBtn) || 'Auto';

    const liveActions: CodeBuddyLiveDump['liveActions'] = {};
    const actionBtns = Array.from(
      pane.querySelectorAll('[class*="assistant-message-tool"] button, [class*="tool-call"] button'),
    );
    actionBtns.forEach((el, i) => {
      const label = textOf(el);
      if (!label)
        return;
      const lower = label.toLowerCase();
      let type: 'run' | 'skip' | 'allow' | null = null;
      if (/skip/.test(lower))
        type = 'skip';
      else if (/allow/.test(lower))
        type = 'allow';
      else if (/^run$|运行/.test(lower))
        type = 'run';
      if (!type)
        return;
      const key = el.closest('[data-tool-call-id]')?.getAttribute('data-tool-call-id') || `action-${i}`;
      const list = liveActions[key] ?? [];
      list.push({ label, type, selectorPath: buildSelectorPath(el) });
      liveActions[key] = list;
    });

    return {
      inputAvailable: input !== null,
      agentStatus,
      agentActivityText: activity,
      chatTabs,
      activeComposerId: activeTab?.id || '',
      pendingApprovals,
      liveActions,
      questionnaire,
      mode: {
        current: modeLabel,
        available: modeCatalog.map(m => ({ id: m.id, label: m.label, icon: '' })),
      },
      permission: permissionBtn
        ? {
            current: permissionLabel,
            available: permissionCatalog.map(p => ({ id: p.id, label: p.label, icon: '' })),
          }
        : null,
      model: { current: modelLabel, currentId: modelLabel },
    };
  }
  catch {
    return null;
  }
}

export class CodeBuddyExtractor {
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private client: CdpClient | null = null;
  private readonly onExtract: (state: CursorState | null, errorMessage?: string | null) => void;
  private loggedFirstExtraction = false;
  private basePollIntervalMs = 300;
  private currentPollIntervalMs = 300;
  private pollInFlight = false;
  private failureStreak = 0;
  private running = false;
  private paused = false;

  constructor(
    onExtract: (state: CursorState | null, errorMessage?: string | null) => void,
  ) {
    this.onExtract = onExtract;
  }

  start(client: CdpClient, intervalMs: number): void {
    this.client = client;
    this.stop();
    this.running = true;
    this.paused = false;
    this.basePollIntervalMs = intervalMs;
    this.currentPollIntervalMs = intervalMs;
    this.failureStreak = 0;
    console.log(`[codebuddy-extractor] Starting polling every ${intervalMs}ms`);
    this.scheduleNextPoll(0);
  }

  stop(): void {
    this.running = false;
    this.paused = false;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    this.currentPollIntervalMs = this.basePollIntervalMs;
    this.failureStreak = 0;
  }

  pause(): void {
    this.paused = true;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }

  resume(): void {
    if (!this.paused)
      return;
    this.paused = false;
    if (this.running && !this.pollTimer && !this.pollInFlight) {
      this.scheduleNextPoll(0);
    }
  }

  /**
   * Force one extraction now (used right after a command switched the active tab).
   * Skips the interval wait and waits out an in-flight poll so the DOM is read after
   * the IDE painted the switch; resolves once onExtract ran. No-op while paused/stopped.
   */
  async pollNow(): Promise<void> {
    if (!this.running)
      return;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    // The in-flight round read the pre-command DOM: wait it out, then extract; max 800ms
    const deadline = Date.now() + 800;
    while (this.pollInFlight && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 30));
    }
    if (this.paused || !this.running || this.pollInFlight)
      return;
    await this.poll();
  }

  setClient(client: CdpClient | null): void {
    this.client = client;
  }

  private scheduleNextPoll(delayMs = this.currentPollIntervalMs): void {
    if (!this.running)
      return;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
    }
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      void this.poll();
    }, delayMs);
  }

  private handleFailure(message: string): void {
    const timedOut = message.includes('timeout');
    this.failureStreak++;
    if (timedOut) {
      const nextInterval = Math.min(
        Math.max(this.basePollIntervalMs, this.basePollIntervalMs * (2 ** (this.failureStreak - 1))),
        MAX_POLL_BACKOFF_MS,
      );
      if (nextInterval !== this.currentPollIntervalMs) {
        this.currentPollIntervalMs = nextInterval;
        console.warn(`[codebuddy-extractor] Backing off poll interval to ${this.currentPollIntervalMs}ms after ${message}`);
      }
    }
    this.onExtract(null, message);
  }

  private async poll(): Promise<void> {
    if (this.paused) {
      return;
    }
    if (this.pollInFlight) {
      this.scheduleNextPoll();
      return;
    }
    this.pollInFlight = true;

    if (!this.client || !this.client.isConnected()) {
      this.handleFailure('CDP client not connected');
      this.pollInFlight = false;
      this.scheduleNextPoll();
      return;
    }

    const client = this.client;
    try {
      const started = Date.now();
      const dump = await client.callFunctionWithTimeout(
        dumpCodeBuddyLive as (...args: never[]) => unknown,
        [],
        EVALUATE_TIMEOUT_MS,
      ) as CodeBuddyLiveDump | null;
      // The in-flight round read the old window's webview: drop it after a switch,
      // or those tabs would be emitted as the new window's session list (list flash).
      if (!this.isCurrentClient(client))
        return;
      const ms = Date.now() - started;
      if (!dump) {
        timingLog('extract', { ide: 'codebuddy', ms, ok: false, error: 'null' });
        this.handleFailure('Extraction returned null');
        return;
      }
      if (ms >= 200) {
        timingLog('extract', { ide: 'codebuddy', ms, ok: true, tabs: dump.chatTabs.length });
      }

      this.failureStreak = 0;
      this.currentPollIntervalMs = this.basePollIntervalMs;

      const mapped = mapCodeBuddyLive(dump);
      const state: CursorState = {
        ...emptyCursorState(),
        ...mapped,
        messages: [],
      };

      if (!this.loggedFirstExtraction) {
        this.loggedFirstExtraction = true;
        console.log(`[codebuddy-extractor] First successful extraction:`);
        console.log(`  status: ${state.agentStatus}${state.agentActivityText ? ` (${state.agentActivityText})` : ''}`);
        console.log(`  approvals: ${state.pendingApprovals.length}`);
        console.log(`  inputAvailable: ${state.inputAvailable}`);
        console.log(`  chatTabs: ${state.chatTabs.length}`);
        console.log(`  mode: ${state.mode.current}, model: ${state.model.current}`);
      }

      this.onExtract(state, null);
    }
    catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // Failures from the old window (usually disconnect during a switch) are not extraction failures for the new window
      if (!this.isCurrentClient(client))
        return;
      timingLog('extract', { ide: 'codebuddy', ok: false, error: message });
      if (!message.includes('WebSocket closed') && !message.includes('Intentional disconnect')) {
        console.warn(`[codebuddy-extractor] Extraction failed: ${message}`);
      }
      this.handleFailure(message);
    }
    finally {
      this.pollInFlight = false;
      this.scheduleNextPoll();
    }
  }

  /** Is the client this poll used still the one we should read (window switched / already stopped → no longer counts). */
  private isCurrentClient(client: CdpClient | null): boolean {
    return this.running && this.client === client;
  }
}
