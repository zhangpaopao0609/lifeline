import type { CliConfig } from '../config.js';
import { applyCodeBuddyCdpArgv } from '../cdp-argv-state.js';
import { acceptedCliPath, ensureAgentId, saveCliConfig } from '../config.js';
import { detectServiceInvocation } from '../daemon/service-context.js';
import { log, requireConfig } from '../ui.js';
import { daemonProbe, ensureDaemon } from './daemon.js';

export async function cmdStart(): Promise<void> {
  const argv = process.argv.slice(2);
  // Foreground is not a service respawn: a debug run must refuse while the service is up.
  if (argv.includes('--foreground') || argv.includes('-f')) {
    if (daemonProbe().running) {
      console.error('The background agent is already running. `lifeline stop` must come first.');
      process.exit(1);
    }
    await runAgent();
    return;
  }
  if (detectServiceInvocation(argv)) {
    await runAgent();
    return;
  }
  const outcome = ensureDaemon();
  if (outcome && !outcome.ok)
    process.exit(1);
}

export function cmdRestart(): void {
  const outcome = ensureDaemon({ forceRestart: true });
  if (outcome && !outcome.ok)
    process.exit(1);
}

export async function runAgent(): Promise<void> {
  const config = ensureAgentId(requireConfig());

  try {
    saveCliConfig(applyCodeBuddyCdpArgv(config).config);
  }
  catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    log(`Failed to write remote-debugging-port into argv.json: ${detail}`);
  }

  // The agent reads its settings from the environment (dotenv-style), so map
  // the CLI config onto process.env before importing it. The agent module's
  // top-level main() takes over from here. Provider API keys stay in the
  // 0600 config file; they are not copied into this process env.
  const runtime = agentRuntimeEnv(config);
  Object.assign(process.env, runtime);
  delete process.env.CODEBUDDY_API_KEY;
  delete process.env.CODEBUDDY_INTERNET_ENVIRONMENT;

  await import('../../../agent/src/index.js');
}

/**
 * Env for the agent process. Absolute CLI paths are forwarded.
 * `CODEBUDDY_API_KEY` is never copied, even when the base env or the config has it.
 */
export function agentRuntimeEnv(config: CliConfig, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  env.CDP_URL = config.cdpUrl;
  env.REMOTE_URL = config.serverUrl;
  env.AGENT_TOKEN = config.agentToken;
  env.POLL_INTERVAL_MS = String(config.pollIntervalMs);
  env.DEBOUNCE_MS = String(config.debounceMs);
  if (config.agentId)
    env.AGENT_ID = config.agentId;
  const cursor = acceptedCliPath(config.cursorCliPath);
  const codebuddy = acceptedCliPath(config.codebuddyCliPath);
  if (cursor)
    env.LIFELINE_CURSOR_CLI = cursor;
  else
    delete env.LIFELINE_CURSOR_CLI;
  if (codebuddy)
    env.LIFELINE_CODEBUDDY_CLI = codebuddy;
  else
    delete env.LIFELINE_CODEBUDDY_CLI;
  const codex = acceptedCliPath(config.codexCliPath);
  if (codex)
    env.LIFELINE_CODEX_CLI = codex;
  else
    delete env.LIFELINE_CODEX_CLI;
  delete env.CODEBUDDY_API_KEY;
  delete env.CODEBUDDY_INTERNET_ENVIRONMENT;
  return env;
}
