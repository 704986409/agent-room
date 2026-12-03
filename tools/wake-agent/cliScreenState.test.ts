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

async function replay(name: string, adapterId: string, cols: number, rows: number) {
  const term = tracker(adapterId, cols, rows);
  const samples: Array<{ ms: number; state: CliScreenState }> = [];
  let due: number | null = null;
  const note = (ms: number) => {
    samples.push({ ms, state: term.snapshot().state });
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

  it('keeps the previous state when nothing matches after startup', async () => {
    const term = tracker('codex', 80, 24);
    await show(term, 'Ask Codex to do anything\r\n');
    expect(term.snapshot().state).toBe('idle');
    await show(term, '\x1b[2J\x1b[Hjust a blank thought\r\n');
    expect(term.snapshot().state).toBe('unknown');
    expect(term.snapshot().previous).toBe('idle');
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
});

describe('fixture replays', () => {
  it('follows the codex ConPTY timeline (120x40; the recording addresses row 40)', async () => {
    const { samples, seq } = await replay('codex-conpty-m001.stream.log', 'codex', 120, 40);
    const expected: CliScreenState[] = [
      'starting', 'idle', 'working', 'turn_done', 'working', 'turn_done',
      'working', 'turn_done', 'working', 'awaiting_approval', 'working', 'turn_done', 'exited',
    ];
    expect(isSubsequence(seq, expected)).toBe(true);
    const at = (clock: string) => Date.parse(`2026-12-03T${clock}+09:00`);
    expect(near(samples, at('05:59:27'), 'idle')).toBe(true);
    expect(near(samples, at('06:01:48'), 'working')).toBe(true);
    expect(near(samples, at('06:01:59'), 'turn_done')).toBe(true);
    expect(near(samples, at('06:02:47'), 'working')).toBe(true);
    expect(near(samples, at('06:02:55'), 'turn_done')).toBe(true);
    expect(near(samples, at('06:03:34'), 'working')).toBe(true);
    expect(near(samples, at('06:03:44'), 'turn_done')).toBe(true);
    expect(near(samples, at('06:04:10'), 'working')).toBe(true);
    expect(near(samples, at('06:04:47.500'), 'awaiting_approval')).toBe(true);
    // Chunks are sparse on the approval screen; the state must still be approval
    // until the next evaluation, with no timer flipping it.
    expect(stateAt(samples, at('06:05:00'))).toBe('awaiting_approval');
    expect(stateAt(samples, at('06:05:30'))).toBe('awaiting_approval');
    expect(near(samples, at('06:05:40'), 'working')).toBe(true);
    expect(near(samples, at('06:05:50'), 'turn_done')).toBe(true);
    expect(near(samples, at('06:07:11'), 'exited')).toBe(true);
  }, 20_000);

  it('follows cursor4: idle, work, approval, work, exit 0', async () => {
    const { seq } = await replay('cursor4-linux.stream.log', 'cursor-agent', 100, 30);
    expect(collapsed(seq)).toEqual([
      'starting', 'idle', 'working', 'turn_done', 'working', 'awaiting_approval', 'working', 'turn_done', 'exited',
    ]);
  }, 20_000);

  it('keeps cursor3 on approval through the follow-up prompt, then exits 0', async () => {
    const { seq, term } = await replay('cursor3-linux.stream.log', 'cursor-agent', 100, 30);
    expect(collapsed(seq)).toEqual(['starting', 'idle', 'working', 'awaiting_approval', 'exited']);
    expect(term.snapshot().exitCode).toBe(0);
    expect(term.snapshot().marker?.text).toMatch(/Tell the agent what to do instead/);
  }, 20_000);

  it('follows agy1 from the trust screen through a finished turn', async () => {
    const { seq } = await replay('agy1-linux.stream.log', 'agy', 100, 30);
    expect(collapsed(seq)).toEqual(['starting', 'idle', 'working', 'turn_done', 'unknown', 'exited']);
  }, 20_000);

  it('follows agy3 approval, then the idle screen after esc', async () => {
    const { seq } = await replay('agy3-linux.stream.log', 'agy', 100, 30);
    expect(collapsed(seq)).toEqual([
      'starting', 'idle', 'working', 'awaiting_approval', 'turn_done', 'unknown', 'exited',
    ]);
  }, 20_000);
});

function stateAt(samples: Array<{ ms: number; state: CliScreenState }>, ms: number): CliScreenState {
  let state: CliScreenState = 'starting';
  for (const sample of samples) {
    if (sample.ms > ms) break;
    state = sample.state;
  }
  return state;
}

function near(samples: Array<{ ms: number; state: CliScreenState }>, ms: number, state: CliScreenState): boolean {
  return samples.some(sample => Math.abs(sample.ms - ms) <= 1000 && sample.state === state);
}

function isSubsequence(seq: CliScreenState[], expected: CliScreenState[]): boolean {
  let index = 0;
  for (const state of seq) {
    if (state === expected[index]) index += 1;
    if (index === expected.length) return true;
  }
  return false;
}
