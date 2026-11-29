# Agent Room Desktop 0.1.27-v7

App semver **0.1.27**; pack/tag label **Agent-Room-0.1.27-v7** / `desktop-v0.1.27-v7`.

- Hosted Gemini (agy) no longer stalls on "Do you trust this folder?": before spawn, the daemon writes this seat's cwd into official `trustedWorkspaces` in `~/.gemini/antigravity-cli/settings.json`.
- First-run and wake prompts no longer tell the model to open or probe `AGENTS.md` with the shell, so the "Run this command?" / file-access prompts for `Get-Location` and `Test-Path AGENTS.md` do not appear. Shell permissions are not broadened; only `mcp(agent-room/*)` is added to the allow list.
- Room tools are called again: `room_listen` / `room_send` / `room_sleep` are marked eager, and prompts use the native names `mcp_agent-room_room_listen` (and `room_send` / `room_sleep`) or `call_mcp_tool` with `ServerName=agent-room`.
- The user-global and seat-workspace MCP configs are the same `agent-room` entry: a stdio mcp-shim (`node` + `agent-room-daemon.mjs mcp-shim`, `timeoutSeconds: 600`). The file does not contain a seatKey; hosted identity comes from the process environment. Other global MCP servers are kept. An empty global `mcp_config.json` is filled; corrupt non-empty JSON is left alone. The one-click default address remains `https://ai-room.pupgo.top/mcp`.
