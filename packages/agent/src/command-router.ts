import type { HubInteraction, QuestionAnswer } from '../../protocol/src/index.js';
import type { PasteFile } from './attach-files.js';
import type { MaterializedAttachment } from './attachments.js';
import type { CDPBridge } from './cdp/bridge.js';
import type { CdpClient } from './cdp/client.js';
import type { CommandPayload, CommandResult, IdeKind, SendMessageOptions, StopOptions, SwitchTabTarget } from './types.js';
import { COMMAND_EVENTS, IDE_LABELS, isPermissionCommandId, withAttachmentPaths } from '../../protocol/src/index.js';
import { mimeOfFile, NATIVE_ATTACH_MAX_BYTES } from './attach-files.js';
import { defaultUploadDir, materializeAttachments, totalAttachmentBytes } from './attachments.js';
import { readPlanFile } from './drivers/cursor/plan-files.js';
import { DRIVERS } from './drivers/index.js';
import { timingLog, timingPreview } from './timing-log.js';
import { isIdeKind, parseIde } from './types.js';

export { COMMAND_EVENTS };

/** Structural command API implemented by CDP and local-API executors. */
export interface CommandExecutorApi {
  sendMessage: (commandId: string, text: string, options?: SendMessageOptions) => Promise<CommandResult>;
  attachFiles: (commandId: string, files: PasteFile[]) => Promise<CommandResult>;
  clickApproval: (
    commandId: string,
    selectorPath: string,
    opts?: { approvalId?: string; interaction?: HubInteraction },
  ) => Promise<CommandResult>;
  approveAll: (
    commandId: string,
    selectorPath?: string,
    opts?: { approvalId?: string; interaction?: HubInteraction },
  ) => Promise<CommandResult>;
  reject: (
    commandId: string,
    selectorPath: string,
    opts?: { approvalId?: string; interaction?: HubInteraction },
  ) => Promise<CommandResult>;
  stop: (commandId: string, options?: StopOptions) => Promise<CommandResult>;
  switchTab: (
    commandId: string,
    tabTitle: string,
    selectorPath?: string,
    target?: SwitchTabTarget,
  ) => Promise<CommandResult>;
  activateCurrentTab: (commandId: string) => Promise<CommandResult>;
  newChat: (commandId: string, opts?: { section?: string; windowId?: string }) => Promise<CommandResult>;
  setMode: (commandId: string, modeId: string) => Promise<CommandResult>;
  setPermissionMode: (commandId: string, permissionId: string) => Promise<CommandResult>;
  setModel: (commandId: string, modelId: string) => Promise<CommandResult>;
  getModelOptions: (commandId: string) => Promise<CommandResult>;
  getPlanModelOptions: (commandId: string, selectorPath: string) => Promise<CommandResult>;
  setPlanModel: (commandId: string, selectorPath: string, planModelId: string) => Promise<CommandResult>;
  clickAction: (
    commandId: string,
    selectorPath: string,
    expectedLabel?: string,
    opts?: { interaction?: HubInteraction; answers?: QuestionAnswer[] },
  ) => Promise<CommandResult>;
  setClient: (client: CdpClient | null) => void;
}

export interface CommandTarget {
  commandExecutor: CommandExecutorApi;
  /** Absent on hub-API slots: they have no CDP window, DOM or raise surface. */
  cdpBridge?: CDPBridge;
  /** Hub slots resolve an approval / question by the interaction coordinates on the pending state. */
  interactions?: (id: string) => HubInteraction | undefined;
  /** Deliver the result back to whoever issued the command. */
  emitResult: (result: CommandResult) => void;
  /** Where send_message attachments land on this machine (default: `~/.lifeline/uploads`). */
  uploadDir?: string;
  /** Pause content ticks + extractor polls so a send is not queued behind sqlite/CDP. */
  pauseLive?: () => void;
  resumeLive?: () => void;
  /** After switchWindow, CodeBuddy must reattach the coding-copilot webview. */
  waitUntilReady?: () => Promise<boolean>;
  /** Force an immediate extraction + flush after a command switched the active tab. */
  refreshState?: () => Promise<void>;
}

export type OnEvent = (event: string, handler: (payload: CommandPayload) => void) => void;

/**
 * Commands that change which session the IDE shows — push fresh state right after.
 * new_chat counts too: the draft session created by ＋ is known only to the
 * extractor (the new session's id / title exist only on the live DOM);
 * without a refresh the web waits for the next poll, and that gap is a
 * "where is the new session?" blank.
 */
