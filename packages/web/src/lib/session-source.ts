import type { CursorState, IdeKind, MachineInfo } from '../net/protocol';
import { IDE_KINDS } from '../net/protocol';
import { visibleSlots } from './visible-slots';

/** Rail label for an IDE this machine can read and cannot drive. */
export const SESSION_SOURCE_LABEL = '会话源·只读';

/**
 * Content-only machines show an IDE row only when that IDE has sessions.
 * Order follows `IDE_KINDS`, so a partial report cannot reshuffle the rail.
 */
export function sessionSourceIdes(contentIdes: readonly string[] | undefined): IdeKind[] {
  const have = new Set(contentIdes ?? []);
  return IDE_KINDS.filter(ide => have.has(ide));
}

/**
 * IDE slots on a machine that serve read-only disk history (no live control).
 * Prefers server-computed `readOnlyIdes`, falling back to `contentIdes` for older
 * servers that only send whole-machine `contentOnly`.
 */
export function machineReadOnlyIdes(machine: MachineInfo | undefined): IdeKind[] {
  if (!machine)
    return [];
  if (Array.isArray(machine.readOnlyIdes))
    return sessionSourceIdes(machine.readOnlyIdes);
  return machine.contentOnly ? sessionSourceIdes(machine.contentIdes) : [];
}

/** Whether the given IDE slot on this machine is read-only (cannot be driven live). */
export function isReadOnlyIde(machine: MachineInfo | undefined, ide: IdeKind): boolean {
  if (!machine)
    return false;
  return machine.contentOnly === true || machineReadOnlyIdes(machine).includes(ide);
}

/**
 * Split a machine's visible IDE slots into live controllable rows and read-only session-source rows.
 * For the selected hybrid machine, `liveIdes` also contains projected read-only states from `outwardState`,
 * so read-only slots are subtracted before rendering live rows (zero duplicates).
 */
export function splitMachineSlots(
  machine: MachineInfo,
  selected: boolean,
  liveIdes: Partial<Record<IdeKind, CursorState>>,
): { liveSlots: IdeKind[]; readOnlySlots: IdeKind[] } {
  const readOnlySlots = machineReadOnlyIdes(machine);
  if (machine.contentOnly)
    return { liveSlots: [], readOnlySlots };
  const readOnlySet = new Set<string>(readOnlySlots);
  const source = selected && Object.keys(liveIdes).length > 0 ? liveIdes : (machine.ides ?? {});
  const rawKeys = Object.keys(source).filter(k => !readOnlySet.has(k));
  return {
    liveSlots: visibleSlots(rawKeys, readOnlySlots.length > 0 ? [] : undefined),
    readOnlySlots,
  };
}

/**
 * Target IDE when clicking a machine's header row.
 * - Pure content-only machines land on an available read-only IDE.
 * - Hybrid Linux machines prefer a live slot over a read-only slot.
 * - Desktop machines return `null` (keep the current IDE selection without forcing a switch).
 */
export function nextIdeForMachine(machine: MachineInfo, selectedIde: IdeKind): IdeKind | null {
  const readOnlySlots = machineReadOnlyIdes(machine);
  if (machine.contentOnly)
    return readOnlySlots.includes(selectedIde) ? selectedIde : (readOnlySlots[0] ?? selectedIde);
  if (readOnlySlots.length === 0)
    return null;
  const { liveSlots } = splitMachineSlots(machine, false, {});
  if (liveSlots.length === 0)
    return null;
  return liveSlots.includes(selectedIde) ? selectedIde : liveSlots[0];
}
