/**
 * Read-only Electron v1 Fuse inspector.
 *
 * Cursor 3.32.4+ (Electron 43.8.9, measured 2026-11-25) ships release builds
 * with the `EnableNodeCliInspectArguments` fuse flipped to `'0'` and an
 * `electronFuses.js` startup gate that immediately prints
 * `--remote-debugging-port is not supported in this build` and calls
 * `process.exit(1)`.
 *
 * Reading the same public Electron fuse wire before quitting an IDE lets
 * Lifeline stand down with **zero** restarts (keeping disk history read-only),
 * while automatically resuming normal self-heal if the user downgrades or
 * switches to a build whose fuse is `'1'`.
 *
 * Fail-open invariant: only **positive evidence** (v1 wire present AND index 3
 * equals ASCII `'0'`) returns `'disabled'`. Missing/unreadable files, unknown
 * wire versions, or unexpected bytes return `'unknown'` so non-standard
 * installs are never falsely blocked.
 */
import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { posix } from 'node:path';

/** Public Electron fuse wire sentinel (`@electron/fuses`). */
export const ELECTRON_FUSE_SENTINEL = Buffer.from('dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX', 'ascii');
export const FUSE_WIRE_VERSION_V1 = 1;
/** `FuseV1Options.EnableNodeCliInspectArguments` index in the v1 fuse wire. */
export const FUSE_INDEX_ENABLE_NODE_CLI_INSPECT_ARGUMENTS = 3;
export const FUSE_BYTE_DISABLED = 0x30; // ASCII '0'
export const FUSE_BYTE_ENABLED = 0x31; // ASCII '1'

const DEFAULT_SCAN_CHUNK_BYTES = 4 * 1024 * 1024;
/** Maximum bytes needed after a sentinel match: sentinel + version + length + up to 255 fuse bytes. */
const FUSE_WIRE_MAX_BYTES = ELECTRON_FUSE_SENTINEL.length + 2 + 255;

export type ElectronInspectFuseState = 'enabled' | 'disabled' | 'unknown';

interface CachedFuseEntry {
  mtimeMs: number;
  size: number;
  state: ElectronInspectFuseState;
}

const fuseCache = new Map<string, CachedFuseEntry>();

/** Test hook: forget all cached stat/fuse verdicts. */
export function clearElectronFuseCache(): void {
  fuseCache.clear();
}

/**
 * Locate the binary that embeds Electron's fuse wire from an app or executable path.
 *
 * - macOS: inside `<App>.app/Contents/Frameworks/Electron Framework.framework/Electron Framework`
 *   (matches `@electron/fuses` and Cursor's own `electronFuses.js`).
 * - Windows / Linux: directly inside the main executable (`Cursor.exe`, etc.).
 */
export function electronFuseBinaryPath(
  execPath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform !== 'darwin')
    return execPath;
  const trimmed = execPath.replace(/\/+$/, '');
  const appSlash = trimmed.lastIndexOf('.app/');
  const bundlePath = appSlash !== -1
    ? trimmed.slice(0, appSlash + 4)
    : trimmed.endsWith('.app')
      ? trimmed
      : undefined;
  if (!bundlePath)
    return execPath;
  return posix.join(
    bundlePath,
    'Contents',
    'Frameworks',
    'Electron Framework.framework',
    'Electron Framework',
  );
}

/** Interpret the v1 fuse wire bytes for `EnableNodeCliInspectArguments`. */
export function parseElectronInspectFuse(wireBytes: Uint8Array | undefined): ElectronInspectFuseState {
  if (!wireBytes || wireBytes.length <= FUSE_INDEX_ENABLE_NODE_CLI_INSPECT_ARGUMENTS)
    return 'unknown';
  const byte = wireBytes[FUSE_INDEX_ENABLE_NODE_CLI_INSPECT_ARGUMENTS];
  if (byte === FUSE_BYTE_ENABLED)
    return 'enabled';
  if (byte === FUSE_BYTE_DISABLED)
    return 'disabled';
  return 'unknown';
}

