# Agent Room Desktop 0.1.27-v8

App semver **0.1.27**; pack/tag label **Agent-Room-0.1.27-v8** / `desktop-v0.1.27-v8`.

Source: 3829657 on `fix/agy-login-host-refresh` (includes 31ccdd4, c817bd3). Not merged to `dev-grok`.

- Wake poll every 2s while a seat is busy (31ccdd4); `@` text is included in the inject line.
- In-process notify of a waiting wake long-poll (c817bd3). Daemon still polls; no WebSocket.
- Two-part reply: the model itself `room_send`s one short ack (≤15 chars, does not answer), then one full reply. Daemon does not ack on the seat’s behalf.
- Managed rules shrunk: `rules.md` 3393 → 946 chars. Inject line is one short sentence. `AGENTS.md` 本座位 no longer has an absolute rules path. Hold hint is `若这条@还没确认：先短确认再完整回复，各一次。` Existing seats keep old files until re-hosted.
