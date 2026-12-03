# Agent Room Desktop 0.1.28-v1

App semver **0.1.28**; pack/tag label **Agent-Room-0.1.28-v1** / `desktop-v0.1.28-v1`.

Source: `dev-grok-0.1.28` (base `dev-grok` @ 6a51511, which already contains 0.1.27-v7 and v8). Not merged to `dev-grok`.

Item 1 of the seat-state work: the local daemon now reads each managed seat's terminal screen and logs what the CLI is doing. Observe-only — wake inject, Enter handling, server reporting and UI are unchanged.

- Headless terminal (`@xterm/headless`, bundled into the daemon) per embedded seat PTY; classification uses the current emulated screen plus window title, not the raw byte stream.
- States: `starting | idle | working | awaiting_approval | turn_done | exited | crashed | unknown`, with `since`, matched marker and optional `detail` (`workspace_trust`, `login`, `update_prompt`, `permission`).
- Codex: uses its own OSC 7501 lifecycle (`working/blocked/done/idle`) when present; screen rules as fallback. Cursor CLI and Antigravity (agy): data-driven screen rules recorded from real sessions.
- A state lasts until a later screen says otherwise — no timers, no chunk debounce.
- Daemon log: `[seat-state] seatId=… adapter=… state=… prev=… since=… marker=…` on each change. Local API: `GET /api/status` → `seatStates`; `GET /api/terminals` and `/api/terminals/<seatId>` → `cliState`.
