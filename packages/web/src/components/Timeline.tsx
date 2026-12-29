import { CloudArrowDown, FileDashed, Plug } from '@phosphor-icons/react';
import { useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { useLiveSessionKey } from '../hooks/useLiveSessionKey';
import { usePendingNewChat } from '../hooks/usePendingNewChat';
import { ideSubject } from '../lib/ide-label';
import { draftPaneBody } from '../lib/new-chat';
import { isReadOnlyIde } from '../lib/session-source';
import { isLocalApiIde } from '../net/protocol';
import { socket } from '../net/socket';
import { draftSessionKeyOf, isDraftTab, useIdesStore, viewedTabOf } from '../store/ides';
import { useMachinesStore } from '../store/machines';
import { useSessionsStore } from '../store/sessions';
import { useUiStore } from '../store/ui';
import { CopyButton } from './CopyButton';
import { segmentize } from './timeline-segments';
import { TIMELINE_PROBE_ON, TimelineProbe } from './TimelineProbe';
import { TimelineVirtuoso } from './TimelineVirtuoso';

function HubDisconnected({ ideLabel, error }: { ideLabel: string; error: string | null }) {
  const hint = `在本地打开 ${ideLabel} 后，lifeline 会自动发现本地服务并连接，无需配置调试端口。`;
  const fixText = `${ideLabel} 未连接：${hint}`;
  return (
    <div className="tl-hint">
      <Plug size={28} color="var(--text-weak)" />
      <div className="text-[length:var(--text-body)] text-[var(--text-secondary)]">
        {ideLabel}
        {' '}
        未连接
      </div>
      <div className="max-w-[420px] leading-[1.6]">
        {hint}
        {error && (
          <div className="mono mt-1.5 text-[11px]">
            最近错误：
            {error}
          </div>
        )}
      </div>
      <CopyButton text={fixText} label="复制说明" />
    </div>
  );
}

function IdeDisconnected({ ideLabel, argvHonoured, error }: { ideLabel: string; argvHonoured: boolean; error: string | null }) {
  // CodeBuddy hosts (VSCode, CodeBuddy CN, CodeBuddy CN Insiders) apply
  // `remote-debugging-port` from argv.json when written as a JSON string (a JSON
  // number is dropped silently). Legacy Cursor (< 3.32.4) ignores it. On
  // Windows this is also the only manual step that works: the plugin-only quit
  // path cannot self-heal (`quitProcessWin` never sees the exit).
  const manual = argvHonoured
    ? '手动完全退出再打开也有效：这个版本会读 argv.json。'
    : '手动「退出再打开」没有用：这个版本不读 argv.json。';
  const fixText = `${ideLabel} 未连接：先确认它开着 —— lifeline 会自动退出并用调试参数重新打开它（约 2 秒），不需要手动操作。${manual}`;
  return (
    <div className="tl-hint">
      <Plug size={28} color="var(--text-weak)" />
      <div className="text-[length:var(--text-body)] text-[var(--text-secondary)]">
        {ideLabel}
        {' '}
        未连接
      </div>
      <div className="max-w-[420px] leading-[1.6]">
        确认
        {' '}
        {ideLabel}
        {' '}
        已经打开 —— lifeline 会自动退出并用调试参数重新打开它（约 2 秒），不需要手动操作。
        <div className="text-[var(--text-weak)]">
          {argvHonoured
            ? (
                <>
                  手动完全退出再打开也有效：这个版本会读
                  {' '}
                  <span className="mono">argv.json</span>
                  。
                </>
              )
            : (
                <>
                  手动「退出再打开」没有用：这个版本不读
                  {' '}
                  <span className="mono">argv.json</span>
                  。
                </>
              )}
        </div>
        {error && (
          <div className="mono mt-1.5 text-[11px]">
            最近错误：
            {error}
          </div>
        )}
      </div>
      <CopyButton text={fixText} label="复制修复说明" />
    </div>
  );
}

/**
 * The content source explicitly answered "this machine has no such session": do not keep drawing a skeleton and waiting.
 * The cause is not knowable from here — usually a freshly created session with no first message yet; for a remote (SSH)
 * window the session lives on the remote host's disk, which this machine cannot read unless the remote host also runs lifeline.
 * One copy covers both ("通常" / "如果"): remote detection from window title/url is heuristic and can silently miss.
 * Rendered as a centered card (tl-hint fills the timeline) so the composer stays docked at the bottom.
 */
function SessionMissingNotice({
  isHub,
  ideLabel,
  reason,
  message,
  onRetry,
}: {
  isHub: boolean;
  ideLabel: string;
  reason?: 'missing' | 'too_large' | 'unavailable';
  message?: string;
  onRetry: () => void;
}) {
  const title = reason === 'too_large'
    ? '会话体积超过上限'
    : reason === 'unavailable'
      ? '会话内容暂时不可用'
      : isHub
        ? `找不到这个 ${ideLabel} 会话`
        : '这台电脑上还没有这个会话的内容';
  const detail = message
    ?? (reason === 'too_large'
      ? '该会话体积超过上限，暂无法在网页端完整加载。'
      : reason === 'unavailable'
        ? '暂时无法读取该会话，请稍后重试。'
        : isHub
          ? `该会话可能已在本地删除，或 ${ideLabel} 尚未就绪。`
          : '如果这是远程（SSH）窗口的会话：需要远程机器和本机都安装并运行 lifeline 才能看到。');
  return (
    <div className="tl-hint">
      <div className="surface-card w-full max-w-[440px] px-4 py-3.5 text-center">
        <div className="flex items-center justify-center gap-2 text-[var(--text-primary)]">
          <FileDashed size={18} color="var(--text-secondary)" />
          <span className="font-medium">{title}</span>
        </div>
        <div className="mt-2 text-[length:var(--text-chrome)] leading-[1.7] text-[var(--text-secondary)]">
          {detail}
        </div>
        <div className="mt-2.5 flex justify-center">
          <button type="button" onClick={onRetry} className="btn btn-ghost">
            重试
          </button>
        </div>
      </div>
    </div>
  );
}

/** P8d: timeline source unavailable — inline card (live state and sending are unaffected; dual-lane UI expression) */
function SourceUnavailable({ reason, onRetry }: { reason: string; onRetry: () => void }) {
  return (
    <div className="surface-card mx-4 mt-2.5 flex items-center gap-2.5 px-3.5 py-3 text-[length:var(--text-chrome)]">
      <CloudArrowDown size={18} color="var(--text-weak)" />
      <div className="flex-1">
        <div className="text-[var(--text-secondary)]">会话内容暂不可用</div>
        <div className="mono text-[11px] text-[var(--text-weak)]">{reason}</div>
      </div>
      <button type="button" onClick={onRetry} className="btn btn-ghost">
        重试
      </button>
    </div>
  );
}

/** Wait before showing the skeleton: a cache/prefetch fast reply should not flash (same as P0 launch-state anti-flicker) */
const SKELETON_APPEAR_AFTER_MS = 200;

/**
 * Skeleton while the body is fetching: laid out with the real rhythm (peer body full-width, own right bubble) and pinned to the bottom,
 * so the visual landing matches when the body arrives; the last row reuses the timeline's three-dot breathing to say "still fetching".
 */
function TimelineSkeleton() {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const t = window.setTimeout(setShown, SKELETON_APPEAR_AFTER_MS, true);
    return () => window.clearTimeout(t);
  }, []);
  // Placeholder until the threshold so the whole block does not jump in height when the body arrives
  if (!shown)
    return <div className="flex min-h-0 flex-1 flex-col" />;
  return (
    <div className="tl-skel" role="status">
      <span className="sr-only">会话加载中…</span>
      <div className="content-col flex flex-col gap-2.5 px-4" aria-hidden>
        <div className="tl-skel-line w-[58%]" />
        <div className="tl-skel-line w-[86%]" />
        <div className="tl-skel-line w-[46%]" />
      </div>
      <div className="content-col mt-3.5 flex justify-end px-4" aria-hidden>
        <div className="tl-skel-bubble w-[52%]" />
      </div>
      <div className="content-col mt-3.5 flex flex-col gap-2.5 px-4" aria-hidden>
        <div className="tl-skel-line w-[74%]" />
        <div className="tl-skel-line w-[40%]" />
      </div>
      <div className="content-col mt-3.5 flex justify-end px-4" aria-hidden>
        <div className="tl-skel-bubble w-[34%]" />
      </div>
      <div className="content-col mt-2 flex px-4" aria-hidden>
        <span className="tl-loading">
          <span />
          <span />
          <span />
        </span>
      </div>
    </div>
  );
}