const REFRESH_AFTER_EVENTS = new Set([
  'command:switch_tab',
  'command:switch_window',
  'command:new_chat',
  'command:set_permission_mode',
]);

/**
 * Hub-API slots derive approvals, questionnaire, runState, and draft status from
 * polled Hub snapshots (not a live DOM observer). Force a refresh right after
 * any mutating Hub command so approval/questionnaire cards disappear immediately.
 */
const HUB_REFRESH_AFTER_EVENTS = new Set([
  'command:send_message',
  'command:stop',
  'command:approve',
  'command:approve_all',
  'command:reject',
  'command:click_action',
  'command:set_model',
  'command:set_mode',
]);

/**
 * Run one command against a single IDE target. Shared by attachCommandHandlers
 * (one slot) and attachIdeCommandHandlers (dispatch by payload.ide).
 */
export async function handleCommand(
  event: string,
  payload: CommandPayload,
  target: CommandTarget,
): Promise<void> {
  target.pauseLive?.();
  try {
    await dispatchCommand(event, payload, target);
  }
  finally {
    target.resumeLive?.();
    // Fire-and-forget: the command queue must not wait ~0.5s for the refresh.
    // A newer switch still wins — it pauses the extractor again.
    if (REFRESH_AFTER_EVENTS.has(event) || (!target.cdpBridge && HUB_REFRESH_AFTER_EVENTS.has(event)))
      void target.refreshState?.();
  }
}

