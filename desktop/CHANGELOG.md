# Changelog

## 0.1.28-v2 (pack)

App semver **0.1.28**; pack/tag label **Agent-Room-0.1.28-v2** / `desktop-v0.1.28-v2`.

- Seat CLI state: keep the previous state across short unmatched screens (grace 3 s, then `unknown`); exit goes straight to `exited`/`crashed`.
- Codex `turn_done` marker uses the latest `Worked for` line, not the previous turn's.
- Cursor `/model` picker recognised (`detail=menu`).

## 0.1.28-v1 (pack)

App semver **0.1.28**; pack/tag label **Agent-Room-0.1.28-v1** / `desktop-v0.1.28-v1`.

- Daemon reads each seat's terminal screen (headless xterm) and logs CLI state: starting / idle / working / awaiting_approval / turn_done / exited / crashed / unknown (+ detail such as workspace_trust).
- Codex via OSC 7501 lifecycle; Cursor CLI and agy via recorded screen rules. No timers.
- Exposed in daemon.log (`[seat-state]`), `/api/status` (`seatStates`) and `/api/terminals` (`cliState`). Observe-only: wake/inject/UI unchanged.

## 0.1.27-v8 (pack)

App semver **0.1.27**; pack/tag label **Agent-Room-0.1.27-v8** / `desktop-v0.1.27-v8`.

- Wake: 2s busy poll (31ccdd4); in-process notify of waiting long-poll (c817bd3); no WebSocket.
- Model sends one short ack (≤15 chars) then one full reply per `@`. Daemon does not ack for the seat.
- Managed rules 3393 → 946 chars; shorter inject and hold hint. Re-host seats to pick up new `AGENTS.md`.

## 0.1.27-v7 (pack)

App semver **0.1.27**; pack/tag label **Agent-Room-0.1.27-v7** / `desktop-v0.1.27-v7`.

- Hosted Gemini (agy): write official `trustedWorkspaces` before spawn so the trust-folder prompt does not block a new seat.
- First-run/wake no longer requires probing `AGENTS.md` with the shell, so the shell/file approval prompts do not appear. Allow list stays narrow (`mcp(agent-room/*)` only).
- Eager `room_listen` / `room_send` / `room_sleep`, and prompts use `mcp_agent-room_room_*` or `call_mcp_tool` with `ServerName=agent-room`.
- Global and seat MCP configs are the same stdio `agent-room` mcp-shim (no seatKey in the file; other global servers kept). One-click default remains `https://ai-room.pupgo.top/mcp`.

## 0.1.27-v6 (pack)

App semver **0.1.27**; pack/tag label **Agent-Room-0.1.27-v6** / `desktop-v0.1.27-v6`.

- Gemini login follows `agy models` (cache on success); mid-login poll is 2s timeout with process-tree kill, then a 1s gap.
- Success closes the login window and kills the login CLI; it does not auto-start hosting.
- Non-login `agy models` probes keep the 12s timeout and also kill the process tree on timeout.


## 0.1.27-v3 (pack)

App semver **0.1.27**; pack/tag label **Agent-Room-0.1.27-v3** / `desktop-v0.1.27-v3`.

- Managed CLI: allow `managed:{}` / empty seatKey — local mcp-shim fills AGENT_ROOM_SEAT_KEY (and blank code/name); do not shell/printenv/functions.exec for env.
- AGENTS「本座位」inlines code/role/MCP alias; first-run trimmed of redundant fluff only.
- API: relax managed.seatKey required/minLength; update hints for HostLocal shim path.
- Also: empty-room msg-count seed (1496f9f) + 0.1.27-v2 HostLocal hygiene.

## 0.1.27-v2 (pack)

App semver **0.1.27**; pack/tag label **Agent-Room-0.1.27-v2** / `desktop-v0.1.27-v2`.

- Cursor HostLocal: seatDir `.cursor/mcp.json` → loopback mcp-shim (Bearer seatKey), not `~/.cursor/mcp.json` → production.
- Rules / first-run: go straight to `room_listen`; forbid printenv/shell/state.md probes; forbid proactive「已上线」.
- API: skip English room_join greeting when `machineId` (HostLocal).
- UI: remove right-rail「连接」; lock HostLocal form while「正在本机启动…」.

## 0.1.27-v1 (pack)

App semver **0.1.27**; pack/tag label **Agent-Room-0.1.27-v1** / `desktop-v0.1.27-v1`.