/**
 * Timeline: thin wrapper around the react-virtuoso core (`TimelineVirtuoso`).
 *
 * Owns the empty/loading states (disconnected / missing / source-unavailable / skeleton / draft) and the
 * store derivation; all scroll/windowing/paging/position concerns live in the core. The AppShell remounts
 * this whole tree per session via `key={liveKey}` — a session switch starts from clean component state
 * (no leaked window state; the core restores the reading position from its snapshot).
 */
const EMPTY_KEYS: string[] = [];

export function Timeline() {
  const selectedIde = useIdesStore(s => s.selectedIde);
  const state = useIdesStore(s => s.ides[selectedIde]);
  const readOnlySlot = useMachinesStore(
    s => isReadOnlyIde(s.machines.find(m => m.agentId === s.selectedAgentId), selectedIde),
  );
  const pendingSwitch = useUiStore(s => s.pendingSwitch);
  const pendingHere = pendingSwitch && pendingSwitch.ide === selectedIde ? pendingSwitch : null;
  const pendingNewHere = usePendingNewChat();
  const viewedTab = viewedTabOf(state, pendingHere);
  const liveKey = useLiveSessionKey();
  const body = useSessionsStore(s => (liveKey ? s.bodies[liveKey] : undefined));
  const sessionMissing = useSessionsStore(s => (liveKey ? s.unavailable[liveKey] === true : false));
  const sessionMissingReason = useSessionsStore(s => (liveKey ? s.unavailableReason[liveKey] : undefined));
  const pendingSends = useSessionsStore(s => s.pendingSends);
  const scrollerRef = useRef<HTMLElement | null>(null);

  /**
   * Draft pane with a first message already sent.
   *
   * A draft has no body to fetch (`liveKey` is ''), so the pane keeps the draft hint — which used to hide the
   * optimistic bubble the moment it was echoed: Cursor's first message only appeared 1–2s later, when the IDE
   * finally persisted the session and `liveKey` caught up. The send hangs the bubble on the draft's own id
   * (`draftSessionKeyOf`), so that body is renderable right away and is also the body the session will use
   * (no migration, reconcile pops across keys). `draftPaneBody` decides whether there is anything to paint.
   *
   * '' while a create is in flight: the pane must stay the blank "新会话" hint, not the previous session's body.
   */
  const draftKey = liveKey !== '' || pendingNewHere !== null ? '' : draftSessionKeyOf(selectedIde, state, pendingHere);
  const draftBodyRaw = useSessionsStore(s => (draftKey ? s.bodies[draftKey] : undefined));
  const draftBody = draftPaneBody(draftKey, draftBodyRaw);

  // Delivered pending sends: refresh their elapsed-time display every 3s (same as the old implementation)
  const hasDelivered = Object.values(pendingSends).some(p => p.state === 'delivered');
  const [, forceTick] = useReducer((x: number) => x + 1, 0);
  useEffect(() => {
    if (!hasDelivered)
      return;
    const t = window.setInterval(forceTick, 3000);
    return () => window.clearInterval(t);
  }, [hasDelivered]);

  // Send → jump to the bottom (Composer's requestScrollToBottom)
  const bottomNonce = useUiStore(s => s.bottomNonce);
  useEffect(() => {
    if (bottomNonce === 0)
      return;
    const sc = scrollerRef.current;
    if (sc)
      sc.scrollTop = sc.scrollHeight;
  }, [bottomNonce]);

  // Probe (live-capture mode) keys — only allocate when the probe is on
  const segKeys = useMemo(
    () => (TIMELINE_PROBE_ON ? segmentize(body ?? []).map(s => s.key) : EMPTY_KEYS),
    [body],
  );
  const draftSegKeys = useMemo(
    () => (TIMELINE_PROBE_ON ? segmentize(draftBody ?? []).map(s => s.key) : EMPTY_KEYS),
    [draftBody],
  );

  if (state && state.connected === false && !readOnlySlot) {
    if (isLocalApiIde(selectedIde)) {
      return (
        <HubDisconnected
          ideLabel={ideSubject(selectedIde, state.host)}
          error={state.lastExtractionError ?? null}
        />
      );
    }
    // Subject, not title: the copy tells the user which app to open / which app we will restart.
    return (
      <IdeDisconnected
        ideLabel={ideSubject(selectedIde, state.host)}
        // Every CodeBuddy host + the VSCode plugin host read argv.json; only
        // legacy Cursor ignores it. (See `IdeDisconnected`.)
        argvHonoured={selectedIde !== 'cursor'}
        error={state.lastExtractionError ?? null}
      />
    );
  }

  if (!liveKey) {
    // Create in flight (the ＋ was just clicked): show the empty-session hint now instead of the previous session's
    // body or a "no session open" line — the row in the rail already says 新会话.
    if (pendingNewHere) {
      return (
        <div className="tl-hint">
          新会话（草稿）—— 在下方输入框发一条消息就能开始。
        </div>
      );
    }
    if (isDraftTab(viewedTab)) {
      if (draftBody) {
        return (
          <div className="flex min-h-0 flex-1 flex-col">
            {TIMELINE_PROBE_ON && <TimelineProbe keys={draftSegKeys} />}
            {/* key = remount per draft, same contract as AppShell's `key={liveKey}` on a real session */}
            <TimelineVirtuoso key={draftKey} sessionKey={draftKey} bindScroller={el => (scrollerRef.current = el)} />
          </div>
        );
      }
      return (
        <div className="tl-hint">
          {viewedTab?.draftText
            ? '新会话（草稿）—— 草稿里的文字已填进下方输入框，可以直接发送。'
            : '新会话（草稿）—— 在下方输入框发一条消息就能开始。'}
        </div>
      );
    }
    return (
      <div className="tl-hint">
        当前没有打开的会话 —— 从左侧选一台机器，或点窗口分组头部的 ＋ 新建会话。
      </div>
    );
  }

  const sourceUnavailable = state?.contentSource === 'unavailable';
  const retrySource = () => {
    const sessionId = liveKey.slice(liveKey.indexOf(':') + 1);
    socket.emit('session:get', { sessionId, ide: selectedIde, force: true });
  };

  if (!body) {
    if (sessionMissing) {
      return (
        <SessionMissingNotice
          isHub={isLocalApiIde(selectedIde)}
          ideLabel={ideSubject(selectedIde, state?.host)}
          reason={sessionMissingReason?.reason}
          message={sessionMissingReason?.message}
          onRetry={retrySource}
        />
      );
    }
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        {sourceUnavailable && <SourceUnavailable reason={state?.lastExtractionError ?? '会话源读取失败'} onRetry={retrySource} />}
        <TimelineSkeleton />
      </div>
    );
  }

  // Empty session (body === []): keep the legacy hint instead of a blank pane (core returns null on zero segments)
  if (body.length === 0) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        {sourceUnavailable && <SourceUnavailable reason={state?.lastExtractionError ?? '会话源读取失败'} onRetry={retrySource} />}
        <div className="tl-hint">
          {sourceUnavailable ? '恢复后可继续浏览与发送' : '会话为空 —— 在下方输入框发一条消息试试。'}
        </div>
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {sourceUnavailable && <SourceUnavailable reason={state?.lastExtractionError ?? '会话源读取失败'} onRetry={retrySource} />}
      {TIMELINE_PROBE_ON && <TimelineProbe keys={segKeys} />}
      <TimelineVirtuoso sessionKey={liveKey} bindScroller={el => (scrollerRef.current = el)} />
    </div>
  );
}
