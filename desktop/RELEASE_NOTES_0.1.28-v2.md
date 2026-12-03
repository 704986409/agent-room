# Agent Room Desktop 0.1.28-v2

App semver **0.1.28**; pack/tag label **Agent-Room-0.1.28-v2** / `desktop-v0.1.28-v2`.

Source: `dev-grok-0.1.28` (base `dev-grok` @ 6a51511). Not merged to `dev-grok`. Fixes from the Windows field test of 0.1.28-v1. Still observe-only (wake, inject, server, UI unchanged).

- No more brief `unknown` between two recognisable screens (agy redraws, screen clear just before exit): when no rule matches after startup the previous state and marker are kept, and `unknown` is reported only if the miss lasts longer than 3 s (`AGENT_ROOM_SEAT_UNKNOWN_GRACE_MS` to change). PTY exit goes straight to `exited` / `crashed`. A matched approval screen is never affected.
- Codex `turn_done` marker now uses the bottom-most `Worked for …` line on the screen and ignores the previous turn's leftover line (it used to repeat an older `Worked for 56s`).
- Cursor `/model` picker is recognised (idle, `detail=menu`). Cursor `/exit` can open that picker; Ctrl+D exits (code 0).