- Rules: shared `rooms/rules.md` + per-seat `state.md`; wake inject with action cursor.
- Terminal: drop CSI DA (`[?1;2c`) so seat switch no longer garbles Cursor/Codex input.
- CLI login (Windows): empty prompt not spliced into argv (fixes agy `unexpected argument ""`); login logs via `seatLogPath`.
- UI: right-rail terminal lazy-mounts on first 终端 visit to avoid startup page flash.


## 0.1.26-v9 (pack)

Same app semver **0.1.26**; pack/tag label **Agent-Room-0.1.26-v9** / `desktop-v0.1.26-v9`.

- Cursor HostLocal: expand `%SCRIPT_DIR%` in seat-launch so PowerShell keeps `-File …\cursor-agent.ps1` (no flash-exit `-196608`).
- Terminal rail: surface PTY exit code + short log tail on process exit.
- HostLocal: 「请先登录」opens embedded login PTY modal; on success auto-continues host.
- Wake: HTTP long-poll hold ~30s with detailed logs; short-poll/backoff fallback after failures.

## 0.1.26-v8 (pack)

Same app semver **0.1.26**; pack/tag label **Agent-Room-0.1.26-v8** / `desktop-v0.1.26-v8`.

- MCP: managed Quiet returns `listenStatus=sleep`; tool/server copy carve out managed sleep (no endless re-listen).
- Daemon: catch wake progress/lock/persist rejections; process-level unhandledRejection/uncaughtException safety net (TimeoutError no longer kills background).
- Web: full-page gray frosted offline overlay — instant on offline / failed fetch; clears after health probe succeeds.


## 0.1.26-v7 (pack)

Same app semver **0.1.26**; pack/tag label **Agent-Room-0.1.26-v7** / `desktop-v0.1.26-v7`.

- Wake: CREATE_EVENT uses Redis TTL (not PTTL) so @ pending events survive Upstash ACL.
- Pop-out: External URL + deferred WebView create (hotpopout2) — no black window.
- HostLocal Codex: unwrap WindowsApps codex.cmd → real exe/node (no launcher_unavailable).
- Terminal: rail reconnect after wake resume; strip OSC in pop-out; skip no-op resize so listen is not interrupted.

## 0.1.26-v6 (pack)

Same app semver **0.1.26**; pack/tag label **Agent-Room-0.1.26-v6** / `desktop-v0.1.26-v6`.

- Daemon: PTY resize/write after exit is no-op; WS handler never crashes process (Windows ConPTY race).
- Terminal: disconnect socket before 「关闭」 stop; filter xterm OSC 10/11/12 color reports from stdin.
- Codex managed: approve + URL override for `agent-room` / `airoom-e2e` / `airoom` via `-c` only.

## 0.1.26-v5 (pack)

Same app semver **0.1.26**; pack/tag label **Agent-Room-0.1.26-v5** / `desktop-v0.1.26-v5`.

- HostLocal: window-level CLI/model/auth cache + room-mount prefetch (less/no loading flash).
- Wake: skip resume grace when seat has no `wakeRunId` after `room_sleep`; Windows `taskkill /T`.
- Terminal: remove unused「断开」button.
- Cursor shim: expand `%SystemRoot%` so seat-launch does not spawn `-NoProfile`.
- Auth precheck for installed CLIs; Host gray +「请先登录」when logged out.
- Failed host: unregister + leave rollback (no ghost seat / premature Hi).

## 0.1.26-v4 (pack)

Same app semver **0.1.26**; pack/tag label **Agent-Room-0.1.26-v4** / `desktop-v0.1.26-v4`.

- HostLocal: process-cache CLI detect + models; `/api/status` no longer serial-detects on every open.
- Boot background warm-up; 60s stale background refresh; whoami on status capped at 2s.
- CLI install success writes detect cache immediately.

## 0.1.26-v1 (pack)

Same app semver **0.1.26**; pack/tag label **Agent-Room-0.1.26-v1** / `desktop-v0.1.26-v1`.

- Windows ConPTY embed: Cursor/Codex managed MCP argv + approve flags preserved (listen/wake).
- Shared WebView2 Environment for settings/pop-outs (Plan A black-screen fix).
- Tray quit without deferred cmd flash; HostLocal busy spinner/disable; CLI install live log pop-out.
- Extra wake/listen/leave logs (API + daemon). Listen WAITING_ACK hold and close/leave hardenings from tip.

## 0.1.26

