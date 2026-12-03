/**
 * Dev-only fixture replay. Not shipped.
 * Usage: node --experimental-strip-types scripts/replay-screens.mjs [file] [cols] [rows] [adapter]
 * Samples the screen the way the tracker does: at most once per 50ms of
 * recorded time, always including the trailing chunk.
 */
import { readFileSync } from 'node:fs';
import { ScreenStateTracker } from '../src/cliScreenState.ts';

const file = process.argv[2];
const cols = Number(process.argv[3] || 100);
const rows = Number(process.argv[4] || 30);
const adapterId = process.argv[5] || 'codex';
if (!file) {
  console.error('usage: replay-screens.mjs <fixture> [cols] [rows] [adapterId]');
  process.exit(1);
}

function parse(path) {
  const events = [];
  for (const line of readFileSync(path, 'utf8').split(/\n/)) {
    if (!line) continue;
    if (line.startsWith('#')) {
      const exit = /exit code=(-?\d+)/.exec(line) || /^# exit\s+(-?\d+)/.exec(line);
      if (exit) {
        const stamp = line.match(/\d{4}-\d{2}-\d{2}T[\d:.+-]+/);
        events.push({ ms: stamp ? Date.parse(stamp[0]) : (events.at(-1)?.ms ?? 0), time: stamp?.[0] ?? 'exit', exit: Number(exit[1]) });
      }
      continue;
    }
    const tab = line.indexOf('\t');
    if (tab < 0) continue;
    const time = line.slice(0, tab);
    let chunk = '';
    try { chunk = JSON.parse(line.slice(tab + 1)); } catch { continue; }
    events.push({ ms: Date.parse(time), time, chunk });
  }
  return events;
}

const jst = process.argv.includes('--jst');
function clock(ms) {
  const d = new Date(ms + (jst ? 9 * 3600 * 1000 : 0));
  return d.toISOString().slice(11, 23);
}

const tracker = new ScreenStateTracker({ adapterId, cols, rows, coalesceMs: 1e9 });
const events = parse(file);
let prev = tracker.snapshot().state;
let due = null;
for (const ev of events) {
  if (due !== null && ev.ms >= due) {
    tracker.flush();
    report(due);
    due = null;
  }
  if (ev.exit !== undefined) {
    tracker.flush();
    report(ev.ms);
    tracker.exit(ev.exit);
    report(ev.ms);
    continue;
  }
  await tracker.feed(ev.chunk);
  if (due === null) due = ev.ms + 50;
}
if (due !== null) {
  tracker.flush();
  report(due);
}

function report(ms) {
  const snap = tracker.snapshot();
  if (snap.state === prev) return;
  const marker = snap.marker ? `${snap.marker.id}:"${snap.marker.text}"` : '';
  console.log(`${clock(ms)} ${prev} -> ${snap.state} ${marker} title=${JSON.stringify(snap.title ?? '')}`);
  prev = snap.state;
}
