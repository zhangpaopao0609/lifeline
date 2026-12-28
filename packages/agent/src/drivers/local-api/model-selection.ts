export interface ModelSelection {
  id: string;
  label: string;
}

export interface ModelSelectionStoreOptions {
  maxSelections?: number;
}

const DEFAULT_MAX_SELECTIONS = 8;

/**
 * Transport-agnostic sticky model selection store shared by local-API drivers:
 * - bounded LRU per-conversation selections (`maxSelections`)
 * - pending selection for an upcoming new chat (`newSelection` / `takeNewSelection`)
 * - monotonic `version()` counter for poller/slot change detection.
 */
export class ModelSelectionStore {
  private readonly maxSelections: number;
  private readonly selections = new Map<string, ModelSelection>();
  private pendingNewSelection: ModelSelection | undefined;
  private changeVersion = 0;

  constructor(opts: ModelSelectionStoreOptions = {}) {
    this.maxSelections = Math.max(1, opts.maxSelections ?? DEFAULT_MAX_SELECTIONS);
  }

  selectionFor(cid: string): ModelSelection | undefined {
    return this.selections.get(cid);
  }

  newSelection(): ModelSelection | undefined {
    return this.pendingNewSelection;
  }

  takeNewSelection(): ModelSelection | undefined {
    const taken = this.pendingNewSelection;
    if (taken === undefined)
      return undefined;
    this.pendingNewSelection = undefined;
    this.changeVersion++;
    return taken;
  }

  setSelection(cid: string | null, selection: ModelSelection): void {
    const copy: ModelSelection = { id: selection.id, label: selection.label };
    if (cid === null || cid.length === 0) {
      this.pendingNewSelection = copy;
      this.changeVersion++;
      return;
    }
    this.selections.delete(cid);
    this.selections.set(cid, copy);
    while (this.selections.size > this.maxSelections) {
      const oldest = this.selections.keys().next().value;
      if (oldest === undefined)
        break;
      this.selections.delete(oldest);
    }
    this.changeVersion++;
  }

  clearSelection(cid: string): void {
    if (this.selections.delete(cid))
      this.changeVersion++;
  }

  version(): number {
    return this.changeVersion;
  }
}
