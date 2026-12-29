# AGENTS.md

Project context for AI agents working in this repo. Tool-agnostic. `CLAUDE.md` is a symlink to this file — **edit this file only**.

Keep this document to what you need on every turn (what it is, how to run it, how to verify). Implementation detail and war stories live under [`docs/`](docs/) ([`ide-drivers.md`](docs/ide-drivers.md), [`agent-lifecycle.md`](docs/agent-lifecycle.md), [`selfhost.md`](docs/selfhost.md), …). New pitfalls go in the matching topic doc; at most add a one-line pointer here.

## Project

Lifeline: remote-control Grok Build / CodeBuddy on a local machine — watch IDE sessions (and CLI ACP sessions including `cursor-cli`), approve actions, and send tasks from a phone or browser. External name is always **Lifeline** / `lifeline`. Default branch `master`. TypeScript `strict`. Shared wire types come from `@lifeline/protocol` (`packages/protocol`); agent/server `types.ts` files re-export those plus process-local config.

Internal protocol identifiers (`AGENT_TOKEN`, socket event names, …) are not the product name — do not rename them for branding. Web path literals live in exactly one file: `packages/web/src/lib/routes.ts` (`/` landing, `/console` console).

## Architecture

```
browser  --HTTP/WS-->  packages/server  <--outbound WS /agent-io + per-machine token--  packages/agent  --Connect-RPC / Hub API / CDP(loopback)-->  Grok Build / Antigravity / CodeBuddy / VS Code
```

- **server** (`packages/server`): cloud Fastify + socket.io. **No CDP.**
- **agent** (`packages/agent`): on-machine thin client. Grok Build uses local Connect-RPC (`grok-agents`) and Antigravity uses its local HTTPS Hub API; CodeBuddy / CodeBuddy Insiders / VS Code and gated legacy Cursor (`< 3.32.4`, non-Grok-Build `product.json`, inspect fuse strictly `'enabled'`) use loopback CDP where DOM is live state only (status / tabs / approvals / input / queue) — do not scrape the transcript — and disk adapters project the session. One slot per IDE (`grok-build`, `cursor` when legacy-present, `codebuddy`, `codebuddy-insiders`, `vscode`, `antigravity`), plus stdio CLI ACP (`cursor-cli`, `codebuddy-cli`, `codex-cli`).
- **web** (`packages/web`): Vite + React landing + console.
- **cli** (`packages/cli`): the only distribution entry (Unix `install.sh`, Windows `install.ps1`). No VS Code extension. No requirement that Node is preinstalled on the machine.
- **protocol** (`packages/protocol`): shared types, `IDE_KINDS`, and `COMMAND_EVENTS`.

| Concern | Start here |
|---|---|
| Command dispatch | `packages/agent/src/command-router.ts` (`COMMAND_EVENTS` in protocol) |
| Machine register / ownership | `packages/server/src/agent-hub.ts`, `identity-store.ts` |
| Session mirror / ledger | `packages/server/src/session-store.ts` |
| Outbound connection | `packages/agent/src/uplink.ts` |
| IDE adapters | `packages/agent/src/drivers/` (see [`ide-drivers.md`](docs/ide-drivers.md)) |
| Composer attachments | `packages/agent/src/attachments.ts` (write) + `attach-files.ts` (native paste), text contract in `packages/protocol/src/attachments.ts` |
| CLI ACP | `packages/agent/src/drivers/acp/` |
| Shared wire types | `packages/protocol` (`@lifeline/protocol`) |
| Auth exemption | `packages/server/src/public-paths.ts` (only `/public/*`, `/healthz`, `/agent-io`) |
| Browser auth | `packages/server/src/auth/` (matrix in root `.env.example`) |
| CLI | `packages/cli/` (`~/.lifeline/config.json`) |

## How to run / verify

```bash
pnpm install            # workspace source of truth = pnpm-workspace.yaml; do not bring back package-lock.json
pnpm run dev            # Vite :5173; data source is VITE_RELAY_URL (dev default http://127.0.0.1:3000; production uses page origin)
pnpm run dev:server     # this repo's Fastify (CDP needs a separate `pnpm run agent`)
pnpm run agent          # local agent (local API / CDP + disk projection)
npx tsc --noEmit
pnpm lint               # ESLint (@antfu/eslint-config); also the formatter — no prettier
pnpm test
pnpm run build
pnpm run build:cli
pnpm run build:runtime  # agent runtime tarball (server serves it under /public/ to new machines)
pnpm run build:docker   # self-host image (the ship form; see docs/selfhost.md)
```

