/**
 * CodeBuddy **JSONL** history (`~/.codebuddy/projects/<workspace>/<session>.jsonl`).
 *
 * Measured 2026-11-13 on CodeBuddy CN Insiders 1.122.1 (product version 1.122.1,
 * `dataFolderName` `.codebuddycn-insiders`). The 1.122 line stopped writing the
 * `<CodeBuddyExtension>/Data/<uid>/CodeBuddyIDE/<workspace>/history/<bucket>/`
 * JSON tree entirely — `history/` on this machine still holds Sep-8 files and
 * nothing from the new session. What it writes now is:
 *
 * ```
 * ~/.codebuddy/projects/<workspace-slug>/<session-id>.jsonl
 * ```
 *
 * ⚠️ **The root is `~/.codebuddy`, not `~/.codebuddycn-insiders`.** That is the
 * product data folder (the international build's), and it is not a display slip: the
 * Insiders main process holds `~/.codebuddy/codebuddy.db` open (verified with
 * `lsof -p <main>`), and the conversation row for a session created in the
 * Insiders UI carries `runtime_provider = 'cbc'` in that very file. So the
 * runtime that persists history is shared, while the *settings* folder
 * (`.codebuddycn-insiders`) stays per-channel. Treat this root as the runtime's,
 * not the channel's.
 *
 * One JSONL line per event (`type`):
 *  - `message` — `role: user | assistant`, `content: [{type:'input_text'|'output_text', text}]`
 *  - `reasoning` — thinking blocks (`content` may be empty)
 *  - `ai-title` — `aiTitle`: the conversation title
 *  - `session-meta` — `contextWindow`
 *  - `context-usage`, `file-history-snapshot`, `acp-terminal-state` — not projected
 *
 * The index (`~/.codebuddy/codebuddy.db`, table `conversations`) carries the
 * session heads (title / created_at / last_message_at / status / type) and is
 * **read for the census only**: message bodies come from the JSONL. Using the
 * JSONL's own `ai-title` as the fallback keeps a session listable even when the
 * runtime has not flushed its row to the DB yet.
 */
import type { AssistantMessage, ChatElement, HumanMessage } from '../../../protocol/src/index.js';
import type { ContentSource } from './content-source.js';
import type { MessageHeader, SessionMeta, SessionRef, SourceProbe } from './types.js';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { loadBetterSqlite3 } from '../load-sqlite.js';

/** `~/.codebuddy/projects` — see the header for why this is not the channel folder. */
export const CODEBUDDY_JSONL_ROOT_DEFAULT = join(homedir(), '.codebuddy', 'projects');
/** Conversation index beside the projects folder: the only place that records the writer. */
export const CODEBUDDY_DB_DEFAULT = join(homedir(), '.codebuddy', 'codebuddy.db');

export interface CodeBuddyJsonlLine {
  id?: string;
  parentId?: string;
  sessionId?: string;
  timestamp?: number;
  type?: string;
  role?: string;
  content?: unknown;
  status?: string;
  aiTitle?: string;
}

interface LocatedJsonl {
  sessionId: string;
  workspaceSlug: string;
  path: string;
}

function mtimeMs(path: string): number {
  try {
    return statSync(path).mtimeMs;
  }
  catch {
    return 0;
  }
}

function listDirs(path: string): string[] {
  try {
    return readdirSync(path, { withFileTypes: true })
      .filter(d => d.isDirectory())
      .map(d => d.name);
  }
  catch {
    return [];
  }
}

/** `content` is a block array in every measured line; older/custom builds may send a bare string. */
function textOfContent(content: unknown): string {
  if (typeof content === 'string')
    return content;
  if (!Array.isArray(content))
    return '';
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== 'object')
      continue;
    const b = block as { type?: unknown; text?: unknown };
    if (typeof b.text === 'string' && b.text)
      parts.push(b.text);
  }
  return parts.join('\n');
}

function parseLines(text: string): CodeBuddyJsonlLine[] {
  const out: CodeBuddyJsonlLine[] = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line)
      continue;
    try {
      const parsed = JSON.parse(line) as CodeBuddyJsonlLine;
      if (parsed && typeof parsed === 'object')
        out.push(parsed);
    }
    catch {
      /* a half-written last line is normal while the IDE appends */
    }
  }
  return out;
}

function readJsonl(path: string): CodeBuddyJsonlLine[] {
  try {
    return parseLines(readFileSync(path, 'utf-8'));
  }
  catch {
    return [];
  }
}

