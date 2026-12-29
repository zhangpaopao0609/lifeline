# Changelog

**English** | [简体中文](./CHANGELOG.zh-CN.md)

## [0.8.2] - 2026-12-29

### Features

- Native Linux Grok Build support: Linux machines (such as Remote-SSH devservers running `~/.grok/agent-host-daemon`) now automatically discover, connect, and control the `Grok Build` slot (and other headless local-API slots) without setting `LIFELINE_LINUX_CDP=1`, while same-host CDP slots (`CodeBuddy`, `CodeBuddy Insiders`, `VS Code`) remain strictly read-only content sources with zero CDP port probing or reconnect noise.
- The console now supports mixed live and read-only IDE slots on the same Linux host: live slots stay in the main machine list with full send/stop/approval controls, read-only slots show a read-only indicator with composer controls, model/mode pickers, and `⌘K` write actions disabled, and switching between live and read-only slots on the same host syncs session bodies cleanly.

### Bug Fixes

- `lifeline status` on Linux now probes and displays the local `Grok Build` daemon status without requiring `LIFELINE_LINUX_CDP=1`.

## [0.8.1] - 2026-12-29

### Features

- Restored the `Cursor` desktop slot exclusively for controllable legacy Cursor (`< 3.32.4`) installations — gated on `canControlIde()`, an installed `Cursor.app` / `Cursor.exe` whose `product.json` is not Grok Build, and Electron's `EnableNodeCliInspectArguments` fuse strictly set to `'enabled'`. Machines on Grok Build, Cursor `3.32.4–3.34.x`, residual `state.vscdb` files, or Linux never display the slot, never probe Cursor CDP, and never write `~/.cursor/argv.json` (Grok Build remains the first slot, and the outdated Cursor 3.32.4 CDP notice stays removed).

### Bug Fixes

- Hardened dual-install `Cursor.app` / `Cursor.exe` coexistence so macOS detection, quit, relaunch, and fuse checks ignore in-place upgraded Grok Build bundles (and never fall back to launching `/Applications/Cursor.app` if legacy Cursor exits mid-relaunch), while Windows rejects Grok Build `product.json` candidates (continuing into registry lookup) and refuses unfiltered `taskkill /IM Cursor.exe` when Grok Build `Cursor.exe` coexists.
- Server slot pruning now treats an explicit wire-empty `slots: []` from an upgraded agent as authoritative, clearing stale `cursor` rows automatically when a Cursor-only machine upgrades to `3.32.4–3.34.x` while keeping omitted `slots` and all-unknown future `slots` non-pruning.

## [0.8.0] - 2026-12-28

### Features

- Removed the legacy Cursor desktop CDP driver and `Cursor` slot (Cursor desktop now auto-upgrades in place to Grok Build): Grok Build moves to the primary slot in the console, and `lifeline uninstall` retains legacy `~/.cursor/argv.json` cleanup (`cursor-cli` ACP, CodeBuddy, CodeBuddy Insiders, VS Code, and Antigravity Hub are unaffected).

### Bug Fixes

- Grok Build now reads live desktop model preferences (`molten/prefs.json`) and reconciles desktop-switched models, auto-generates titles on the first send for untitled sessions, and aligns the untitled placeholder to "新建智能体".
- Grok Build installation detection now recognizes in-place upgraded `Cursor.app` / `Cursor.exe` bundles carrying Grok Build's `product.json`, and `lifeline update --force` reliably restarts the running background daemon.
- Antigravity Hub now supports Hub 2.43+ loopback HTTP endpoints and empty proto3 step responses.
- Un-upgraded legacy agents can still reconnect safely during rolling upgrades; retired `cursor` metadata, events, and historical SQLite rows are safely ignored and pruned once upgraded.

## [0.7.0] - 2026-12-22

### Features