Minimum verification: `npx tsc --noEmit && pnpm lint && pnpm test`.

Local **Node 22** (`.node-version` / `.nvmrc` / `engines`) — do not switch. Package manager **pnpm@11.2.2**. `allowBuilds.better-sqlite3: true` in `pnpm-workspace.yaml` must stay. Bundled runtime Node is **22.19.0**.

Secrets stay out of the tree: server `.env`, per-machine `~/.lifeline/config.json`. Do not ship a shared `AGENT_TOKEN`. `agentId` = `machine-<uuid>` — do not fall back to a hostname-derived id.

## Do not revert

Read the matching code and topic doc before touching these. Criteria only:

- CDP evaluate timeout `EVALUATE_TIMEOUT_MS = 12000`. Port 9222 must never be on the public internet; the agent talks to it over loopback only. Live DOM is gone when the IDE window is occluded.
- Linux CDP is a **content source only** (`canControlIde()` allows `darwin | win32`). Do not probe `DISPLAY` / `WAYLAND_DISPLAY`. Escape hatch is `LIFELINE_LINUX_CDP=1`, not a code change. Headless local-API slots (`canControlSlot`, `transport: 'hub-api'`, `LOCAL_API_PLATFORMS` = `darwin | win32 | linux`) and stdio CLI ACP (`CLI_PLATFORMS` = `darwin | linux`) are separate non-GUI gates and run on Linux without `LIFELINE_LINUX_CDP=1`, while same-host CDP slots stay read-only (`MachineInfo.readOnlyIdes`).
- SIGTERM (container stop / restart) must have a hard timeout (`Relay.stop` closes `engine` first). Do not re-virtualize the timeline (window indices are segments; see `packages/web/src/lib/timeline-window.ts`). `session-index-reporter` must not fall back to `listSessions()` (heads / `indexSignal` only).
- Windows: approval-shortcut character classes must include `^` (Ctrl glyph). A full `lifeline start` reinstall restarts an IDE that has no debug port — during development, do not do that on CodeBuddy without one. **Running the repo agent directly (`pnpm run agent`) has the same effect**: `cdp-bridge` quits and relaunches the IDE (measured 2026-10-11, CodeBuddy), so no manual agent run on a machine whose IDE is in use.
- One agent per machine: the machine lock (`single-instance.ts`) plus the registration rule (`register-outcome.ts`) plus `agent:superseded` (a displaced process stands down only for a superseder that names itself, `superseded-outcome.ts`). Do not make the server disconnect a displaced socket, do not let a newcomer without an `instanceId` displace a connected current process, and keep `lifelinePidsExcept` recognizing the dev/built entry points on every platform. Never let two machines share one `agentId` — the lock cannot see the other machine (see `docs/agent-lifecycle.md`).
- CDP self-heal must stand down while the IDE updater (ShipIt) is resident, or it resurrects the old `.app` mid-swap and aborts every update (see `docs/ide-drivers.md`).
- Legacy `cursor` (`< 3.32.4`) is strictly gated (`isLegacyCursorPresent()`): non-Grok-Build `product.json` and Electron inspect fuse strictly `'enabled'`; dual-install macOS/Windows relaunch never falls back to `/Applications/Cursor.app` or kills shared `Cursor.exe`; server `pruneOrphanedSlots` also prunes on explicit wire-empty `slots: []` (not omitted or unknown-only arrays). See [`docs/ide-drivers.md`](docs/ide-drivers.md).
- Composer attachments ride **inside** `command:send_message` (base64) — no upload endpoint, no file state on the server. `commandPayloadSchema` is a plain `z.object`, so an old server or agent silently strips `attachments` (text arrives, files vanish): server + agent + web move together. A failed disk write must fail the whole send rather than type a prompt pointing at missing files; native paste must be verified by the composer's attachment-node count growing, never by `preventDefault`; and `preserveComposer` must not be turned back into select-all + retype (that deletes the attachment).

Probes live in `scripts/probes/` (some burn model quota). `temp/` is throwaway.