/** Status values that mean "this turn has not finished yet". */
const IN_FLIGHT_STATUS = new Set(['generating', 'streaming', 'in_progress']);

function isInFlightStatus(status: string | undefined): boolean {
  return status !== undefined && IN_FLIGHT_STATUS.has(status);
}

export interface ConversationAttributionRow {
  id?: unknown;
  runtime_provider?: unknown;
  fork_source_id?: unknown;
  deleted_at?: unknown;
  updated_by?: unknown;
}

/**
 * `conversations.updated_by` values written exclusively by the CodeBuddy 5.0 IDE
 * catalog/runtime (`cbc`). Used as a fallback only when `runtime_provider` is
 * null and no ancestor along `fork_source_id` supplies an explicit provider.
 */
const IDE_RUNTIME_UPDATED_BY = new Set(['ide', 'ide-runtime']);

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string')
    return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Resolve `sessionId → runtime_provider` for all live (non-deleted) rows in
 * `codebuddy.db`'s `conversations` table.
 *
 * CodeBuddy 5.0 leaves `runtime_provider` as `NULL` on forked conversations
 * (even after subsequent turns run on `ide-runtime`) and occasionally on newly
 * created IDE rows, while populating `fork_source_id` (which can form multi-hop
 * fork chains). All rows — including soft-deleted ones — are indexed first so a
 * live fork can still inherit its provider through a soft-deleted ancestor,
 * while soft-deleted rows themselves are omitted from the returned map.
 */
export function resolveConversationProviders(
  rows: readonly ConversationAttributionRow[],
): Map<string, string> {
  interface ParsedRow {
    provider: string | null;
    forkSourceId: string | null;
    deleted: boolean;
    updatedBy: string | null;
  }

  const byId = new Map<string, ParsedRow>();
  for (const row of rows) {
    const id = nonEmptyString(row.id);
    if (!id)
      continue;
    byId.set(id, {
      provider: nonEmptyString(row.runtime_provider),
      forkSourceId: nonEmptyString(row.fork_source_id),
      deleted: row.deleted_at !== undefined && row.deleted_at !== null,
      updatedBy: nonEmptyString(row.updated_by),
    });
  }

  const resolve = (startId: string): string | null => {
    const visited = new Set<string>();
    let curId: string | null = startId;
    let sawIdeUpdatedBy = false;

    while (curId !== null && !visited.has(curId)) {
      visited.add(curId);
      const entry = byId.get(curId);
      if (!entry)
        break;
      if (entry.provider !== null)
        return entry.provider;
      if (entry.updatedBy !== null && IDE_RUNTIME_UPDATED_BY.has(entry.updatedBy))
        sawIdeUpdatedBy = true;
      curId = entry.forkSourceId;
    }

    return sawIdeUpdatedBy ? 'cbc' : null;
  };

  const out = new Map<string, string>();
  for (const [id, entry] of byId) {
    if (entry.deleted)
      continue;
    const provider = resolve(id);
    if (provider !== null)
      out.set(id, provider);
  }
  return out;
}

/**
 * The workspace slug is `path.replace(/\//g, '-')` with the leading dash kept
 * (`/Users/coln/x` → `Users-coln-x`). Recovering the real path is lossy when a
 * folder name contains a dash, so the **slug is what we report as workspaceId**
 * (stable, matches the on-disk partition).
 */
export function workspaceSlugOf(slug: string): string {
  return slug;
}

export class CodeBuddyJsonlAdapter implements ContentSource {
  /**
   * Which slot this adapter answers for. **Must be the slot's own kind**: the
   * session-index reporter keys its ledger by `source.ide`, so two adapters that
   * both say `'codebuddy'` overwrite each other every tick (measured: the log
   * alternated `+326 -1` / `+1 -326` forever and the server never settled).
   */
  readonly ide: 'codebuddy' | 'codebuddy-insiders';
  readonly rootPath: string;
  private readonly includeProcess: boolean;
  private locById = new Map<string, LocatedJsonl>();
  /** `<projects-tree mtime>:<attribution-db mtime>` — see `refreshIfNeeded`. */
  private scannedSig = '';
  /** "Has scanned at least once" marker — `locById.size` must not stand in (see `refreshIfNeeded`). */
  private scanned = false;
  /** sessionId → runtime_provider, read from the index once per scan. */
  private providerBySession: Map<string, string> | null = null;
  /** One warning per stale spell: the db went away after we had a readable map. */
  private staleWarned = false;