- Grok Build desktop is its own slot on macOS and Windows: browse sessions grouped by workspace, start new chats inside a project, stream replies and tool calls live, queue follow-up prompts, switch Agent / Plan / Ask / Debug modes, pick models and parameters from a two-level selector, approve shell / mode-switch / web actions, answer multi-question prompts, and stop runs over the local daemon without CDP or restarting the app.
- Machine rows in the sidebar can now be collapsed and expanded (keeping an approval indicator badge while collapsed), with collapsed state saved on the server and synced across devices.

### Bug Fixes

- Antigravity Hub now surfaces running background subagents on session tabs and in the timeline.
- Switching Local Permissions in Antigravity Hub now writes the concrete preset reliably instead of leaving the previous setting active.

## [0.6.1] - 2026-12-07

### Features

- Antigravity Hub sessions now let you pick the model and thinking effort from a grouped selector in the composer, and switch Local Permissions between Request Review, Default, Auto, and Turbo (with `From settings` badge, one-click reset to global settings, and confirmation before enabling Turbo).
- Antigravity Hub sessions are grouped by project in the sidebar, and clicking `+` on a project group starts a new session directly inside that project.
- Follow-up prompts sent while an Antigravity Hub session is running now appear in the composer queue instead of duplicating on the timeline.
- Antigravity Hub questionnaires now support freeform text replies and per-question skipping.
- Long Antigravity Hub sessions open with the most recent 200 steps first and backfill earlier history on demand when you scroll up, keeping the tail readable even when full history exceeds the 64 MiB response cap.

### Bug Fixes

- Antigravity Hub automatically recovers from a one-time self-signed TLS certificate rotation across concurrent requests instead of getting stuck offline.
- Antigravity Hub sidebar projects filter out internal subagent conversations and paginate older root conversations cleanly, while hiding internal tool noise from the timeline.
- Composer pickers on Antigravity Hub now show only controls backed by real capability data instead of placeholder `agent` / `Auto` buttons.

## [0.6.0] - 2026-12-05

### Features

- Antigravity Hub is its own slot: watch sessions, send prompts, stop a run, answer multi-question and multi-select questionnaires in one submit, and allow or deny approvals over the Hub's local HTTPS API. No CDP port, no `argv.json` edit, and no quit-and-reopen.

## [0.5.2] - 2026-11-18

### Features

- A light theme, switchable next to the menu.
- Machine rows can be reordered by dragging; the order is saved on the server and synced across devices.
- The VS Code plugin host is now its own slot: a machine can run the CodeBuddy IDE and the VS Code plugin at the same time, each with its own sessions, and the console only shows the slots a machine actually has.
- CodeBuddy Insiders is its own slot: it can run beside the stable CodeBuddy build, and each channel shows its own history (including the 1.122 JSONL history).

### Bug Fixes

- The first message of a Cursor draft appears right away instead of after a reopen.
- A CodeBuddy or VS Code opened by hand now keeps its debug port — the port is written to the file the app actually reads, as a string, so lifeline no longer quits and reopens the editor to attach.
- On Windows, self-heal no longer mistakes the CodeBuddy CLI for the IDE and kills a running CLI session.
- VS Code plugin host: sessions from windows beyond the first now show up, and window polling follows the live port instead of a stale one.
- Sending into the composer no longer misreports failure when the plugin clears the input asynchronously, and an over-budget send is not retried.
- Sessions no longer lose rows when the index lands before the message bodies; missing bodies from a full projection are backfilled on a later tick.
- New CodeBuddy Insiders sessions appear in the session list immediately.

## [0.5.1] - 2026-11-06

### Features

- On Linux, start a command-line session from the console. Cursor, CodeBuddy, and Codex run there; the graphical IDE stays read-only.
- A Linux machine is listed with the others. An IDE row that only has saved sessions is marked read-only, and Agent CLI is its own row you can use.

## [0.5.0] - 2026-11-06

### Features

- On a Mac, start a Codex session from the console, beside the Cursor and CodeBuddy command-line sessions.
- Choose the model and thinking level. Command and file-change approvals use the same approval bar.
- Opening a session again shows the recent conversation.
- Scroll up away from the latest message and a "Back to bottom" button appears — no need to flick all the way down. It still turns into "N new messages" when messages arrive while you are reading history.
- It shows up past a real distance from the bottom and only hides once you are back at the tail, so nudging near the bottom does not make it flicker. Reopening a session at an old reading position shows it too.

