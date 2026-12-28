import type { ModelSelection } from '../local-api/model-selection.js';
import type { HubClient } from './client.js';
import type { HubModelCatalog } from './model-catalog.js';
import { ModelSelectionStore } from '../local-api/model-selection.js';
import { buildModelCatalog } from './model-catalog.js';
import { normalizePreset } from './permissions.js';

export type { HubModelCatalog } from './model-catalog.js';

export type HubModelSelection = ModelSelection;

export interface HubControlsOptions {
  now?: () => number;
  catalogTtlMs?: number;
  globalPermissionTtlMs?: number;
  maxSelections?: number;
}

const DEFAULT_CATALOG_TTL_MS = 60_000;
const DEFAULT_GLOBAL_PERMISSION_TTL_MS = 60_000;

/**
 * Shared Hub control state owned by `HubContext` and read/written by both
 * `HubPoller` and `HubExecutor`:
 * - model catalog cache (60s TTL, deduplicated in-flight fetches)
 * - sticky per-conversation model selections (+ pending selection for new chats)
 * - global permission preset cache (60s TTL, error-tolerant)
 * - monotonic `version()` counter so `HubPoller.compose()` re-projects on changes.
 */
export class HubControls {
  private readonly nowFn: () => number;
  private readonly catalogTtlMs: number;
  private readonly globalPermissionTtlMs: number;
  private readonly modelSelections: ModelSelectionStore;

  private cachedCatalog: HubModelCatalog | null = null;
  private catalogInFlight: Promise<HubModelCatalog> | null = null;
  private catalogGeneration = 0;

  private cachedGlobalPreset: string | undefined;
  private globalFetchedAt: number | null = null;
  private globalInFlight: Promise<string | undefined> | null = null;
  private globalGeneration = 0;

  private changeVersion = 0;

  constructor(opts: HubControlsOptions = {}) {
    this.nowFn = opts.now ?? Date.now;
    this.catalogTtlMs = Math.max(0, opts.catalogTtlMs ?? DEFAULT_CATALOG_TTL_MS);
    this.globalPermissionTtlMs = Math.max(0, opts.globalPermissionTtlMs ?? DEFAULT_GLOBAL_PERMISSION_TTL_MS);
    this.modelSelections = new ModelSelectionStore({ maxSelections: opts.maxSelections });
  }

  async catalog(client: HubClient, opts?: { force?: boolean }): Promise<HubModelCatalog> {
    const force = opts?.force === true;
    const now = this.nowFn();
    if (!force && this.cachedCatalog !== null && now - this.cachedCatalog.fetchedAt < this.catalogTtlMs)
      return this.cachedCatalog;
    if (!force && this.catalogInFlight !== null)
      return this.catalogInFlight;

    const gen = force ? ++this.catalogGeneration : this.catalogGeneration;
    const run = (async (): Promise<HubModelCatalog> => {
      const data = await client.getCascadeModelConfigData();
      const built = buildModelCatalog(data, this.nowFn());
      if (gen === this.catalogGeneration) {
        this.cachedCatalog = built;
        this.changeVersion++;
      }
      return built;
    })();

    this.catalogInFlight = run;
    try {
      return await run;
    }
    finally {
      if (this.catalogInFlight === run)
        this.catalogInFlight = null;
    }
  }

  catalogSnapshot(): HubModelCatalog | null {
    return this.cachedCatalog;
  }

  selectionFor(cid: string): HubModelSelection | undefined {
    return this.modelSelections.selectionFor(cid);
  }

  newSelection(): HubModelSelection | undefined {
    return this.modelSelections.newSelection();
  }

  takeNewSelection(): HubModelSelection | undefined {
    return this.modelSelections.takeNewSelection();
  }

  setSelection(cid: string | null, selection: HubModelSelection): void {
    this.modelSelections.setSelection(cid, selection);
  }

  clearSelection(cid: string): void {
    this.modelSelections.clearSelection(cid);
  }

  async globalPermission(client: HubClient, opts?: { force?: boolean }): Promise<string | undefined> {
    const force = opts?.force === true;
    const now = this.nowFn();
    if (!force && this.globalFetchedAt !== null && now - this.globalFetchedAt < this.globalPermissionTtlMs)
      return this.cachedGlobalPreset;
    if (!force && this.globalInFlight !== null)
      return this.globalInFlight;

    const gen = force ? ++this.globalGeneration : this.globalGeneration;
    const run = (async (): Promise<string | undefined> => {
      try {
        const res = await client.getPermissionSettings();
        const next = normalizePreset(res.globalPreset);
        if (gen === this.globalGeneration) {
          this.globalFetchedAt = this.nowFn();
          if (this.cachedGlobalPreset !== next) {
            this.cachedGlobalPreset = next;
            this.changeVersion++;
          }
        }
        return next;
      }
      catch {
        return undefined;
      }
    })();

    this.globalInFlight = run;
    try {
      return await run;
    }
    finally {
      if (this.globalInFlight === run)
        this.globalInFlight = null;
    }
  }

  globalSnapshot(): string | undefined {
    return this.cachedGlobalPreset;
  }

  /** True before the first global permission fetch or once the 60s TTL has elapsed. */
  isGlobalStale(): boolean {
    return this.globalFetchedAt === null || this.nowFn() - this.globalFetchedAt >= this.globalPermissionTtlMs;
  }

  /**
   * Drop daemon-scoped caches (catalog + global permission) on Hub restart while
   * preserving per-conversation model selections.
   */
  resetCaches(): void {
    const hadCached = this.cachedCatalog !== null || this.cachedGlobalPreset !== undefined;
    this.cachedCatalog = null;
    this.catalogInFlight = null;
    this.catalogGeneration++;
    this.cachedGlobalPreset = undefined;
    this.globalFetchedAt = null;
    this.globalInFlight = null;
    this.globalGeneration++;
    if (hadCached)
      this.changeVersion++;
  }

  version(): number {
    return this.changeVersion + this.modelSelections.version();
  }
}