/**
 * Stream-scan `binaryPath` for the Electron v1 fuse wire without loading a
 * ~200 MB framework binary into memory. Returns `undefined` when unreadable or
 * absent.
 */
export function readElectronFuseWire(
  binaryPath: string,
  opts: { chunkSize?: number } = {},
): Uint8Array | undefined {
  let fd: number;
  try {
    fd = openSync(binaryPath, 'r');
  }
  catch {
    return undefined;
  }
  try {
    const chunkSize = Math.max(FUSE_WIRE_MAX_BYTES, opts.chunkSize ?? DEFAULT_SCAN_CHUNK_BYTES);
    const buf = Buffer.allocUnsafe(chunkSize + FUSE_WIRE_MAX_BYTES);
    let carry = 0;
    let fileOffset = 0;
    for (;;) {
      const bytesRead = readSync(fd, buf, carry, chunkSize, fileOffset);
      const total = carry + bytesRead;
      let searchFrom = 0;
      while (searchFrom < total) {
        const idx = buf.subarray(0, total).indexOf(ELECTRON_FUSE_SENTINEL, searchFrom);
        if (idx === -1)
          break;
        const headerEnd = idx + ELECTRON_FUSE_SENTINEL.length + 2;
        if (total < headerEnd) {
          if (bytesRead === 0)
            return undefined;
          // Sentinel straddles the end of the chunk; carry will preserve it into the next read.
          break;
        }
        const version = buf[idx + ELECTRON_FUSE_SENTINEL.length];
        const length = buf[idx + ELECTRON_FUSE_SENTINEL.length + 1];
        if (version !== FUSE_WIRE_VERSION_V1) {
          searchFrom = idx + 1;
          continue;
        }
        if (total < headerEnd + length) {
          if (bytesRead === 0)
            return undefined;
          // Payload straddles the end of the chunk; carry >= FUSE_WIRE_MAX_BYTES preserves `idx`.
          break;
        }
        return Uint8Array.from(buf.subarray(headerEnd, headerEnd + length));
      }
      if (bytesRead === 0)
        return undefined;
      fileOffset += bytesRead;
      carry = Math.min(total, FUSE_WIRE_MAX_BYTES);
      buf.copy(buf, 0, total - carry, total);
    }
  }
  catch {
    return undefined;
  }
  finally {
    closeSync(fd);
  }
}

export interface ElectronFuseInspectDeps {
  stat?: (path: string) => { mtimeMs: number; size: number };
  readWire?: (path: string) => Uint8Array | undefined;
}

/**
 * Inspect `EnableNodeCliInspectArguments` for `binaryPath`, cached by
 * `(mtimeMs, size)` so repeated reconnect checks do only one `statSync`, while
 * an in-place upgrade or downgrade invalidates the cache immediately.
 */
export function inspectElectronInspectFuse(
  binaryPath: string | undefined,
  deps: ElectronFuseInspectDeps = {},
): ElectronInspectFuseState {
  if (!binaryPath)
    return 'unknown';
  const stat = deps.stat ?? statSync;
  const readWire = deps.readWire ?? readElectronFuseWire;
  let info: { mtimeMs: number; size: number };
  try {
    info = stat(binaryPath);
  }
  catch {
    fuseCache.delete(binaryPath);
    return 'unknown';
  }
  const cached = fuseCache.get(binaryPath);
  if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size)
    return cached.state;
  const state = parseElectronInspectFuse(readWire(binaryPath));
  fuseCache.set(binaryPath, { mtimeMs: info.mtimeMs, size: info.size, state });
  return state;
}

/** Convenience predicate: true only on positive evidence that the inspect fuse is off. */
export function isElectronInspectArgDisabled(
  binaryPath: string | undefined,
  deps: ElectronFuseInspectDeps = {},
): boolean {
  return inspectElectronInspectFuse(binaryPath, deps) === 'disabled';
}
