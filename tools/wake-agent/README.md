# wake-agent (local thin-shell wake daemon)

Linux Node daemon for Desktop wake. Outbound `POST /api/wake` only; this process does not listen on a public port.

```
AGENT_ROOM_DEVICE_TOKEN=... node --experimental-strip-types src/index.ts serve \
  --state ~/.local/state/agent-room/wake.json --server http://127.0.0.1:8787
```

- Registers seats, polls, claims, renews, and reports progress. It never sends `succeeded`.
- Interactive CLI adapters (codex / cursor-agent / agy) open a visible terminal; see design §2.4 and appendix B.1.
- State file mode `0600`. It stores session id and pid, never seatKey or the device token.
- One file lock per seat. A second process refuses the seat until the lock is released.

Not an npm workspace. Tests run via `npm run test:api`. Do not point `--server` at production unless you intend to wake real seats.

## Seat config isolation

Each seat gets a private CLI config home, regenerated from a deterministic template on every start and resume. The directory is `0700` (files `0600`). On Windows the daemon runs `icacls <dir> /inheritance:r /grant:r <USERDOMAIN>\<USERNAME>:(OI)(CI)F *S-1-5-18:(OI)(CI)F` (SYSTEM). ACL failures are logged and do not stop the spawn. A same-OS user can still read these directories; a low-privilege account is a later phase.

Default root (override with the daemon `seatConfigRoot` option in tests):

- Windows: `%LOCALAPPDATA%\agent-room\seats\<seatId>\`
- macOS: `~/Library/Application Support/agent-room/seats/<seatId>/`
- Linux: `${XDG_STATE_HOME:-~/.local/state}/agent-room/seats/<seatId>/`

If a managed file's sha256 differs from the template, it is overwritten and the seat posts a `room_send` status line. Files the CLI creates itself (caches, sessions) are left alone.

### cursor-agent

- Env: `CURSOR_CONFIG_DIR` and `CURSOR_DATA_DIR` both point at `<seat>/cursor`. Config (`cli-config.json`, `mcp.json`) follows `CURSOR_CONFIG_DIR`. Trust markers live under `CURSOR_DATA_DIR/projects/<slug>/.workspace-trusted`. The bundle's parent-trust walk reads that same projects directory, so a global `~/.cursor/projects/.../.workspace-trusted` is not consulted once `CURSOR_DATA_DIR` is set. Do not set `XDG_CONFIG_HOME` or `APPDATA` for Cursor.
- Auth default: `shared`. Login stays at Windows `%APPDATA%\Cursor\auth.json`, macOS `~/.cursor/auth.json`, Linux `${XDG_CONFIG_HOME:-~/.config}/cursor/auth.json`, which is outside `CURSOR_CONFIG_DIR`. Nothing is copied. `env` passes `CURSOR_API_KEY` from credstore key `agent-api-key:cursor-agent`.
- Template allow list is `Mcp(<alias>:*)` plus any extra room allow entries. `deny` is `[]`. There is no `approvalMode: unrestricted`. Sandbox is `enabled` with `readBoundary: workspace`.
- Limitation: the CLI still loads user MCP from `homedir()/.cursor/mcp.json` (hardcoded; not `CURSOR_CONFIG_DIR`) and merges it with the seat project `.cursor/mcp.json` (same server name is replaced). Moving that path would mean changing `HOME`, which also moves auth. Not done.

### codex

- Env: `CODEX_HOME=<seat>/codex`. `config.toml` has only `[mcp_servers.<alias>]` (`url` = loopback shim, `bearer_token_env_var = "AGENT_ROOM_SEAT_KEY"`, `default_tools_approval_mode = "approve"`) and `[projects."<seatDir>"] trust_level = "trusted"`. No `danger-full-access`, no `never` approval, no hooks (hooks are only for the global `/api/mcp/install` path).
- Codex 0.162 accepts `CODEX_API_KEY`, `OPENAI_API_KEY`, and `CODEX_ACCESS_TOKEN` as auth env vars (`codex login --with-api-key` documents `OPENAI_API_KEY`). `env` mode sets both `CODEX_API_KEY` and `OPENAI_API_KEY` to the credstore value.
- Auth default: `copy`. Only `~/.codex/auth.json` is copied to `$CODEX_HOME/auth.json` (mode `0600`), and only when the source hash changes. A missing source logs `auth_source_missing` and the spawn continues.

### agy

- `--settings <seat>/agy/settings.json` (session-only, never saved). That file trusts only the seat workdir and allows only `mcp(<alias>/*)`. Workspace MCP stays in `<seatDir>/.agents/mcp_config.json`. The daemon does not call `ensureAgyTrustedWorkspace`, `ensureAgyMcpAllow`, or `ensureAgyStdioMcp` on seat start, and it does not rewrite `~/.gemini`.
- Auth default: `shared` while `isolateHome` is off (the process still uses the normal `~/.gemini/antigravity-cli` token). `env` mode passes `GEMINI_API_KEY`.
- `isolateHome` (per-adapter setting, default **off**): sets `HOME` and `USERPROFILE` to `<seat>/agy-home`, and on Windows also `APPDATA` and `LOCALAPPDATA` to that same directory. Auth mode then defaults to `copy` of `agyTokenPath` (`<home>/.gemini/antigravity-cli/antigravity-oauth-token`). Side effects: git, ssh, npm, and shell profile lookup all follow the new home. Global MCP may still load when `isolateHome` is off; confirming that on a Muse VPS is still required. Leave it off until that check.

Per-adapter `authMode` (`shared` | `copy` | `env`) and `isolateHome` are stored on daemon state `agents`. API keys are only `agent-api-key:<adapterId>` in the credential store. The settings page can edit both. Values are registered with the secret redactor and are not written to logs or the status file.