async function dispatchCommand(
  event: string,
  payload: CommandPayload,
  target: CommandTarget,
): Promise<void> {
  const { commandExecutor, cdpBridge, emitResult, waitUntilReady } = target;
  const started = Date.now();
  const commandId = payload.commandId ?? 'unknown';
  const ide = parseIde(payload.ide);
  timingLog('router:in', {
    event,
    commandId,
    ide,
    chars: payload.text?.length,
    preview: payload.text ? timingPreview(payload.text) : undefined,
  });

  const fail = (id: string | undefined, error: string): void => {
    timingLog('router:fail', { event, commandId: id ?? 'unknown', ide, error, ms: Date.now() - started });
    emitResult({ commandId: id ?? 'unknown', ok: false, error } satisfies CommandResult);
  };

  const done = (result: CommandResult): void => {
    timingLog('router:out', {
      event,
      commandId: result.commandId,
      ide,
      ok: result.ok,
      error: result.error,
      ms: Date.now() - started,
    });
    emitResult(result);
  };

  switch (event) {
    case 'command:send_message': {
      const attachments = payload.attachments ?? [];
      // Text alone is the classic send; attachments may stand alone (a bare screenshot).
      if (!payload.commandId || (!payload.text && attachments.length === 0))
        return fail(payload.commandId, 'Missing commandId or text');
      // The attachment route pastes into a live DOM composer; a hub-API IDE has no such surface.
      if (attachments.length > 0 && !cdpBridge)
        return fail(payload.commandId, 'Attachments are not supported for this IDE');
      const execStarted = Date.now();
      // Land on the chat the console is looking at **before** touching the composer. The attachment
      // route pastes into whatever composer is in front, so switching tabs afterwards would leave the
      // file in the previous session and ship the words without it. On Hub-API slots (!cdpBridge),
      // sessions are addressed solely by composerId; when composerId is absent (empty Hub), skip
      // switchTab so HubExecutor.sendMessage can create a new conversation.
      if (cdpBridge ? (payload.windowId || payload.tabTitle || payload.selectorPath || payload.composerId) : Boolean(payload.composerId)) {
        const land = await landOnOpenChat(commandExecutor, cdpBridge, commandId, ide, payload, waitUntilReady);
        if (land && !land.ok) {
          timingLog('router:executed', { commandId, ide, ok: false, ms: Date.now() - execStarted });
          done(land);
          return;
        }
      }
      // Attachments are written **before** anything is typed: the IDE cannot fetch them, so the
      // prompt carries local paths (attachments.ts). A failed write fails the send — typing a prompt
      // that points at files which are not there is worse than a red bubble.
      let text = payload.text ?? '';
      let native = false;
      if (attachments.length > 0) {
        try {
          const materialized = materializeAttachments(attachments, target.uploadDir ?? defaultUploadDir());
          const bytes = totalAttachmentBytes(materialized);
          // Images first try the IDE's native pipeline (a real paste → attachment chip / multimodal
          // part) so the bubble looks like one composed in the IDE; anything the IDE refuses — or a
          // payload too big to inline in a CDP expression — falls back to typing the local paths.
          // The composer only exists in the DOM while its window is up front (an occluded IDE tears the
          // chat panel down), so raise before pasting — otherwise the paste target is simply not there.
          // Any file type is worth the attempt: the IDE decides (an image becomes a multimodal part, a
          // text/json file becomes a file chip), and a refusal simply falls through to the path text.
          if (bytes <= NATIVE_ATTACH_MAX_BYTES) {
            try {
              await cdpBridge?.raiseActiveWindow();
            }
            catch { /* raising is best-effort; the paste itself reports whether it landed */ }
            native = (await attachNatively(commandExecutor, commandId, materialized)).ok;
          }
          text = native ? text : withAttachmentPaths(text, materialized.map(a => a.path));
          timingLog('router:attachments', {
            commandId,
            ide,
            n: materialized.length,
            bytes,
            native,
          });
        }
        catch (err) {
          timingLog('router:attachments', {
            commandId,
            ide,
            error: err instanceof Error ? err.message : String(err),
          });
          return fail(payload.commandId, err instanceof Error ? err.message : String(err));
        }
      }
      // A native attachment now lives in the composer: the send must add the words without the
      // select-all + retype that would delete it. Pass composerId explicitly so Hub-API slots
      // address the targeted conversation directly instead of racing with mutable active state.
      const sendOpts = native || payload.composerId
        ? {
            ...(native ? { preserveComposer: true } : {}),
            ...(payload.composerId ? { composerId: payload.composerId } : {}),
          }
        : undefined;
      const result = await withRaiseFallback(cdpBridge, commandId, ide, () =>
        commandExecutor.sendMessage(payload.commandId!, text, sendOpts));
      timingLog('router:executed', { commandId, ide, ok: result.ok, ms: Date.now() - execStarted });
      done(result);
      return;
    }
    case 'command:approve': {
      const interaction = payload.interaction ?? target.interactions?.(payload.approvalId ?? '');
      if (!payload.commandId || (!payload.selectorPath && !interaction))
        return fail(payload.commandId, 'Missing commandId or approval target');
      const result = await commandExecutor.clickApproval(payload.commandId, payload.selectorPath ?? '', {
        approvalId: payload.approvalId,
        interaction,
      });
      done(result);
      return;
    }
    case 'command:approve_all': {
      if (!payload.commandId)
        return fail(payload.commandId, 'Missing commandId');
      // selectorPath is optional: with a path, click that one button (allowlist /
      // multi-accept-card cases); without a path the executor finds "Accept All" by label.
      const interaction = payload.interaction ?? target.interactions?.(payload.approvalId ?? '');
      const result = await commandExecutor.approveAll(payload.commandId, payload.selectorPath, {
        approvalId: payload.approvalId,
        interaction,
      });
      done(result);
      return;
    }
    case 'command:reject': {
      const interaction = payload.interaction ?? target.interactions?.(payload.approvalId ?? '');
      if (!payload.commandId || (!payload.selectorPath && !interaction))
        return fail(payload.commandId, 'Missing commandId or approval target');
      const result = await commandExecutor.reject(payload.commandId, payload.selectorPath ?? '', {
        approvalId: payload.approvalId,
        interaction,
      });
      done(result);
      return;
    }
    case 'command:stop': {
      if (!payload.commandId)
        return fail(payload.commandId, 'Missing commandId');
      // Stop is an action "against one running session": land on that session
      // first, same as send, so we do not stop whatever the IDE currently shows
      // (a background session must be switched to before its stop can be clicked).
      if (cdpBridge ? (payload.windowId || payload.tabTitle || payload.selectorPath || payload.composerId) : Boolean(payload.composerId)) {
        const land = await landOnOpenChat(commandExecutor, cdpBridge, commandId, ide, payload, waitUntilReady);
        if (land && !land.ok) {
          done(land);
          return;
        }
      }
      const result = await commandExecutor.stop(
        payload.commandId,
        payload.composerId ? { composerId: payload.composerId } : undefined,
      );
      done(result);
      return;
    }
    case 'command:switch_tab': {
      if (!payload.commandId || (!payload.tabTitle && !payload.selectorPath && !payload.composerId)) {
        return fail(payload.commandId, 'Missing commandId and tab target');
      }
      const result = await landOnOpenChat(commandExecutor, cdpBridge, commandId, ide, payload, waitUntilReady);
      done(result ?? { commandId, ok: false, error: 'Missing commandId and tab target' });
      return;
    }
    case 'command:new_chat': {
      if (!payload.commandId)
        return fail(payload.commandId, 'Missing commandId');
      // windowId is optional (spec §13 decision 4: a new session belongs to a window); default = currently raised window (production behavior)
      if (payload.windowId) {
        const land = await landOnOpenChat(commandExecutor, cdpBridge, commandId, ide, payload, waitUntilReady);
        if (land && !land.ok) {
          done(land);
          return;
        }
      }
      const result = await withRaiseFallback(cdpBridge, commandId, ide, () =>
        commandExecutor.newChat(payload.commandId!, { section: payload.section, windowId: payload.windowId }));
      done(result);
      return;
    }
    case 'command:set_mode': {
      if (!payload.commandId || !payload.modeId)
        return fail(payload.commandId, 'Missing commandId or modeId');
      const result = await commandExecutor.setMode(payload.commandId, payload.modeId);
      done(result);
      return;
    }
    case 'command:set_permission_mode': {
      if (!payload.commandId || !payload.permissionId)
        return fail(payload.commandId, 'Missing commandId or permissionId');
      if (!isPermissionCommandId(payload.permissionId))
        return fail(payload.commandId, `Invalid permissionId: ${String(payload.permissionId)}`);
      const result = await commandExecutor.setPermissionMode(payload.commandId, payload.permissionId);
      done(result);
      return;
    }
    case 'command:set_model': {
      if (!payload.commandId || !payload.modelId)
        return fail(payload.commandId, 'Missing commandId or modelId');
      const result = await commandExecutor.setModel(payload.commandId, payload.modelId);
      done(result);
      return;
    }
    case 'command:get_model_options': {
      if (!payload.commandId)
        return fail(payload.commandId, 'Missing commandId');
      const result = await commandExecutor.getModelOptions(payload.commandId);
      done(result);
      return;
    }
    case 'command:get_plan_full': {
      if (!isIdeKind(payload.ide) || !DRIVERS[payload.ide]?.capabilities.getPlanFull) {
        done({
          commandId: payload.commandId ?? 'unknown',
          ok: false,
          error: 'unsupported',
        } satisfies CommandResult);
        return;
      }
      if (!payload.commandId || !payload.planLabel)
        return fail(payload.commandId, 'Missing commandId or planLabel');
      const planFile = readPlanFile(payload.planLabel);
      if (!planFile) {
        done({ commandId: payload.commandId, ok: false, error: 'Plan file not found' } satisfies CommandResult);
        return;
      }
      done({
        commandId: payload.commandId,
        ok: true,
        data: {
          todos: planFile.todos,
          body: planFile.body,
        },
      } satisfies CommandResult);
      return;
    }
    case 'command:get_plan_model_options': {
      if (!payload.commandId || !payload.selectorPath)
        return fail(payload.commandId, 'Missing commandId or selectorPath');
      const result = await commandExecutor.getPlanModelOptions(payload.commandId, payload.selectorPath);
      done(result);
      return;
    }
    case 'command:set_plan_model': {
      if (!payload.commandId || !payload.selectorPath || !payload.planModelId) {
        return fail(payload.commandId, 'Missing commandId, selectorPath, or planModelId');
      }
      const result = await commandExecutor.setPlanModel(
        payload.commandId,
        payload.selectorPath,
        payload.planModelId,
      );
      done(result);
      return;
    }
    case 'command:click_action': {
      if (!payload.commandId || (!payload.selectorPath && !payload.interaction && !payload.answers?.length))
        return fail(payload.commandId, 'Missing commandId or action target');
      const interaction = payload.interaction ?? target.interactions?.(payload.selectorPath ?? '');
      const result = await commandExecutor.clickAction(
        payload.commandId,
        payload.selectorPath ?? '',
        payload.actionLabel,
        { interaction, answers: payload.answers },
      );
      done(result);
      return;
    }
    case 'command:switch_window': {
      if (!payload.commandId || !payload.windowId)
        return fail(payload.commandId, 'Missing commandId or windowId');
      // A hub-API IDE has no CDP window to switch; session selection is switch_tab.
      if (!cdpBridge)
        return done({ commandId, ok: false, error: 'unsupported' });
      try {
        const winStarted = Date.now();
        await cdpBridge.switchWindow(payload.windowId);
        timingLog('router:window', {
          commandId,
          ide,
          windowId: payload.windowId,
          ms: Date.now() - winStarted,
        });
        const ready = await awaitCommandReady(waitUntilReady, commandId, ide);
        if (ready && !ready.ok) {
          done(ready);
          return;
        }
      }
      catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        done({ commandId: payload.commandId, ok: false, error: msg } satisfies CommandResult);
        return;
      }
      const result = await withRaiseFallback(cdpBridge, commandId, ide, () =>
        commandExecutor.activateCurrentTab(payload.commandId!));
      done(result);
      break;
    }
    default:
  }
}