### Bug Fixes

- A command installed as a Node shim outside its Node directory still starts. The agent finds that install's `node` instead of expecting it on the background PATH.
- Reading the model list no longer leaves an empty Codex thread behind.
- A Codex request Lifeline cannot finish says so on the page, without copying the provider's own error text.

## [0.4.0] - 2026-11-05

### Features

- CodeBuddy also connects to the plugin inside VS Code now. Same slot: the plugin shows as "CodeBuddy · VS Code plugin", the standalone IDE still shows just "CodeBuddy".
- Sessions from the plugin and from the standalone IDE appear in the same session list.

### Bug Fixes

- On Windows with only the plugin installed, the automatic restart stalled on "did not quit" and never reopened. It now quits and reopens only the program that actually needs it.
- On a machine with both installed, a VS Code you start yourself also carries the debug port now, so it stops being closed and reopened every time.
- A leftover port file from a program that did not exit cleanly no longer hides the live one behind it.
- macOS no longer relies on `pgrep` alone to decide whether the app is running, which stops it from restarting the wrong app.
- The disconnected hint follows the host: in plugin mode it says VS Code reads `argv.json`, so quitting and reopening it by hand works too.

## [0.3.0] - 2026-11-03

### Features

- Send files from the web console to the IDE. The composer has a paperclip button, chips show each file's name and size, and a message can be files only.
- A message bubble shows those files as chips. An absolute path is shown as the file name, including on a phone.
- Files are written on the machine and handed to the IDE. If the handoff fails, the message falls back to the file path as text.

### Bug Fixes

- A file that is too large, or too many files, shows a toast instead of being dropped silently.
- When saving an attachment fails, the error names the step and the path.

## [0.2.4] - 2026-11-03

### Bug Fixes

- Starting a session from another window no longer drops the placeholder row a moment later. Whether it stays depends only on the target window's tab.

## [0.2.3] - 2026-11-03

### Features

- Tapping + to start a session shows a placeholder row immediately, and it stays until a new tab appears after that tap.

## [0.2.2] - 2026-10-31

### Bug Fixes

- After you send a message, the extra bubble is removed once the real message is on disk.

## [0.2.1] - 2026-10-31

### Bug Fixes

- On a newer Cursor, opening a session no longer shows an empty transcript. The message list is read from the chunked headers Cursor writes for that chat.

## [0.2.0] - 2026-10-30

### Features

- Command-line sessions are part of the stable release.

## [0.1.91] - 2026-10-30

### Features

- A command-line session can be resumed and closed, and the timeline follows the turn happening in the terminal.
- The model and thinking level you pick on the web are remembered on the machine, and copying to the terminal or resuming uses that same choice.
- A CodeBuddy turn already finished in the terminal is appended to the timeline. Closing a session removes it from the list at once, and the green dot stays on only while a session is open.
- The machine's model list is remembered, so reopening the page does not wait for it again. Cursor is selected by the model in that list, including effort and speed. A session that does not match the terminal no longer offers copy.

### Bug Fixes

- The dropdowns in the new-session dialog share one menu.

## [0.1.90] - 2026-10-28

### Features

- Start a command-line session from the console, from its own entry and a new-session dialog that takes a working directory.
- Approve or reject command-line actions from the console.
- See the models and thinking level available to the current account.
- Command-line replies show thinking, and messages that share an id fold into one.

### Bug Fixes

- A missing full transcript is retried once, and an older full copy is not written back over the message.
- A failed prompt no longer marks a command-line session that is still running as crashed.
- Setup saves the CodeBuddy command-line credential. A bad credential is reported separately from the command-line tool being missing.

## [0.1.89] - 2026-10-21

### Features

- On the desktop sidebar, the workspace group that holds the current session expands on its own.

### Bug Fixes

- A CodeBuddy compaction turn's prompt envelope is no longer drawn as a human message.
