import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CLI_SCREEN_RULES,
  ScreenStateTracker,
  formatSeatStateLog,
  setSeatStateLogger,
  type CliScreenState,
  type ScreenSnapshot,
} from './src/cliScreenState.js';

const fixtures = join(dirname(fileURLToPath(import.meta.url)), 'fixtures/cli-screens');

afterEach(() => {
  setSeatStateLogger(undefined);
  vi.useRealTimers();
});

function tracker(adapterId: string, cols = 100, rows = 30): ScreenStateTracker {
  return new ScreenStateTracker({ adapterId, cols, rows, coalesceMs: 1e9 });
}

async function show(term: ScreenStateTracker, chunk: string): Promise<void> {
  await term.feed(chunk);
  term.flush();
}

interface ReplayEvent {
  ms: number;
  time: string;
  chunk?: string;
  exit?: number;
}

function parseFixture(name: string): ReplayEvent[] {
  const events: ReplayEvent[] = [];
  for (const line of readFileSync(join(fixtures, name), 'utf8').split('\n')) {
    if (!line) continue;
    if (line.startsWith('#')) {
      const exit = /exit code=(-?\d+)/.exec(line) || /^# exit\s+(-?\d+)/.exec(line);
      if (exit) {
        const stamp = line.match(/\d{4}-\d{2}-\d{2}T[\d:.+-]+/);
        const ms = stamp ? Date.parse(stamp[0]) : (events.at(-1)?.ms ?? 0);
        events.push({ ms, time: stamp?.[0] ?? 'exit', exit: Number(exit[1]) });
      }
      continue;
    }
    const tab = line.indexOf('\t');
    if (tab < 0) continue;
    const time = line.slice(0, tab);
    events.push({ ms: Date.parse(time), time, chunk: JSON.parse(line.slice(tab + 1)) as string });
  }
  return events;
}

interface Sample {
  ms: number;
  state: CliScreenState;
  detail?: string;
  marker?: string;
  markerText?: string;
}

async function replay(name: string, adapterId: string, cols: number, rows: number) {
  const term = tracker(adapterId, cols, rows);
  const samples: Sample[] = [];
  let due: number | null = null;
  const note = (ms: number) => {
    const snap = term.snapshot();
    samples.push({
      ms,
      state: snap.state,
      detail: snap.detail,
      marker: snap.marker?.id,
      markerText: snap.marker?.text,
    });
  };
  for (const ev of parseFixture(name)) {
    if (due !== null && ev.ms >= due) {
      term.flush();
      note(due);
      due = null;
    }
    if (ev.exit !== undefined) {
      term.flush();
      note(ev.ms);
      term.exit(ev.exit);
      note(ev.ms);
      break;
    }
    await term.feed(ev.chunk ?? '');
    if (due === null) due = ev.ms + 50;
  }
  if (due !== null) {
    term.flush();
    note(due);
  }
  const seq: CliScreenState[] = ['starting'];
  for (const sample of samples) {
    if (seq[seq.length - 1] !== sample.state) seq.push(sample.state);
  }
  return { term, samples, seq };
}

function collapsed(seq: CliScreenState[]): CliScreenState[] {
  return seq.filter((state, index) => index === 0 || state !== seq[index - 1]);
}