/**
 * Try the IDE's own attachment pipeline (paste, see attach-files.ts). Never throws: a refusal is
 * just "type the paths instead", and a nicer bubble must never cost a delivered message.
 */
async function attachNatively(
  executor: CommandExecutorApi,
  commandId: string,
  files: MaterializedAttachment[],
): Promise<CommandResult> {
  try {
    return await executor.attachFiles(commandId, files.map(file => ({
      name: file.name,
      mime: mimeOfFile(file.name),
      base64: file.bytes.toString('base64'),
    })));
  }
  catch (err) {
    return { commandId, ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Attach the full command handler set to any event-emitting peer.
 * Used by the local-mode relay (browser sockets) and by the agent
 * (remote server commands arriving over the uplink).
 * CDP Input/evaluate is serialized in the renderer — don't overlap switch + send.
 */
function enqueueCommands(
  on: OnEvent,
  run: (event: string, payload: CommandPayload) => Promise<void>,
): void {
  let tail: Promise<void> = Promise.resolve();
  let inflight = 0;
  for (const event of COMMAND_EVENTS) {
    on(event, (payload) => {
      if (inflight > 0) {
        timingLog('router:queued', { event, commandId: payload.commandId ?? 'unknown' });
      }
      inflight += 1;
      const next = tail.then(() => run(event, payload));
      tail = next
        .catch((err: unknown) => {
          const message = err instanceof Error ? err.message : String(err);
          console.error(`[command-router] ${event} failed: ${message}`);
        })
        .finally(() => {
          inflight -= 1;
        });
      return next;
    });
  }
}

export function attachCommandHandlers(on: OnEvent, target: CommandTarget): void {
  enqueueCommands((event, handler) => {
    on(event, (payload) => {
      if (isCliCommandTarget(payload)) {
        rejectCliTarget(event, payload, target.emitResult);
        return;
      }
      return handler(payload);
    });
  }, (event, payload) => handleCommand(event, payload, target));
}

/**
 * Dispatch each command to the IDE slot named by `payload.ide`.
 * Missing, retired, or unknown `ide` values fail in place — never fall back to another IDE.
 */
export function attachIdeCommandHandlers(
  on: OnEvent,
  slots: Partial<Record<IdeKind, CommandTarget>>,
): void {
  const tails: Partial<Record<IdeKind, Promise<void>>> = {};
  for (const event of COMMAND_EVENTS) {
    on(event, (payload) => {
      if (isCliCommandTarget(payload)) {
        const emit = Object.values(slots).find(slot => slot)?.emitResult;
        if (emit)
          rejectCliTarget(event, payload, emit);
        return;
      }
      if (!isIdeKind(payload.ide)) {
        const label = payload.ide ? String(payload.ide) : 'unknown';
        timingLog('router:fail', {
          event,
          commandId: payload.commandId ?? 'unknown',
          ide: label,
          error: `IDE unavailable: ${label}`,
        });
        const emit = Object.values(slots).find(slot => slot)?.emitResult;
        emit?.({
          commandId: payload.commandId ?? 'unknown',
          ok: false,
          error: `IDE unavailable: ${label}`,
        });
        return;
      }
      const ide = payload.ide;
      const target = slots[ide];
      if (!target) {
        timingLog('router:fail', {
          event,
          commandId: payload.commandId ?? 'unknown',
          ide,
          error: `IDE unavailable: ${ide}`,
        });
        const emit = Object.values(slots).find(slot => slot)?.emitResult;
        emit?.({
          commandId: payload.commandId ?? 'unknown',
          ok: false,
          error: `IDE unavailable: ${ide}`,
        });
        return;
      }
      if (tails[ide]) {
        timingLog('router:queued', { event, commandId: payload.commandId ?? 'unknown', ide });
      }
      const next = (tails[ide] ?? Promise.resolve()).then(() => handleCommand(event, payload, target));
      tails[ide] = next.catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`[command-router] ${event} failed: ${message}`);
      });
      return next;
    });
  }
}

