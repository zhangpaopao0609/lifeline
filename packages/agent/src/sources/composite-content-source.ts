import type { ChatElement } from '../types.js';
import type { ContentSource } from './content-source.js';
import type { IdeKind, MessageHeader, SessionMeta, SourceProbe } from './types.js';

/**
 * One ContentSource over **several** disk storages, routing per-session operations
 * to the child that actually holds the session.
 *
 * Why it exists: CodeBuddy has two history generations on one machine — the legacy
 * `CodeBuddyExtension/Data` tree (pre-1.122 IDE and the VS Code plugin) and the
 * JSONL `~/.codebuddy/projects` folder (1.122+). A session created before an IDE
 * upgrade must stay readable after it, and `session:get` must be answerable for
 * both, so "pick one adapter" is not enough; the census must also see the union,
 * or rows flip-flop between full reports (measured internally: two adapters that
 * both reported the same `source.ide` alternated `+326 -1` / `+1 -326` every tick
 * and the server never settled).
 *
 * Ownership: children are consulted in constructor order and **must implement
 * `hasSession`** (the constructor enforces it — a child claiming every id would
 * misroute other children's sessions and can push an authoritative empty body).
 * On id collision the first child wins — storages are expected to hold disjoint
 * ids (uuid per session); the tie-break just keeps the merge deterministic.
 */
export class CompositeContentSource implements ContentSource {
  readonly ide: IdeKind;
  private readonly children: ContentSource[];

  constructor(children: ContentSource[]) {
    if (children.length === 0)
      throw new Error('CompositeContentSource needs at least one child');
    this.children = children;
    // The session-index reporter keys its ledger by `source.ide`; the primary
    // child's kind is the composite's kind, so every child must share it — a
    // mixed composite would make the ledger flip between two slots' rows every
    // tick (the measured `+326 -1` / `+1 -326` oscillation).
    const ide = children[0]!.ide;
    for (const child of children) {
      if (child.ide !== ide)
        throw new Error(`CompositeContentSource children must share one ide (got ${ide} and ${child.ide})`);
      // A child without `hasSession` would claim **every** id (the interface's
      // single-machine default), routing other children's sessions to it and
      // letting `emitProjected` push an authoritative empty body — the
      // 2026-09-16 cross-machine incident (a remote body wiped by a machine
      // that never had the session). Composites need explicit owners.
      if (!child.hasSession)
        throw new Error('CompositeContentSource children must implement hasSession');
    }
    this.ide = ide;
  }

  private ownerOf(sessionId: string): ContentSource | undefined {
    return this.children.find(c => c.hasSession?.(sessionId) === true);
  }

  probe(): SourceProbe {
    let first: SourceProbe | undefined;
    for (const child of this.children) {
      const probe = child.probe();
      first ??= probe;
      if (probe.ok)
        return probe;
    }
    return first!;
  }

  changeSignal(): number {
    let max = 0;
    for (const child of this.children)
      max = Math.max(max, child.changeSignal());
    return max;
  }

  /**
   * Census fingerprint: fold the children's so any child's census change flips the
   * composite's. Children without `indexSignal` fall back to `changeSignal()` (the
   * interface default), which may fire on body writes — acceptable: a spurious
   * census round is cheap (heads only), a missed one loses rows.
   */
  indexSignal(): number {
    let hash = 0;
    for (const child of this.children) {
      const signal = child.indexSignal ? child.indexSignal() : child.changeSignal();
      hash = (Math.imul(hash, 31) + signal) | 0;
    }
    return hash;
  }

  listSessionHeads(): SessionMeta[] {
    return this.merge(this.children.map(c => (c.listSessionHeads ? c.listSessionHeads() : c.listSessions())));
  }

  listSessions(): SessionMeta[] {
    return this.merge(this.children.map(c => c.listSessions()));
  }

  enrichMeta(meta: SessionMeta): SessionMeta {
    const owner = this.ownerOf(meta.ref.sessionId);
    // No owner = a row from another machine's census; return it untouched
    // rather than letting a child "enrich" a session it has never seen.
    return owner ? owner.enrichMeta(meta) : meta;
  }

  readIndex(sessionId: string): MessageHeader[] {
    return this.ownerOf(sessionId)?.readIndex(sessionId) ?? [];
  }

  projectSession(sessionId: string, ids?: string[]): ChatElement[] {
    return this.ownerOf(sessionId)?.projectSession(sessionId, ids) ?? [];
  }

  readableIds(sessionId: string, ids: string[]): string[] {
    const owner = this.ownerOf(sessionId);
    if (!owner)
      return [];
    return owner.readableIds ? owner.readableIds(sessionId, ids) : ids;
  }

  hasSession(sessionId: string): boolean {
    return this.children.some(c => c.hasSession?.(sessionId) === true);
  }

  sessionSourceKey(sessionId: string): string {
    const idx = this.children.findIndex(c => c.hasSession?.(sessionId) === true);
    return idx >= 0 ? String(idx) : '';
  }

  // Deliberately **no `bubbleSizes`**: none of the disk adapters implements it,
  // and a fabricated empty Map would flip the runtime's incremental logic from
  // "sizes unknown → re-read every index id on a body change" to "sizes known
  // and empty → nothing to refetch" (see `idsToFetch`), silently dropping
  // message-only updates. Absence lets `sessionBodySignal` carry the change.

  sessionBodySignal(sessionId: string): string {
    return this.ownerOf(sessionId)?.sessionBodySignal?.(sessionId) ?? '';
  }

  setWatchedSession(sessionId: string | null): void {
    for (const child of this.children)
      child.setWatchedSession?.(sessionId);
  }

  close(): void {
    for (const child of this.children)
      child.close?.();
  }

  /** Union by session id, first child wins on collision, newest first overall. */
  private merge(lists: SessionMeta[][]): SessionMeta[] {
    const seen = new Set<string>();
    const out: SessionMeta[] = [];
    for (const list of lists) {
      for (const meta of list) {
        if (seen.has(meta.ref.sessionId))
          continue;
        seen.add(meta.ref.sessionId);
        out.push(meta);
      }
    }
    out.sort((a, b) => b.lastUpdatedAt - a.lastUpdatedAt);
    return out;
  }
}