- 弹出终端：`data:` 启动层 + 每座位独立 WebView 配置目录，避免黑屏/串配置。Pop-out boots from data URL with per-seat WebView profiles.
- 房间 `@` Cursor：超过 grace 后 stop+resume，把唤醒提示真正打进 CLI。Wake re-resumes Cursor after grace when ACK never arrives.
- 「关闭」立刻清右栏 tab，并从房间 `room_leave` / 踢座。Close clears the rail tab and kicks the seat.
- 托盘退出：Windows 用静默 `ping` 延迟，不再闪 cmd。Silent tray quit watchdog on Windows.
- 托管模型：启动后异步拉各 CLI 列表，进程内缓存。Async live model lists for HostLocal.
- NSIS 升级前强制结束 Agent Room / 安装目录内进程（含 daemon/`conpty`），降低 `conpty.node` 被锁导致升级失败。NSIS preinstall/preuninstall kills shell + install-dir locks.

## 0.1.25

- 终端「展开」后切到「任务」会收回宽栏，不再占满右侧。Leaving 终端 for 任务 clears terminal expand.
- 托盘「退出」先摘掉托盘图标并杀掉 daemon/座位进程，再 `app.exit`；卡住时进程内 watchdog + Windows 延时 `taskkill /F /T` 强制结束，避免任务栏/托盘僵尸图标。Tray Quit removes the icon, kills the daemon tree, then hard-exits if needed.

## 0.1.24

- 弹出终端黑屏：所有 `terminal-*` 与设置页共用 `local-control` WebView 配置目录；先画启动层再加载 xterm。Pop-out shares local-control profile and paints boot chrome early.
- 弹出窗口 X 关不掉：同步 `force_close_terminal` + destroy 事件窗口句柄。Pop-out X force-closes synchronously.

## 0.1.23

- 弹出终端不再依赖 jsDelivr，每个窗口使用独立 WebView 目录，关闭按钮会强制销毁窗口并停靠回房间。Pop-out loads xterm from the daemon, uses its own WebView profile, and force-closes back to the dock.
- 托盘「退出」不再被主窗口隐藏取消；会结束 daemon 进程树和座位 CLI。Tray Quit is no longer cancelled by hide-on-close and kills the daemon tree plus seat CLIs.
- 展开/收回后重新 fit 内嵌终端并通知 PTY 换行。Expand and collapse refit the docked terminal.
- 「关闭」结束托管进程且不会自动再拉起；「断开」仍只取消查看。Stop ends the managed process; Disconnect still only detaches.

## 0.1.22

- 「本机托管」对话框：选角色、写职业设定、选 CLI 与模型后再托管。HostLocal dialog: role, profile, CLI, and model before hosting.
- 一键托管后座位已进房；禁止再调 `room_join`、不再索要邀请码。firstRun forbids room_join / invite re-ask.
- 内嵌终端 Ctrl+V / Cmd+V 经 daemon 读系统剪贴板再写入（Linux xclip `CLIPBOARD` + Windows Get-Clipboard）。Docked Ctrl+V via daemon OS clipboard (`/api/desktop/clipboard`).

## 0.1.21

- 「本机托管」改为与「+」相同的对话框：选角色、写职业设定、选 CLI 与模型后再托管，不再默认 Codex。Host-local dialog: role, profile, CLI, and model before hosting (no default Codex).
- 一键托管后后台已用邀请码进房；座位 Agent 禁止再调 `room_join`、不再向用户索要邀请码。Hosted seat is already joined — no invite re-ask / no second `room_join`.
- 内嵌终端 Ctrl+V / Cmd+V 粘贴剪贴板文字；有文本时不再当成贴图。Docked terminal pastes clipboard text on Ctrl/Cmd+V.

## 0.1.20

- 房间右栏「任务 | 终端」内嵌托管终端；座位托管后不再自动弹出独立窗口。Embedded managed terminal on the room right rail; no auto pop-out after hosting.
- 成员列表上的终端图标可以点击，切换到对应座位的终端（修复文案盖住按钮、点不到）。Member-list terminal glyph switches the docked seat.
- 多个座位来回切换时丢弃过期 WebSocket 帧，避免上一个座位的输出残留、串台。Stale PTY frames are dropped on seat switch.
- Daemon 附着终端时回放约 256KiB 的 PTY scrollback，休眠座位（例如 Cursor）重新打开不再是空白。Attach replays about 256KiB of PTY scrollback.
- 本机设置页和弹出终端可以接管已经在跑的 daemon（读取 `control.json`）。Settings and pop-out can adopt a live daemon.
- 安装包里的 daemon-dist / AppImage 只打进当前主机 glibc 版 `node-pty`，避免 `pty_unavailable`，也避免 linuxdeploy 去扫 musl 预编译库。Host glibc `node-pty` only.

## 0.1.19

- 把 `@homebridge/node-pty-prebuilt-multiarch` 打进 daemon-dist，打包后的托管终端不再依赖手工软链。