/** Runtime kind check. A present target whose kind is not `cli` stays on the IDE path. */
function isCliCommandTarget(payload: CommandPayload): boolean {
  const kind = (payload.target as { kind?: unknown } | undefined)?.kind;
  return kind === 'cli';
}

function rejectCliTarget(
  event: string,
  payload: CommandPayload,
  emitResult: (result: CommandResult) => void,
): void {
  timingLog('router:fail', {
    event,
    commandId: payload.commandId ?? 'unknown',
    error: 'wrong-target',
  });
  emitResult({
    commandId: payload.commandId ?? 'unknown',
    ok: false,
    error: 'wrong-target',
    errorCode: 'wrong-target',
  });
}

/** Click/send first. Raise only when the control was missing (Mini 2026-09-14 probe). */
function missingControlError(error: string | undefined): boolean {
  if (!error)
    return false;
  return (
    error.startsWith('Tab not found:')
    || error.startsWith('Chat composer not found')
    || error === 'New Chat button not found'
    || error === 'Element not found'
  );
}

async function withRaiseFallback(
  cdpBridge: CDPBridge | undefined,
  commandId: string,
  ide: IdeKind,
  action: () => Promise<CommandResult>,
): Promise<CommandResult> {
  // No CDP window to raise: run once, there is nothing to retry against.
  if (!cdpBridge)
    return action();
  const first = await action();
  if (first.ok || !missingControlError(first.error))
    return first;
  const raiseStarted = Date.now();
  await cdpBridge.raiseActiveWindow();
  timingLog('router:raised', {
    commandId,
    ide,
    ms: Date.now() - raiseStarted,
    fallback: true,
  });
  return action();
}