  /**
   * Which `runtime_provider` values belong to this slot. Both channels write into
   * the **same** `~/.codebuddy/projects` folder, so the folder cannot tell them
   * apart — the conversation index (`codebuddy.db`) can: measured 2026-11-13,
   * Insiders rows carry `cbc` and the pre-1.122 IDE rows carry `codebuddy-ide-4`.
   * `undefined` = no filter (a machine with no index file still lists everything).
   */
  private readonly providers: readonly string[] | undefined;
  private readonly dbPath: string;

  constructor(
    rootPath: string = CODEBUDDY_JSONL_ROOT_DEFAULT,
    opts: {
      includeProcess?: boolean;
      /** Keep only sessions whose `runtime_provider` is one of these. */
      providers?: readonly string[];
      /** Conversation index that records `runtime_provider` (default `~/.codebuddy/codebuddy.db`). */
      dbPath?: string;
      /** Slot kind this adapter belongs to (default `codebuddy`). */
      ide?: 'codebuddy' | 'codebuddy-insiders';
    } = {},
  ) {
    this.rootPath = rootPath;
    this.includeProcess = opts.includeProcess !== false;
    this.providers = opts.providers;
    this.dbPath = opts.dbPath ?? CODEBUDDY_DB_DEFAULT;
    this.ide = opts.ide ?? 'codebuddy';
  }