describe('synthetic screens', () => {
  it('classifies codex approval from the OSC title and keeps it with no further chunks', async () => {
    vi.useFakeTimers();
    const term = new ScreenStateTracker({ adapterId: 'codex', cols: 80, rows: 24 });
    const pending = term.feed('\x1b]0;[ ! ] Action Required | Codex\x07');
    await vi.advanceTimersByTimeAsync(20);
    await pending;
    await vi.advanceTimersByTimeAsync(50);
    expect(term.snapshot().state).toBe('awaiting_approval');
    expect(term.snapshot().title).toMatch(/Action Required/);
    const since = term.snapshot().since;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(term.snapshot().state).toBe('awaiting_approval');
    expect(term.snapshot().since).toBe(since);
  });

  it('accepts OSC 2 titles and the ST terminator', async () => {
    const term = tracker('codex', 80, 24);
    await show(term, '\x1b]2;[ ! ] Action Required | x\x1b\\');
    expect(term.snapshot().state).toBe('awaiting_approval');
  });

  it('joins a marker split across chunks and SGR', async () => {
    const term = tracker('codex', 80, 24);
    await term.feed('Wor');
    term.flush();
    expect(term.snapshot().state).toBe('starting');
    await show(term, '\x1b[1mking (3s • esc to interrupt)\x1b[0m\r\n');
    expect(term.snapshot().state).toBe('working');
    expect(term.snapshot().marker?.text).toMatch(/Working \(3/);
    expect((term.snapshot().marker?.text.length ?? 0)).toBeLessThanOrEqual(80);
  });

  it('drops a Working line overwritten by a cursor-addressed redraw', async () => {
    const term = tracker('codex', 80, 24);
    await show(term, 'Working (3s • esc to interrupt)\r\n? for shortcuts\r\n');
    expect(term.snapshot().state).toBe('working');
    await show(term, '\x1b[1;1H\x1b[2KAsk Codex to do anything');
    expect(term.snapshot().state).toBe('turn_done');
    expect(term.snapshot().marker?.text ?? '').not.toMatch(/Working \(/);
  });

  it('uses the visible buffer after a full clear and an alternate screen', async () => {
    const term = tracker('codex', 80, 24);
    await show(term, 'Working (9s • esc to interrupt)\r\n');
    expect(term.snapshot().state).toBe('working');
    await show(term, '\x1b[2J\x1b[H\x1b[?1049hAsk Codex to do anything\r\n? for shortcuts\r\n');
    expect(term.snapshot().state).toBe('turn_done');
  });

  it('reports turn_done only after work, then idle when nothing has run', async () => {
    const fresh = tracker('codex', 80, 24);
    await show(fresh, 'Ask Codex to do anything\r\n? for shortcuts\r\n');
    expect(fresh.snapshot().state).toBe('idle');

    const term = tracker('codex', 80, 24);
    await show(term, 'Working (1s • esc to interrupt)\r\n');
    expect(term.snapshot().state).toBe('working');
    await show(term, '\x1b[2J\x1b[HAsk Codex to do anything\r\nWorked for 12s\r\n? for shortcuts\r\n');
    expect(term.snapshot().state).toBe('turn_done');
    expect(term.snapshot().marker?.text).toContain('Worked for 12s');
    await show(term, '\x1b[2J\x1b[HAsk Codex to do anything\r\n? for shortcuts\r\n');
    expect(term.snapshot().state).toBe('turn_done');
  });

  it('exits 0 as exited and 1 as crashed, then ignores later input', async () => {
    const ok = tracker('codex', 80, 24);
    await show(ok, 'Ask Codex to do anything\r\n');
    ok.exit(0);
    expect(ok.snapshot()).toMatchObject({ state: 'exited', exitCode: 0 });
    await show(ok, 'Working (3s • esc to interrupt)\r\n');
    expect(ok.snapshot().state).toBe('exited');

    const bad = tracker('cursor-agent', 80, 24);
    bad.exit(1);
    expect(bad.snapshot()).toMatchObject({ state: 'crashed', exitCode: 1 });
  });

  it('holds the last state through a short miss, then unknown with previous', async () => {
    vi.useFakeTimers();
    const term = open('codex', { unknownGraceMs: 200 });
    await showFake(term, 'Ask Codex to do anything\r\n');
    const marker = term.snapshot().marker;
    expect(term.snapshot().state).toBe('idle');
    await showFake(term, '\x1b[2J\x1b[Hjust a blank thought\r\n');
    await vi.advanceTimersByTimeAsync(199);
    expect(term.snapshot().state).toBe('idle');
    expect(term.snapshot().marker).toEqual(marker);
    await vi.advanceTimersByTimeAsync(1);
    expect(term.snapshot().state).toBe('unknown');
    expect(term.snapshot().previous).toBe('idle');
    expect(term.snapshot().marker).toBeUndefined();
  });

  it('runs an empty table for unknown adapters, including claude', async () => {
    expect(CLI_SCREEN_RULES.claude?.rules).toEqual([]);
    const term = tracker('claude', 80, 24);
    await show(term, 'Working (3s • esc to interrupt)\r\nAsk Codex to do anything\r\n');
    expect(term.snapshot().state).toBe('starting');
    term.exit(0);
    expect(term.snapshot().state).toBe('exited');
  });

  it('does not treat the cursor login screen or the follow-up prompt as approval or working', async () => {
    const term = tracker('cursor-agent', 100, 30);
    await show(term, 'Choose a sign-in method\r\nSign in with your Cursor account\r\nWaiting for approval…\r\n');
    expect(term.snapshot().state).toBe('starting');
    expect(term.snapshot().detail).toBe('login');
    await show(term, '\x1b[2J\x1b[H  → Plan, search, build anything\r\n');
    expect(term.snapshot().state).toBe('idle');
    await show(term, '\x1b[2J\x1b[H  ⠘⠣ Working\r\n  → Add a follow-up      ctrl+c to stop\r\n');
    expect(term.snapshot().state).toBe('working');
    const approval = [
      '  $ hostname Waiting for approval...',
      '  Run this command?',
      '  Not in allowlist: hostname',
      '  → Run (once) (y)',
    ].join('\r\n');
    await show(term, `\x1b[2J\x1b[H${approval}\r\n`);
    expect(term.snapshot().state).toBe('awaiting_approval');
    await show(term, '\x1b[2J\x1b[H  → Tell the agent what to do instead (Enter to send)   ctrl+c to stop\r\n  ⠘⠣ Working\r\n');
    expect(term.snapshot().state).toBe('awaiting_approval');
    await show(term, '\x1b[2J\x1b[H  → Add a follow-up\r\n');
    expect(term.snapshot().state).toBe('turn_done');
  });

  it('keeps agy slash-menu and approval screens out of working', async () => {
    const term = tracker('agy', 100, 30);
    await show(term, 'Do you trust the contents of this project?\r\nAccessing workspace:\r\n');
    expect(term.snapshot().state).toBe('starting');
    expect(term.snapshot().detail).toBe('workspace_trust');
    expect(term.snapshot().marker?.id).toBe('agy-starting-trust');
    await show(term, '\x1b[2J\x1b[H? for shortcuts          auto · Gemini 4 Neon · high\r\n');
    expect(term.snapshot().state).toBe('idle');
    const menu = '↑/↓ Navigate · enter Select · tab Complete\r\nesc to cancel\r\n? for shortcuts\r\n';
    await show(term, `\x1b[2J\x1b[H${menu}`);
    expect(term.snapshot().state).toBe('idle');
    await show(term, '\x1b[2J\x1b[H⣷  Generating...\r\nesc to cancel\r\n');
    expect(term.snapshot().state).toBe('working');
    const approval = [
      'Requesting permission for:',
      '   hostname',
      'Run this command?',
      '> 1. Yes, run command',
      '  4. No, cancel',
      'esc to cancel',
    ].join('\r\n');
    await show(term, `\x1b[2J\x1b[H${approval}\r\n`);
    expect(term.snapshot().state).toBe('awaiting_approval');
    await show(term, '\x1b[2J\x1b[HInterrupted · What should Antigravity CLI do instead?\r\n? for shortcuts\r\n');
    expect(term.snapshot().state).toBe('turn_done');
  });

  it('logs one short line on each state change and nothing when the logger is unset', async () => {
    const lines: string[] = [];
    const quiet = tracker('codex', 80, 24);
    await show(quiet, 'Ask Codex to do anything\r\n');
    expect(lines).toEqual([]);

    const term = new ScreenStateTracker({
      adapterId: 'codex',
      cols: 80,
      rows: 24,
      coalesceMs: 1e9,
      onChange: (snapshot, previous) => lines.push(formatSeatStateLog('seat-1', snapshot, previous)),
    });
    await show(term, 'Working (3s • esc to interrupt)\r\n');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^\[seat-state\] seatId=seat-1 adapter=codex state=working prev=starting since=\S+ marker=codex-working:"Working \(3/);
    expect(lines[0]?.length).toBeLessThan(400);
    setSeatStateLogger(line => lines.push(line));
    const logged = tracker('codex', 80, 24);
    // Tracker logs only through its own onChange; the injected logger is for the PTY host.
    await show(logged, 'Ask Codex to do anything\r\n');
    expect(lines).toHaveLength(1);
  });

  it('reads Codex lifecycle from OSC 7501 and does not infer turn_done on that path', async () => {
    expect(CLI_SCREEN_RULES.codex?.lifecycleOsc).toBe(true);
    expect(CLI_SCREEN_RULES['cursor-agent']?.lifecycleOsc).toBeUndefined();
    expect(CLI_SCREEN_RULES.agy?.lifecycleOsc).toBeUndefined();

    const split = tracker('codex', 80, 24);
    await split.feed('\x1b]7501;state=wor');
    split.flush();
    expect(split.snapshot().state).toBe('starting');
    await show(split, 'king:app=codex\x1b\\');
    expect(split.snapshot()).toMatchObject({ state: 'working', marker: { id: 'codex-osc-working' } });

    const bel = tracker('codex', 80, 24);
    await show(bel, '\x1b]7501;state=idle\x07');
    expect(bel.snapshot().state).toBe('idle');

    const blocked = tracker('codex', 80, 24);
    await show(blocked, '\x1b]7501;state=blocked;kind=permission\x1b\\');
    expect(blocked.snapshot()).toMatchObject({
      state: 'awaiting_approval',
      detail: 'permission',
      marker: { id: 'codex-osc-blocked:kind=permission' },
    });

    const startup = tracker('codex', 80, 24);
    await show(startup, '\x1b]7501;state=working:app=codex\x1b\\');
    expect(startup.snapshot().state).toBe('working');
    await show(startup, '\x1b]7501;state=idle:app=codex\x1b\\');
    expect(startup.snapshot().state).toBe('idle');

    const done = tracker('codex', 80, 24);
    await show(done, '\x1b]7501;state=working\x1b\\');
    await show(done, '\x1b]7501;state=done:app=codex\x1b\\Worked for 12s\r\n');
    expect(done.snapshot().state).toBe('turn_done');
    expect(done.snapshot().marker?.id).toBe('codex-osc-done');
    expect(done.snapshot().marker?.text).toContain('Worked for 12s');
    await show(done, '\x1b]7501;state=idle:app=codex\x1b\\');
    expect(done.snapshot().state).toBe('turn_done');

    const clear = tracker('codex', 80, 24);
    await show(clear, '\x1b]7501;state=idle\x1b\\');
    await show(clear, '\x1b]7501;state=clear\x1b\\Ask Codex to do anything\r\n');
    expect(clear.snapshot().state).toBe('idle');
  });

  it('still classifies Codex from the screen when the build emits no OSC 7501', async () => {
    const term = tracker('codex', 80, 24);
    await show(term, 'Ask Codex to do anything\r\n? for shortcuts\r\n');
    expect(term.snapshot()).toMatchObject({ state: 'idle', marker: { id: 'codex-idle-ask' } });
    await show(term, '\x1b[2J\x1b[HWorking (3s • esc to interrupt)\r\n');
    expect(term.snapshot()).toMatchObject({ state: 'working', marker: { id: 'codex-working' } });
    await show(term, '\x1b[2J\x1b[HAsk Codex to do anything\r\n');
    expect(term.snapshot().state).toBe('turn_done');
  });

  it('lets a visible Codex approval win over an OSC working state', async () => {
    const term = tracker('codex', 80, 24);
    await show(term, '\x1b]7501;state=working:app=codex\x1b\\');
    expect(term.snapshot().state).toBe('working');
    await show(term, 'Allow Codex to use Google Chrome?\r\nenter to submit | esc to cancel\r\n');
    expect(term.snapshot().state).toBe('awaiting_approval');
    expect(term.snapshot().detail).toBe('permission');
  });

  it('ignores OSC 7501 queries and does not let agy treat them as lifecycle', async () => {
    const codex = tracker('codex', 80, 24);
    await show(codex, '\x1b]7501;?\x1b\\');
    await show(codex, 'Ask Codex to do anything\r\n');
    expect(codex.snapshot().state).toBe('idle');

    const agy = tracker('agy', 100, 30);
    await show(agy, '\x1b]7501;?\x07\x1b]7501;state=working:app=codex\x1b\\');
    expect(agy.snapshot().state).toBe('starting');
  });

  it('names trust, login, and update screens without leaving starting', async () => {
    const cursor = tracker('cursor-agent', 100, 30);
    await show(cursor, 'Workspace Trust Required\r\nTrusting workspace\r\n');
    expect(cursor.snapshot()).toMatchObject({
      state: 'starting',
      detail: 'workspace_trust',
      marker: { id: 'cursor-starting-trust' },
    });
    expect(formatSeatStateLog('seat-1', cursor.snapshot(), 'starting')).toContain(' detail=workspace_trust ');

    const agy = tracker('agy', 100, 30);
    await show(agy, 'Do you trust the contents of this project?\r\n');
    expect(agy.snapshot()).toMatchObject({ state: 'starting', detail: 'workspace_trust', marker: { id: 'agy-starting-trust' } });

    const codex = tracker('codex', 80, 24);
    await show(codex, 'Folder access\r\nTrust this folder?\r\n› 1. Trust and continue\r\nenter continue · esc back\r\n');
    expect(codex.snapshot()).toMatchObject({
      state: 'starting',
      detail: 'workspace_trust',
      marker: { id: 'codex-starting-trust' },
    });
    await show(codex, '\x1b[2J\x1b[HUpdate available\r\nUpdate now\r\nenter continue · esc skip\r\n');
    expect(codex.snapshot()).toMatchObject({ state: 'starting', detail: 'update_prompt', marker: { id: 'codex-starting-update' } });
  });

  it('keeps a live trust dialog and drops it once the composer is visible', async () => {
    const cursorLive = tracker('cursor-agent', 100, 30);
    await show(cursorLive, [
      'Workspace Trust Required',
      'Do you trust the contents of this directory?',
      '▶ [a] Trust this workspace',
      '⏳ Trusting workspace...',
    ].join('\r\n'));
    expect(cursorLive.snapshot()).toMatchObject({
      state: 'starting',
      detail: 'workspace_trust',
      marker: { id: 'cursor-starting-trust' },
    });

    const cursorStale = tracker('cursor-agent', 100, 30);
    await show(cursorStale, [
      'Workspace Trust Required',
      '⏳ Trusting workspace...',
      '→ Plan, search, build anything',
    ].join('\r\n'));
    expect(cursorStale.snapshot().state).toBe('idle');
    expect(cursorStale.snapshot().detail).toBeUndefined();

    const cursorTyped = tracker('cursor-agent', 100, 30);
    await show(cursorTyped, '⏳ Trusting workspace...\r\n→ n/exit\r\n');
    expect(cursorTyped.snapshot().state).toBe('idle');

    const agyLive = tracker('agy', 100, 30);
    await show(agyLive, [
      'Accessing workspace:',
      'Do you trust the contents of this project?',
      '> Yes, I trust this folder',
      '  No, exit',
    ].join('\r\n'));
    expect(agyLive.snapshot()).toMatchObject({
      state: 'starting',
      detail: 'workspace_trust',
      marker: { id: 'agy-starting-trust' },
    });

    const agyFooter = tracker('agy', 100, 30);
    await show(agyFooter, 'Do you trust the contents of this project?\r\n? for shortcuts\r\n');
    expect(agyFooter.snapshot().state).toBe('idle');
    expect(agyFooter.snapshot().detail).toBeUndefined();

    const agyBox = tracker('agy', 100, 30);
    await show(agyBox, [
      'Accessing workspace:',
      '────────────────────────────────────────────────────────────────────────────────────────────────────',
      '> ',
      '────────────────────────────────────────────────────────────────────────────────────────────────────',
      'auto · Gemini 4 Neon · high',
    ].join('\r\n'));
    expect(agyBox.snapshot().state).toBe('idle');
    expect(agyBox.snapshot().detail).toBeUndefined();

    const codexTrust = tracker('codex', 80, 24);
    await show(codexTrust, 'Trust this folder?\r\n› 1. Trust and continue\r\n');
    expect(codexTrust.snapshot()).toMatchObject({ state: 'starting', detail: 'workspace_trust' });
    await show(codexTrust, '\x1b[2J\x1b[HTrust this folder?\r\nAsk Codex to do anything\r\n');
    expect(codexTrust.snapshot().state).toBe('idle');
    expect(codexTrust.snapshot().detail).toBeUndefined();

    const codexUpdate = tracker('codex', 80, 24);
    await show(codexUpdate, 'Update available\r\nUpdate now\r\nenter continue · esc skip\r\n');
    expect(codexUpdate.snapshot()).toMatchObject({ state: 'starting', detail: 'update_prompt' });
    await show(codexUpdate, '\x1b[2J\x1b[HUpdate available!\r\nAsk Codex to do anything\r\n');
    expect(codexUpdate.snapshot().state).toBe('idle');
    await show(codexUpdate, '\x1b[2J\x1b[HUpdate available!\r\nWorking (3s • esc to interrupt)\r\n');
    expect(codexUpdate.snapshot().state).toBe('working');
  });

  it('does not let a stale Cursor approval history line hide a working spinner', async () => {
    const term = tracker('cursor-agent', 100, 30);
    await show(term, [
      '  $ hostname Waiting for approval...',
      '  ⠘⠣ Working',
      '  → Add a follow-up                                      ctrl+c to stop',
    ].join('\r\n'));
    expect(term.snapshot()).toMatchObject({ state: 'working', marker: { id: 'cursor-working' } });
  });

  it('does not subscribe to terminal.onData, so query replies are not written to a PTY', async () => {
    const { Terminal } = (await import('@xterm/headless')).default;
    const proto = Terminal.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, 'onData');
    expect(typeof desc?.get).toBe('function');
    let subscriptions = 0;
    Object.defineProperty(proto, 'onData', {
      configurable: true,
      get() {
        const register = desc!.get!.call(this) as (listener: (data: string) => void) => void;
        return (listener: (data: string) => void) => {
          subscriptions += 1;
          return register(listener);
        };
      },
    });
    try {
      const raw = new Terminal({ cols: 80, rows: 24, allowProposedApi: true });
      const replies: string[] = [];
      raw.onData(data => replies.push(data));
      await new Promise<void>(resolve => raw.write('\x1b[c\x1b]11;?\x07', () => resolve()));
      expect(replies.join('')).not.toBe('');

      subscriptions = 0;
      const term = tracker('codex', 80, 24);
      await show(term, '\x1b[c');
      await show(term, '\x1b]11;?\x07');
      await show(term, '\x1b]7501;?\x1b\\');
      expect(subscriptions).toBe(0);
      expect(term.snapshot().state).toBe('starting');
    } finally {
      Object.defineProperty(proto, 'onData', desc!);
    }
  });
});

describe('fixture replays', () => {
  it('follows the codex ConPTY OSC 7501 timeline exactly (120x40)', async () => {
    const { samples, term } = await replay('codex-conpty-m001.stream.log', 'codex', 120, 40);
    const changes = transitions(samples);
    const expected: Array<[CliScreenState, string]> = [
      ['idle', '05:59:29.387'],
      ['working', '06:01:48.164'],
      ['turn_done', '06:02:01.032'],
      ['working', '06:02:46.953'],
      ['turn_done', '06:02:56.699'],
      ['working', '06:03:34.185'],
      ['turn_done', '06:03:44.458'],
      ['working', '06:04:09.917'],
      ['awaiting_approval', '06:04:47.501'],
      ['working', '06:05:40.278'],
      ['turn_done', '06:05:50.762'],
      ['exited', '06:07:11.300'],
    ];
    // Before the first OSC 7501 the screen is the fallback: a composer flash,
    // the update prompt, the composer again, then startup working→idle.
    // From that idle onward the list is only the OSC transitions.
    expect(changes.map(change => change.state), changes.map(fmtChange).join(' → ')).toEqual([
      'starting', 'idle', 'starting', 'idle', 'working',
      ...expected.map(([state]) => state),
    ]);
    const anchor = changes.findIndex(change =>
      change.state === 'idle' && Math.abs(change.ms - jst('05:59:29.387')) <= 300);
    expect(anchor, changes.map(fmtChange).join(' → ')).toBe(5);
    const tail = changes.slice(anchor);
    expect(tail.map(change => change.state)).toEqual(expected.map(([state]) => state));
    expected.forEach(([, clock], index) => {
      expect(Math.abs(tail[index]!.ms - jst(clock)), `${tail[index]!.state} ${clock}`).toBeLessThanOrEqual(300);
    });
    expect(term.snapshot()).toMatchObject({
      state: 'exited',
      exitCode: 0,
      marker: { text: expect.stringContaining('Worked for 1m 40s') },
    });
  }, 20_000);

  it('follows the cursor trust dialog into a turn and exit 0', async () => {
    const { samples, seq, term } = await replay('cursor1-trust-linux.stream.log', 'cursor-agent', 100, 30);
    const first = samples.find(sample => sample.detail === 'workspace_trust') ?? samples[0];
    expect(first).toMatchObject({ state: 'starting', detail: 'workspace_trust', marker: 'cursor-starting-trust' });
    const composer = samples.findIndex(sample => sample.state !== 'starting');
    expect(composer).toBeGreaterThan(0);
    expect(samples[composer]).toMatchObject({ state: 'idle' });
    expect(samples.slice(composer).some(sample => sample.state === 'starting')).toBe(false);
    expect(collapsed(seq)).toEqual(['starting', 'idle', 'working', 'exited']);
    expect(samples.some(sample => sample.state === 'working' && sample.marker === 'cursor-working')).toBe(true);
    expect(term.snapshot()).toMatchObject({ state: 'exited', exitCode: 0 });
  }, 20_000);

  it('follows cursor5: model picker stays idle, Ctrl+D exits 0, no unknown', async () => {
    const { samples, seq, term } = await replay('cursor5-picker-linux.stream.log', 'cursor-agent', 100, 30);
    expect(collapsed(seq)).toEqual(['starting', 'idle', 'exited']);
    expect(samples.some(sample => sample.state === 'unknown')).toBe(false);
    expect(samples.some(sample => sample.state === 'idle' && sample.marker === 'cursor-idle-picker')).toBe(true);
    expect(term.snapshot()).toMatchObject({ state: 'exited', exitCode: 0 });
  }, 20_000);

  it('follows cursor4: idle, work, approval, work, exit 0', async () => {
    const { seq } = await replay('cursor4-linux.stream.log', 'cursor-agent', 100, 30);
    expect(collapsed(seq)).toEqual([
      'starting', 'idle', 'working', 'turn_done', 'working', 'awaiting_approval', 'working', 'turn_done', 'exited',
    ]);
  }, 20_000);

  it('keeps cursor3 on approval through the follow-up prompt, then exits 0', async () => {
    const { seq, term } = await replay('cursor3-linux.stream.log', 'cursor-agent', 100, 30);
    // Typing `/exit` redraws the composer while the old "Waiting for approval..."
    // history line is still on screen. That line is not a live prompt, so the
    // frame is the idle composer (turn_done) until "Tell the agent..." returns.
    expect(collapsed(seq)).toEqual([
      'starting', 'idle', 'working', 'awaiting_approval', 'turn_done', 'awaiting_approval', 'exited',
    ]);
    expect(term.snapshot().exitCode).toBe(0);
    expect(term.snapshot().marker?.text).toMatch(/Tell the agent what to do instead/);
  }, 20_000);

  it('follows agy1 from the trust screen through a finished turn', async () => {
    const { seq } = await replay('agy1-linux.stream.log', 'agy', 100, 30);
    expect(collapsed(seq)).toEqual(['starting', 'idle', 'working', 'turn_done', 'exited']);
  }, 20_000);

  it('follows agy3 approval, then the idle screen after esc', async () => {
    const { seq } = await replay('agy3-linux.stream.log', 'agy', 100, 30);
    expect(collapsed(seq)).toEqual([
      'starting', 'idle', 'working', 'awaiting_approval', 'turn_done', 'exited',
    ]);
  }, 20_000);

  it('settles each Codex turn_done marker on the latest Worked for line', async () => {
    const { samples } = await replay('codex-conpty-m001.stream.log', 'codex', 120, 40);
    expect(settledTurnDone(samples).map(workedFor)).toEqual([
      'Worked for 12s',
      'Worked for 9s',
      'Worked for 10s',
      'Worked for 1m 40s',
    ]);
  }, 20_000);
});

function jst(clock: string): number {
  return Date.parse(`2026-12-03T${clock}+09:00`);
}

function transitions(samples: Sample[]): Sample[] {
  const out: Sample[] = [];
  for (const sample of samples) {
    if (out.length === 0 || out[out.length - 1]!.state !== sample.state) out.push(sample);
  }
  return out;
}

function fmtChange(sample: Sample): string {
  const clock = new Date(sample.ms + 9 * 3600 * 1000).toISOString().slice(11, 23);
  return `${sample.state}@${clock}`;
}

function settledTurnDone(samples: Sample[]): string[] {
  const out: string[] = [];
  let run: string | undefined;
  for (const sample of samples) {
    if (sample.state === 'turn_done') run = sample.markerText ?? '';
    else if (run !== undefined) {
      out.push(run);
      run = undefined;
    }
  }
  if (run !== undefined) out.push(run);
  return out;
}

function workedFor(text: string): string | undefined {
  return /Worked for (?:\d+m )?\d+s/.exec(text)?.[0];
}

function open(adapterId: string, extra: {
  unknownGraceMs?: number;
  onChange?: (snapshot: ScreenSnapshot, previous: CliScreenState) => void;
} = {}): ScreenStateTracker {
  return new ScreenStateTracker({
    adapterId,
    cols: 100,
    rows: 30,
    coalesceMs: 1e9,
    ...extra,
  });
}

async function showFake(term: ScreenStateTracker, chunk: string): Promise<void> {
  const pending = term.feed(chunk);
  await vi.advanceTimersByTimeAsync(1);
  await pending;
  term.flush();
}

describe('unknown grace', () => {
  it('keeps awaiting_approval for five minutes when no further chunks arrive', async () => {
    vi.useFakeTimers();
    const term = new ScreenStateTracker({ adapterId: 'agy', cols: 100, rows: 30 });
    const pending = term.feed('Requesting permission for:\r\n   hostname\r\n');
    await vi.advanceTimersByTimeAsync(20);
    await pending;
    await vi.advanceTimersByTimeAsync(50);
    expect(term.snapshot().state).toBe('awaiting_approval');
    const since = term.snapshot().since;
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    expect(term.snapshot().state).toBe('awaiting_approval');
    expect(term.snapshot().since).toBe(since);
  });

  it('drops a 168ms miss and a 1.5s miss without emitting unknown', async () => {
    vi.useFakeTimers();
    const seen: CliScreenState[] = [];
    const term = open('codex', {
      onChange: snapshot => seen.push(snapshot.state),
    });
    await showFake(term, 'Ask Codex to do anything\r\n');
    const marker = term.snapshot().marker;
    await showFake(term, '\x1b[2J\x1b[H\r\n');
    await vi.advanceTimersByTimeAsync(168);
    expect(term.snapshot().state).toBe('idle');
    expect(term.snapshot().marker).toEqual(marker);
    await showFake(term, 'Ask Codex to do anything\r\n');
    expect(term.snapshot().state).toBe('idle');

    await showFake(term, '\x1b[2J\x1b[Hredraw\r\n');
    await vi.advanceTimersByTimeAsync(1500);
    expect(term.snapshot().state).toBe('idle');
    expect(term.snapshot().marker).toEqual(marker);
    await showFake(term, 'Ask Codex to do anything\r\n');
    expect(seen).not.toContain('unknown');
    expect(term.snapshot().state).toBe('idle');
  });

  it('commits unknown after the grace, measured from the first miss, then recovers', async () => {
    vi.useFakeTimers();
    const term = open('codex', { unknownGraceMs: 200 });
    await showFake(term, 'Ask Codex to do anything\r\n');
    await showFake(term, '\x1b[2J\x1b[H\r\n');
    await vi.advanceTimersByTimeAsync(100);
    await showFake(term, '\x1b[2J\x1b[Hstill nothing\r\n');
    await vi.advanceTimersByTimeAsync(98);
    expect(term.snapshot().state).toBe('idle');
    await vi.advanceTimersByTimeAsync(1);
    expect(term.snapshot()).toMatchObject({ state: 'unknown', previous: 'idle' });
    await showFake(term, 'Ask Codex to do anything\r\n');
    expect(term.snapshot().state).toBe('idle');
    expect(term.snapshot().previous).toBeUndefined();
  });

  it('uses AdapterRules.unknownGraceMs when the tracker option is omitted', async () => {
    vi.useFakeTimers();
    CLI_SCREEN_RULES.codex!.unknownGraceMs = 80;
    try {
      const term = open('codex');
      await showFake(term, 'Ask Codex to do anything\r\n');
      await showFake(term, '\x1b[2J\x1b[H\r\n');
      await vi.advanceTimersByTimeAsync(79);
      expect(term.snapshot().state).toBe('idle');
      await vi.advanceTimersByTimeAsync(1);
      expect(term.snapshot()).toMatchObject({ state: 'unknown', previous: 'idle' });
    } finally {
      delete CLI_SCREEN_RULES.codex!.unknownGraceMs;
    }
  });

  it('exits and crashes from the held state while a miss is pending', async () => {
    vi.useFakeTimers();
    const seen: Array<{ state: CliScreenState; previous: CliScreenState }> = [];
    const ok = open('codex', {
      unknownGraceMs: 200,
      onChange: (snapshot, previous) => seen.push({ state: snapshot.state, previous }),
    });
    await showFake(ok, 'Ask Codex to do anything\r\n');
    const marker = ok.snapshot().marker;
    await showFake(ok, '\x1b[2J\x1b[H\r\n');
    ok.exit(0);
    expect(ok.snapshot()).toMatchObject({ state: 'exited', exitCode: 0, marker });
    await vi.advanceTimersByTimeAsync(1000);
    expect(ok.snapshot().state).toBe('exited');
    expect(seen.map(row => row.state)).toEqual(['idle', 'exited']);
    expect(seen.map(row => row.previous)).not.toContain('unknown');

    const crashed: CliScreenState[] = [];
    const watched = new ScreenStateTracker({
      adapterId: 'agy',
      cols: 100,
      rows: 30,
      coalesceMs: 1e9,
      unknownGraceMs: 200,
      onChange: snapshot => crashed.push(snapshot.state),
    });
    await showFake(watched, '? for shortcuts\r\n');
    const held = watched.snapshot().marker;
    await showFake(watched, '\x1b[2J\x1b[H\r\n');
    watched.exit(1);
    expect(watched.snapshot()).toMatchObject({ state: 'crashed', exitCode: 1, marker: held });
    await vi.advanceTimersByTimeAsync(1000);
    expect(crashed).toEqual(['idle', 'crashed']);
  });

  it('does not arm unknown before the first live screen or for an empty rule table', async () => {
    vi.useFakeTimers();
    const fresh = open('codex', { unknownGraceMs: 50 });
    await showFake(fresh, '\x1b[2J\x1b[H\r\n');
    await vi.advanceTimersByTimeAsync(500);
    expect(fresh.snapshot().state).toBe('starting');

    const claude = open('claude', { unknownGraceMs: 50 });
    await showFake(claude, 'Ask Codex to do anything\r\nWorking (3s • esc to interrupt)\r\n');
    await vi.advanceTimersByTimeAsync(500);
    expect(claude.snapshot().state).toBe('starting');
  });

  it('cancels the grace timer on dispose', async () => {
    vi.useFakeTimers();
    const term = open('codex', { unknownGraceMs: 50 });
    await showFake(term, 'Ask Codex to do anything\r\n');
    await showFake(term, '\x1b[2J\x1b[H\r\n');
    term.dispose();
    await vi.advanceTimersByTimeAsync(500);
    expect(term.snapshot().state).toBe('idle');
  });
});

describe('completion marker', () => {
  it('uses the bottom-most Worked for line, including 1m 40s', async () => {
    const term = tracker('codex', 80, 24);
    await show(term, 'Working (3s • esc to interrupt)\r\n');
    await show(term, [
      '\x1b[2J\x1b[HWorked for 56s',
      'Ask Codex to do anything',
      'Worked for 6s',
      '? for shortcuts',
    ].join('\r\n'));
    expect(term.snapshot().state).toBe('turn_done');
    expect(term.snapshot().marker?.text).toContain('Worked for 6s');
    expect(term.snapshot().marker?.text).not.toContain('56s');

    const minutes = tracker('codex', 80, 24);
    await show(minutes, '\x1b]7501;state=working:app=codex\x1b\\');
    await show(minutes, '\x1b]7501;state=done:app=codex\x1b\\Worked for 1m 40s\r\n');
    expect(minutes.snapshot().marker?.text).toContain('Worked for 1m 40s');
  });

  it('ignores the previous turn when OSC done arrives before the redraw', async () => {
    const seen: string[] = [];
    const term = new ScreenStateTracker({
      adapterId: 'codex',
      cols: 80,
      rows: 24,
      coalesceMs: 1e9,
      onChange: snapshot => { if (snapshot.marker?.text) seen.push(snapshot.marker.text); },
    });
    await show(term, 'Worked for 56s\r\nAsk Codex to do anything\r\n\x1b]7501;state=working:app=codex\x1b\\');
    expect(term.snapshot().state).toBe('working');
    await show(term, '\x1b]7501;state=done:app=codex\x1b\\');
    expect(term.snapshot()).toMatchObject({ state: 'turn_done', marker: { text: 'state=done' } });
    await show(term, 'Worked for 56s\r\nWorked for 6s\r\n\x1b]7501;state=idle:app=codex\x1b\\');
    expect(term.snapshot().state).toBe('turn_done');
    expect(term.snapshot().marker?.text).toContain('Worked for 6s');
    expect(term.snapshot().marker?.text).not.toContain('56s');
    expect(seen.some(text => text.includes('56s'))).toBe(false);
  });
});

describe('cursor model picker', () => {
  it('keeps turn_done when the picker opens after a completed turn', async () => {
    const term = tracker('cursor-agent', 100, 30);
    await show(term, '  ⠘⠣ Working\r\n  → Add a follow-up      ctrl+c to stop\r\n');
    expect(term.snapshot().state).toBe('working');
    await show(term, '\x1b[2J\x1b[H  → Add a follow-up\r\n');
    expect(term.snapshot().state).toBe('turn_done');
    await show(term, [
      '  → Plan, search, build anything',
      ' Available models                                                                     Max mode: OFF',
      ' Filter:',
      ' Type to filter • Enter to select • Tab to edit',
    ].join('\r\n'));
    expect(term.snapshot()).toMatchObject({
      state: 'turn_done',
      detail: 'menu',
      marker: { id: 'cursor-idle-picker' },
    });
  });
});

describe('cursor approval and model menu (M-010)', () => {
  // Minimal samples from the live VPS screens (2026-12-05, Cursor Agent
  // v2026.12.02-8b70b6c). The approval block and the /model autocomplete
  // dropdown were both misread as turn_done before this fix.
  const approvalBlock = [
    'Approval 1 of 3',
    '',
    '● Web Search: PostgreSQL 17 latest release notes 2026',
    '',
    'Allow this web search?',
    '→ Allow search (y)',
    '  Run Everything (shift+tab)',
    '  Skip (esc or n)',
    '',
    '←/→ to switch approval',
  ].join('\r\n');

  it('reads the live web-search approval as awaiting_approval', async () => {
    const term = tracker('cursor-agent', 100, 30);
    await show(term, approvalBlock);
    expect(term.snapshot()).toMatchObject({
      state: 'awaiting_approval',
      detail: 'permission',
      marker: { id: 'cursor-approval-search' },
    });
  });

  it('reads the approval as awaiting_approval even after a completed turn', async () => {
    const term = tracker('cursor-agent', 100, 30);
    await show(term, '  ⠘⠣ Working\r\n  → Add a follow-up      ctrl+c to stop\r\n');
    expect(term.snapshot().state).toBe('working');
    await show(term, '\x1b[2J\x1b[H  → Add a follow-up\r\n');
    expect(term.snapshot().state).toBe('turn_done');
    await show(term, approvalBlock);
    expect(term.snapshot()).toMatchObject({
      state: 'awaiting_approval',
      detail: 'permission',
      marker: { id: 'cursor-approval-search' },
    });
  });

  it('reads a batch approval by its header plus Skip option', async () => {
    const term = tracker('cursor-agent', 100, 30);
    await show(term, [
      'Approval 1 of 2',
      '● Web Search: MySQL 9 latest release notes 2026',
      '→ Allow search (y)',
      '  Run Everything (shift+tab)',
      '  Skip (esc or n)',
    ].join('\r\n'));
    expect(term.snapshot()).toMatchObject({
      state: 'awaiting_approval',
      detail: 'permission',
      marker: { id: 'cursor-approval-batch' },
    });
  });

  it('does not treat a quoted Approval header in normal output as approval', async () => {
    const term = tracker('cursor-agent', 100, 30);
    await show(term, [
      'Summary: Approval 1 of 3 requests were approved yesterday.',
      '→ Add a follow-up',
    ].join('\r\n'));
    expect(term.snapshot()).toMatchObject({
      state: 'idle',
      marker: { id: 'cursor-idle-followup' },
    });
    expect(term.snapshot().detail).toBeUndefined();
  });

  it('reads the /model autocomplete dropdown as idle menu', async () => {
    const term = tracker('cursor-agent', 100, 30);
    await show(term, [
      '→ /model',
      '→ /model [filter]    Select model (Tab to edit)',
      '  /multi-model-review  Pick models (structured question or inline), then parallel Task…',
    ].join('\r\n'));
    expect(term.snapshot()).toMatchObject({
      state: 'idle',
      detail: 'menu',
      marker: { id: 'cursor-idle-model-menu' },
    });
  });

  it('keeps turn_done with menu detail when the dropdown opens after a completed turn', async () => {
    const term = tracker('cursor-agent', 100, 30);
    await show(term, '  ⠘⠣ Working\r\n  → Add a follow-up      ctrl+c to stop\r\n');
    expect(term.snapshot().state).toBe('working');
    await show(term, '\x1b[2J\x1b[H  → Add a follow-up\r\n');
    expect(term.snapshot().state).toBe('turn_done');
    await show(term, [
      '→ /model',
      '→ /model [filter]    Select model (Tab to edit)',
      '  /multi-model-review  Pick models (structured question or inline), then parallel Task…',
    ].join('\r\n'));
    expect(term.snapshot()).toMatchObject({
      state: 'turn_done',
      detail: 'menu',
      marker: { id: 'cursor-idle-model-menu' },
    });
  });

  it('does not treat a quoted /model usage line as a menu', async () => {
    const term = tracker('cursor-agent', 100, 30);
    await show(term, [
      'Run /model [filter] to switch models.',
      '→ Add a follow-up',
    ].join('\r\n'));
    expect(term.snapshot()).toMatchObject({
      state: 'idle',
      marker: { id: 'cursor-idle-followup' },
    });
    expect(term.snapshot().detail).toBeUndefined();
  });
});