/** Switch to the window then the sidebar tab the web is looking at. */
async function landOnOpenChat(
  commandExecutor: CommandExecutorApi,
  cdpBridge: CDPBridge | undefined,
  commandId: string,
  ide: IdeKind,
  payload: Pick<CommandPayload, 'windowId' | 'tabTitle' | 'selectorPath' | 'composerId' | 'sameTitleIndex' | 'section'>,
  waitUntilReady?: () => Promise<boolean>,
): Promise<CommandResult | undefined> {
  // Hub-API IDE: no CDP window at all. A session is addressed by composerId, so
  // skip the window switch / raise and let the executor select it directly.
  if (!cdpBridge) {
    if (!payload.tabTitle && !payload.selectorPath && !payload.composerId)
      return undefined;
    return commandExecutor.switchTab(commandId, payload.tabTitle ?? '', payload.selectorPath, {
      composerId: payload.composerId,
      sameTitleIndex: payload.sameTitleIndex,
      section: payload.section,
    });
  }
  if (payload.windowId && payload.windowId !== cdpBridge.activeTargetId) {
    const winStarted = Date.now();
    await cdpBridge.switchWindow(payload.windowId);
    timingLog('router:window', {
      commandId,
      ide,
      windowId: payload.windowId,
      ms: Date.now() - winStarted,
    });
    const ready = await awaitCommandReady(waitUntilReady, commandId, ide);
    if (ready && !ready.ok)
      return ready;
  }
  if (!payload.tabTitle && !payload.selectorPath && !payload.composerId)
    return undefined;
  return withRaiseFallback(cdpBridge, commandId, ide, () =>
    commandExecutor.switchTab(commandId, payload.tabTitle ?? '', payload.selectorPath, {
      composerId: payload.composerId,
      sameTitleIndex: payload.sameTitleIndex,
      section: payload.section,
    }));
}

async function awaitCommandReady(
  waitUntilReady: (() => Promise<boolean>) | undefined,
  commandId: string,
  ide: IdeKind,
): Promise<CommandResult | undefined> {
  if (!waitUntilReady)
    return undefined;
  const started = Date.now();
  const ok = await waitUntilReady();
  timingLog('router:ready', { commandId, ide, ok, ms: Date.now() - started });
  if (ok)
    return undefined;
  return {
    commandId,
    ok: false,
    error: `Not connected to ${IDE_LABELS[ide]}`,
  };
}
