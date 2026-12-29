import type { IdeKind, ToolCallElement } from '../net/protocol';
import { CaretDown, CaretRight } from '@phosphor-icons/react';
import { useState } from 'react';
import { activitySummary } from '../lib/cursor-activity';
import { isLocalApiIde } from '../net/protocol';
import { sendCommand } from '../net/socket';
import { useIdesStore } from '../store/ides';

const STATUS_DOT: Record<ToolCallElement['status'], string> = {
  loading: 'var(--accent)',
  completed: 'var(--ok)',
  error: 'var(--error)',
  cancelled: 'var(--text-weak)',
};

function DiffBlock({ diff }: { diff: NonNullable<ToolCallElement['diffBlock']> }) {
  if (!diff.diffLines?.length) {
    return <pre className="md-pre mono mt-1">{diff.code}</pre>;
  }
  return (
    <pre className="md-pre mono mt-1">
      {diff.diffLines.map((l, i) => (
        <div
          key={i}
          className={l.kind === 'add' ? 'diff-add' : l.kind === 'rem' ? 'diff-rem' : 'diff-ctx'}
        >
          {l.kind === 'add' ? '+ ' : l.kind === 'rem' ? '- ' : '  '}
          {l.text}
        </div>
      ))}
    </pre>
  );
}

function ToolRow({ t }: { t: ToolCallElement }) {
  const [expanded, setExpanded] = useState(false);
  const showFilename = Boolean(t.filename && !t.action.includes(t.filename));
  const firstDetailsLine = t.details ? t.details.split(/\r?\n/, 1)[0]?.trim() : '';
  const inlineSummary = t.summaryText && !t.action.includes(t.summaryText) && t.summaryText !== t.filename
    ? t.summaryText
    : (!t.filename && firstDetailsLine && !t.action.includes(firstDetailsLine) ? firstDetailsLine : '');
  const hasExpandableDetails = !t.diffBlock
    && Boolean(t.details)
    && (t.details.includes('\n') || t.details.length > 80 || (Boolean(t.filename) && t.details !== t.filename));
  const expandable = Boolean(t.diffBlock) || hasExpandableDetails;

  return (
    <div>
      <div className="mono flex items-center gap-2 py-0.5 text-[length:var(--text-chrome)] text-[var(--text-secondary)]">
        <span
          className={`dot-sm shrink-0 ${t.status === 'loading' ? 'live-dot-pulse' : ''}`}
          style={{ background: STATUS_DOT[t.status] }}
        />
        <span className="shrink-0">{t.action}</span>
        {showFilename && (
          <span className="min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-[var(--text-primary)]">
            {t.filename}
          </span>
        )}
        {inlineSummary && (
          <span className="min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-[var(--text-weak)]">
            {inlineSummary}
          </span>
        )}
        {t.additions != null && (
          <span className="shrink-0 text-[var(--ok)]">
            +
            {t.additions}
          </span>
        )}
        {t.deletions != null && (
          <span className="shrink-0 text-[var(--error)]">
            -
            {t.deletions}
          </span>
        )}
        {expandable && (
          <button
            type="button"
            aria-expanded={expanded}
            aria-label={expanded ? '收起详情' : '展开详情'}
            onClick={() => setExpanded(v => !v)}
            className="icon-btn shrink-0 !p-0 text-[var(--text-weak)]"
          >
            {expanded ? <CaretDown size={12} /> : <CaretRight size={12} />}
          </button>
        )}
      </div>
      {expanded && t.diffBlock && <DiffBlock diff={t.diffBlock} />}
      {expanded && !t.diffBlock && hasExpandableDetails && (
        <pre className="md-pre mono mt-1 max-h-[240px] overflow-auto whitespace-pre-wrap text-[11px] text-[var(--text-secondary)]">
          {t.details}
        </pre>
      )}
    </div>
  );
}

/**
 * Consecutive tools. Cursor and local-API IDEs (Antigravity Hub, Grok Build) fold them into one
 * activity sentence ("Explored 14 files, 15 searches") that expands to the rows; CodeBuddy's
 * transcript lists every call on its own, so there it stays flat. Groups with pending action buttons stay open.
 */
export function ToolGroup({ items, ide }: { items: ToolCallElement[]; ide: IdeKind }) {
  const folded = ide === 'cursor' || isLocalApiIde(ide);
  const hasActions = items.some(t => (t.actions?.length ?? 0) > 0);
  const hasLoading = items.some(t => t.status === 'loading');
  const [open, setOpen] = useState(hasActions);
  const selectedIde = useIdesStore(s => s.selectedIde);
  const summary = folded ? activitySummary(items) : null;
  const expanded = !folded || open || hasActions;

  return (
    <div>
      {summary && (
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setOpen(v => !v)}
          className="inline-flex max-w-full flex-wrap items-center gap-x-1 border-0 bg-transparent p-0 text-left text-[length:var(--text-chrome)]"
        >
          {hasLoading && (
            <span className="dot-sm live-dot-pulse mr-0.5 shrink-0 bg-[var(--accent)]" aria-hidden />
          )}
          <span className="text-[var(--text-secondary)]">{summary.action}</span>
          {summary.details && <span className="text-[var(--text-weak)]">{summary.details}</span>}
          {summary.additions != null && summary.additions > 0 && (
            <span className="text-[var(--ok)]">
              +
              {summary.additions}
            </span>
          )}
          {summary.deletions != null && summary.deletions > 0 && (
            <span className="text-[var(--error)]">
              -
              {summary.deletions}
            </span>
          )}
          {expanded ? <CaretDown size={12} className="text-[var(--text-weak)]" /> : <CaretRight size={12} className="text-[var(--text-weak)]" />}
        </button>
      )}
      {expanded && (
        <div className={folded ? 'pt-1' : undefined}>
          {items.map(t => (
            <div key={t.id}>
              <ToolRow t={t} />
              {t.actions?.length
                ? (
                    <div className="flex gap-2 py-1 pl-3.5">
                      {t.actions.map(a => (
                        <button
                          key={a.selectorPath}
                          type="button"
                          onClick={() => sendCommand('command:click_action', { ide: selectedIde, selectorPath: a.selectorPath, actionLabel: a.label })}
                          className={a.type === 'run' ? 'btn btn-primary !py-1' : 'btn btn-ghost !py-1'}
                        >
                          {a.label}
                        </button>
                      ))}
                    </div>
                  )
                : null}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
