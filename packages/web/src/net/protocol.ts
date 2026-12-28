import type {
  MachineInfo as ProtocolMachineInfo,
  MachinesListPayload as ProtocolMachinesListPayload,
} from '@lifeline/protocol';

/**
 * Wire protocol — source of truth is @lifeline/protocol.
 * packages/web has its own tsconfig; paths / vite alias resolve it to packages/protocol.
 */
export * from '@lifeline/protocol';

/**
 * Server→web machine row augmented with server-only UI preferences (e.g. `collapsed`) that
 * agents never produce or consume — keeps `@lifeline/protocol` untouched so installed agents
 * don't require a `cliVersion` bump.
 */
export interface MachineInfo extends ProtocolMachineInfo {
  collapsed?: boolean;
}

export interface MachinesListPayload extends Omit<ProtocolMachinesListPayload, 'machines'> {
  machines?: MachineInfo[];
}
