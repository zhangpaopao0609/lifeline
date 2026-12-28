import type { IdeKind } from '../net/protocol';
import { IDE_KINDS } from '../net/protocol';

/** Fallback slot set when an older server or offline machine reports no `ides` summary. */
export const LEGACY_SLOTS: readonly IdeKind[] = ['codebuddy'];

/**
 * Which slot rows a machine should show.
 *
 * A slot row is a **live surface**: rendering `IDE_KINDS` unconditionally put a
 * "VS Code" row on every machine — including the ones without the plugin, where
 * clicking it leads nowhere. So the rail renders exactly the slots this machine reported.
 *
 * `reported` is the machine's `ides` keys (live store for the selected machine,
 * the `machines:list` summary for the rest). `fallback` covers "no summary at all"
 * (a server that predates `ides`).
 */
export function visibleSlots(
  reported: Iterable<string> | undefined,
  fallback: readonly IdeKind[] = LEGACY_SLOTS,
): IdeKind[] {
  const present = new Set<string>(reported ?? []);
  if (present.size === 0)
    return [...fallback];
  return IDE_KINDS.filter(ide => present.has(ide));
}