  probe(): SourceProbe {
    try {
      if (!existsSync(this.rootPath) || !statSync(this.rootPath).isDirectory())
        return { ok: false, rootPath: this.rootPath, error: 'missing root' };
      return { ok: true, rootPath: this.rootPath, schemaVersion: 'jsonl-v1' };
    }
    catch (err) {
      return { ok: false, rootPath: this.rootPath, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * Body-changed signal for the poll loop (`tick` calls this every `pollIntervalMs`,
   * 300 ms by default).
   *
   * ⚠️ **`stat` only — never parse.** An earlier version walked every session and
   * parsed the whole JSONL here; on a real history (32 sessions, 23 MB, one file
   * at 13 MB) that measured **5.7 ms/call**, i.e. a permanent ~2 % of one core,
   * and it grows with history size. Mtimes answer the only question the caller
   * asks ("did anything move"), so index the files and stat them.
   *
   * `refreshIfNeeded()` is also stat-only (slug-dir mtimes), so this stays O(files).
   */
  changeSignal(): number {
    this.refreshIfNeeded();
    let max = this.rootSignal();
    for (const loc of this.locById.values())
      max = Math.max(max, mtimeMs(loc.path));
    return max;
  }

  sessionBodySignal(sessionId: string): string {
    const loc = this.findSession(sessionId);
    return loc ? String(mtimeMs(loc.path)) : '';
  }

  /** Census fingerprint: the set of (slug, session) pairs, not the file mtimes. */
  indexSignal(): number {
    this.refreshIfNeeded();
    let hash = 0;
    for (const loc of this.locById.values()) {
      const key = `${loc.workspaceSlug}/${loc.sessionId}`;
      for (let i = 0; i < key.length; i++)
        hash = (Math.imul(hash, 31) + key.charCodeAt(i)) | 0;
    }
    return hash;
  }

  listSessionHeads(): SessionMeta[] {
    this.refreshIfNeeded();
    return this.buildMetas(false);
  }

  listSessions(): SessionMeta[] {
    this.refreshIfNeeded();
    return this.buildMetas(true);
  }

  readIndex(sessionId: string): MessageHeader[] {
    const loc = this.findSession(sessionId);
    if (!loc)
      return [];
    return this.buildHeaders(readJsonl(loc.path));
  }

  projectSession(sessionId: string, ids?: string[]): ChatElement[] {
    const loc = this.findSession(sessionId);
    if (!loc)
      return [];
    const lines = readJsonl(loc.path);
    return this.project(lines, ids);
  }

  /**
   * The JSONL is a single file, so "indexed but body not yet readable" is not the
   * old per-message-file gap — it is "the last line is still being appended".
   * `readIndex` and `projectSession` read the **same buffer**, so an id that made
   * it into one is always in the other; only a truncated trailing line can drop
   * out, and it drops out of both. Answer "all readable" (the DB-backed contract)
   * rather than making the runtime retry rows that will never arrive separately.
   */
  readableIds(_sessionId: string, ids: string[]): string[] {
    return ids;
  }

  hasSession(sessionId: string): boolean {
    return this.findSession(sessionId) !== undefined;
  }

  /**
   * Does this adapter hold at least one session it can prove belongs to its slot?
   * False while the attribution db is absent/unreadable (nothing is provably
   * ours) and on a slot whose transcripts are all foreign (CLI). The adapter
   * stays **open** in that state — it simply answers empty — so a db that
   * appears later (first 1.122 conversation, restored file) starts feeding the
   * census on the next tick without an agent restart. This is the read-time
   * gate behind the 2026-11-19 incident fix: a bare projects folder full of CLI
   * transcripts must never shadow the legacy tree.
   */
  hasOwnedSessions(): boolean {
    this.refreshIfNeeded();
    return this.locById.size > 0;
  }

  /** Same shape as `listSessions` for one row; the JSONL carries no token counts. */
  enrichMeta(meta: SessionMeta): SessionMeta {
    const loc = this.findSession(meta.ref.sessionId);
    if (!loc)
      return meta;
    const lines = readJsonl(loc.path);
    const messages = lines.filter(l => this.keepLine(l));
    return {
      ...meta,
      title: this.titleOf(lines),
      messageCount: messages.length,
      lastUpdatedAt: Number(messages[messages.length - 1]?.timestamp) || meta.lastUpdatedAt,
    };
  }

  setWatchedSession(_sessionId: string | null): void {
    /* the JSONL is read whole; nothing to narrow */
  }

  close(): void {
    /* nothing held open */
  }

  // ---------------------------------------------------------------- internals

  private findSession(sessionId: string): LocatedJsonl | undefined {
    this.refreshIfNeeded();
    return this.locById.get(sessionId);
  }

  /** Cheap: slug dir mtimes only. A new file changes its directory's mtime. */
  private rootSignal(): number {
    let max = 0;
    for (const slug of listDirs(this.rootPath))
      max = Math.max(max, mtimeMs(join(this.rootPath, slug)));
    return max;
  }

  /**
   * Change fingerprint of the **attribution index** (`codebuddy.db`).
   *
   * ⚠️ **Must include the WAL file.** SQLite runs here in WAL mode and the main
   * `.db` file can sit untouched for days while every write lands in `-wal`
   * (measured 2026-11-17: `codebuddy.db` mtime = 11-13, `codebuddy.db-wal`
   * mtime = 11-17). Watching only the main file would leave the provider cache
   * permanently stale.
   *
   * Why the cache has to be invalidated at all: attribution is
   * `conversations.runtime_provider`, and the runtime inserts that row **after**
   * the JSONL file appears. An adapter that scanned in between files the session
   * under "no row = not ours" and then never re-read the DB — so a conversation
   * created in the Insiders UI stayed invisible in the session list while its
   * body streamed normally (the body path does not consult this index).
   */
  private dbSignal(): number {
    if (!this.providers)
      return 0;
    return Math.max(
      mtimeMs(this.dbPath),
      mtimeMs(`${this.dbPath}-wal`),
      mtimeMs(`${this.dbPath}-shm`),
    );
  }

  private refreshIfNeeded(force = false): void {
    // Fingerprint of **both** inputs: the projects tree (which files exist) and
    // the attribution index (which of them belong to this slot).
    const sig = `${this.rootSignal()}:${this.dbSignal()}`;
    // `scanned` — not `locById.size` — is the "already scanned" marker: a slot
    // whose last session was deleted must not re-scan the whole projects tree
    // and re-read the db on every 300 ms `changeSignal`.
    if (!force && this.scanned && sig === this.scannedSig)
      return;
    this.scannedSig = sig;
    this.scanned = true;
    this.locById = new Map();
    // Fail-stale: keep the last readable attribution map instead of degrading to
    // "no filter" — a transiently locked/removed db must not re-admit CLI
    // transcripts mid-run (the exact symptom the ownership gate exists to
    // prevent). Only the very first read can leave the map null.
    const providers = this.providers ? this.readProviderIndex() : null;
    if (providers !== null) {
      this.providerBySession = providers;
      this.staleWarned = false;
    }
    else if (this.providerBySession !== null && !this.staleWarned) {
      this.staleWarned = true;
      console.warn(
        `[content-live] CodeBuddy attribution db unreadable at ${this.dbPath};`
        + ' keeping the last readable provider map (sessions without a known row stay hidden until it returns)',
      );
    }
    for (const loc of this.scan()) {
      if (this.locById.has(loc.sessionId))
        continue;
      if (!this.keepByProvider(loc.sessionId))
        continue;
      this.locById.set(loc.sessionId, loc);
    }
  }

  /**
   * Does this session belong to **this slot's** runtime?
   *
   * Both channels write into the same projects folder, so the only attribution
   * signal is `conversations.runtime_provider` in `codebuddy.db`.
   *
   * ⚠️ **No index row means "not this slot's UI session"** — measured 2026-11-13,
   * 33 JSONL files but only 3 had a DB row: the rest came from `lifeline`'s own
   * CLI runs and other tools writing into the same folder (`providerData.agent`
   * was `"cli"`). Keeping unknown rows put 30 foreign CLI sessions into *both*
   * slots. The one real gap is a conversation the UI just created and the runtime
   * has not flushed yet; that is bounded (the row lands within seconds) and the
   * user sees it on the next census, which is far better than showing every
   * terminal session as an IDE conversation.
   *
   * Attribution requested (`providers` set) but no db read has succeeded yet:
   * **nothing is provably ours**, so nothing is listed. This is the read-time
   * ownership gate — the adapter stays open and starts attributing on the first
   * successful read, which is what lets a db that appears after agent startup
   * (first 1.122 conversation) heal without a restart. `providers` undefined =
   * unfiltered (direct constructions in tests; a bare folder with no slot).
   */
  private keepByProvider(sessionId: string): boolean {
    if (!this.providers)
      return true;
    if (!this.providerBySession)
      return false;
    const provider = this.providerBySession.get(sessionId);
    if (provider === undefined)
      return false;
    return this.providers.includes(provider);
  }

  /**
   * sessionId → `runtime_provider`. Read-only; any failure means "keep stale".
   *
   * Reads all rows (including soft-deleted ones) when optional columns exist so
   * `resolveConversationProviders` can follow `fork_source_id` through
   * soft-deleted ancestors before filtering out soft-deleted rows themselves.
   */
  private readProviderIndex(): Map<string, string> | null {
    try {
      if (!existsSync(this.dbPath))
        return null;
      const Database = loadBetterSqlite3();
      const db = new Database(this.dbPath, { readonly: true, fileMustExist: true });
      try {
        const columns = db.prepare('PRAGMA table_info(conversations)').all() as Array<{ name?: unknown }>;
        const colNames = new Set(columns.map(col => col.name));
        const selectCols = [
          'id',
          'runtime_provider',
          ...(colNames.has('fork_source_id') ? ['fork_source_id'] : []),
          ...(colNames.has('deleted_at') ? ['deleted_at'] : []),
          ...(colNames.has('updated_by') ? ['updated_by'] : []),
        ];
        const rows = db.prepare(`SELECT ${selectCols.join(', ')} FROM conversations`).all() as ConversationAttributionRow[];
        return resolveConversationProviders(rows);
      }
      finally {
        db.close();
      }
    }
    catch {
      // A locked / missing / half-written DB must not empty the session list.
      return null;
    }
  }

  private scan(): LocatedJsonl[] {
    const out: LocatedJsonl[] = [];
    if (!existsSync(this.rootPath))
      return out;
    for (const slug of listDirs(this.rootPath)) {
      const dir = join(this.rootPath, slug);
      let entries: string[];
      try {
        entries = readdirSync(dir);
      }
      catch {
        continue;
      }
      for (const name of entries) {
        if (!name.endsWith('.jsonl'))
          continue;
        const id = basename(name, '.jsonl');
        if (!id)
          continue;
        out.push({ sessionId: id, workspaceSlug: slug, path: join(dir, name) });
      }
    }
    return out;
  }

  /** Title = the last `ai-title` line; falls back to the first user message. */
  private titleOf(lines: CodeBuddyJsonlLine[]): string {
    let title = '';
    let firstUser = '';
    for (const l of lines) {
      if (l.type === 'ai-title' && l.aiTitle)
        title = l.aiTitle;
      if (!firstUser && l.type === 'message' && l.role === 'user') {
        const t = textOfContent(l.content).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
        if (t)
          firstUser = t.slice(0, 60);
      }
    }
    return title || firstUser || '(untitled)';
  }

  /**
   * Session status, from the **last assistant message's `status`**.
   *
   * Measured 2026-11-13 on a real 1.122 session file: the assistant line carries
   * `"status":"completed"` once the turn ends, and `"status":"generating"` (or no
   * status) while it runs. An earlier version hard-coded `'idle'`, which pins the
   * console to "空闲" even mid-generation — the user then sends into a busy
   * session and the command is queued behind work they cannot see.
   *
   * No assistant reply at all = the user spoke and nothing answered yet: that is
   * `generating`, not idle (same reading the old adapter takes from `index.json`).
   */
  private statusOf(lines: CodeBuddyJsonlLine[]): SessionMeta['status'] {
    let last: CodeBuddyJsonlLine | undefined;
    for (const l of lines) {
      if (l.type === 'message' && l.role === 'assistant')
        last = l;
    }
    if (!last)
      return lines.some(l => l.type === 'message' && l.role === 'user') ? 'generating' : 'idle';
    if (isInFlightStatus(last.status))
      return 'generating';
    if (last.status === 'aborted' || last.status === 'cancelled')
      return 'aborted';
    // `completed` / `done` / absent — older builds omit the field on a finished turn.
    return 'completed';
  }

  private buildMetas(withCounts: boolean): SessionMeta[] {
    const rows: SessionMeta[] = [];
    for (const loc of this.locById.values()) {
      const lines = readJsonl(loc.path);
      if (lines.length === 0)
        continue;
      const messages = lines.filter(l => l.type === 'message' && this.keepLine(l));
      const first = messages[0]?.timestamp ?? mtimeMs(loc.path);
      const last = messages[messages.length - 1]?.timestamp ?? mtimeMs(loc.path);
      const ref: SessionRef = {
        ide: this.ide,
        workspaceId: loc.workspaceSlug,
        sessionId: loc.sessionId,
      };
      rows.push({
        ref,
        title: this.titleOf(lines),
        createdAt: Number(first),
        lastUpdatedAt: Number(last),
        isArchived: false,
        isSubagent: false,
        status: this.statusOf(lines),
        messageCount: withCounts ? messages.length : 0,
      });
    }
    rows.sort((a, b) => b.lastUpdatedAt - a.lastUpdatedAt);
    return rows;
  }

  private keepLine(line: CodeBuddyJsonlLine): boolean {
    if (line.type !== 'message')
      return false;
    if (!this.includeProcess && line.role !== 'user' && line.role !== 'assistant')
      return false;
    return line.role === 'user' || line.role === 'assistant';
  }

  private buildHeaders(lines: CodeBuddyJsonlLine[]): MessageHeader[] {
    const out: MessageHeader[] = [];
    for (const l of lines) {
      if (!this.keepLine(l) || !l.id)
        continue;
      const text = textOfContent(l.content);
      out.push({
        messageId: l.id,
        role: l.role === 'user' ? 'human' : 'assistant',
        createdAt: Number(l.timestamp) || 0,
        preview: text.replace(/\s+/g, ' ').trim().slice(0, 120) || undefined,
        // Same status vocabulary as `statusOf`: anything but an explicit
        // in-flight marker counts as a finished row.
        complete: !isInFlightStatus(l.status),
      });
    }
    return out;
  }

  private project(lines: CodeBuddyJsonlLine[], ids?: string[]): ChatElement[] {
    const want = ids ? new Set(ids) : null;
    const out: ChatElement[] = [];

    for (const l of lines) {
      if (!this.keepLine(l) || !l.id)
        continue;
      if (want && !want.has(l.id))
        continue;

      const text = textOfContent(l.content);
      const createdAt = Number(l.timestamp) || undefined;

      if (l.role === 'user') {
        // The runtime prepends a `<system-reminder data-role="user-context">`
        // block to the first turn; it is harness plumbing, not the prompt.
        const cleaned = text
          .replace(/<system-reminder[^>]*>[\s\S]*?<\/system-reminder>/g, '')
          .trim();
        if (!cleaned)
          continue;
        out.push({
          type: 'human',
          id: l.id,
          flatIndex: out.length,
          text: cleaned,
          mentions: [],
          createdAt,
        } satisfies HumanMessage);
      }
      else if (l.role === 'assistant') {
        if (!text.trim())
          continue;
        out.push({
          type: 'assistant',
          id: l.id,
          flatIndex: out.length,
          text,
          createdAt,
        } satisfies AssistantMessage);
      }
    }
    return out;
  }
}
