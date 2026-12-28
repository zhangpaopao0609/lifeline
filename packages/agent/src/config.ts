import 'dotenv/config';
import type { AgentConfig } from './types.js';
import { resolve } from 'node:path';
import { defaultUploadDir } from './attachments.js';

export function loadConfig(): AgentConfig {
  const dataDir = process.env.DATA_DIR ?? resolve(process.cwd(), 'data');

  return {
    cdpUrl: process.env.CDP_URL ?? 'http://127.0.0.1:9222',
    codebuddyCdpUrl: process.env.CODEBUDDY_CDP_URL ?? 'http://127.0.0.1:9223',
    // Host-level port for the VSCode slot (the process owns the port, not the plugin):
    // 9223 codebuddy / 9225 vscode — 9224 is taken by a WeChat client on
    // real machines, so it is skipped rather than reused.
    vscodeCdpUrl: process.env.VSCODE_CDP_URL ?? 'http://127.0.0.1:9225',
    // Insiders is a separate product with its own port file; it must not share
    // the stable slot's fallback port (9226 is free on real machines).
    codebuddyInsidersCdpUrl: process.env.CODEBUDDY_INSIDERS_CDP_URL ?? 'http://127.0.0.1:9226',
    pollIntervalMs: parseInt(process.env.POLL_INTERVAL_MS ?? '300', 10),
    debounceMs: parseInt(process.env.DEBOUNCE_MS ?? '150', 10),
    logLevel: (process.env.LOG_LEVEL as AgentConfig['logLevel']) ?? 'info',
    windowTitleQualifier: process.env.WINDOW_TITLE_QUALIFIER !== 'false',
    dataDir,
    uploadDir: defaultUploadDir(),
    remoteUrl: process.env.REMOTE_URL ?? '',
    agentToken: process.env.AGENT_TOKEN ?? '',
    agentsWindow: process.env.AGENTS_WINDOW !== '0',
  };
}
