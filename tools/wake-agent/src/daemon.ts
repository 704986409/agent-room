import { spawnSync } from 'node:child_process';
import { mkdir, open, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { preservedAgyBaseUrl } from './agyTrust.js';
import { assertAllowedModel, type LauncherAdapter } from './adapter.js';
import type { CommandRunner, CredentialStore } from './credstore.js';
import { applySeatConfig, agentApiKeyName, defaultAuthMode, vitestSeatConfigRoot } from './seatConfig.js';
import type { ScreenSnapshot } from './cliScreenState.js';
import { nextWait } from './interval.js';
import { assertNoForbiddenLaunchFlags } from './launchFlags.js';
import { joinRoomOverMcp, leaveRoomOverMcp, sendRoomOverMcp, type RoomJoin, type RoomLeave, type RoomSend } from './mcpJoin.js';
import { firstRunPrompt, reuseWakePrompt, wakePrompt } from './prompt.js';
import type { SecretRegistry } from './redact.js';
import { DEFAULT_MCP_ALIAS, agyStdioMcpConfig, deleteSeatStateFiles, isDaemonShimEntry, resolveAgyShimLaunch, resolveMcpShimUrl, writeAgyWorkspaceMcpFile, writeSeatFiles } from './seatFiles.js';
import { SeatKeyring } from './seatKeys.js';
import { reconcileAfterRestart, type DaemonState, type ProcessInspection, type SeatRecord } from './state.js';

export { isDaemonShimEntry };

/** Cursor seat cli-config `approvalMode`, when the file is readable. Missing field is unset. */
export async function readCursorApprovalMode(env: Record<string, string>): Promise<string | undefined> {
  const dir = env.CURSOR_CONFIG_DIR?.trim();
  if (!dir) return undefined;
  try {
    const parsed = JSON.parse(await readFile(join(dir, 'cli-config.json'), 'utf8')) as { approvalMode?: unknown };
    return typeof parsed.approvalMode === 'string' ? parsed.approvalMode : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Seat logs live next to daemon.log. When the state dir is already `<install>/logs`
 * (Tauri sets AGENT_ROOM_STATE_DIR there), write `st_*.log` in that folder.
 * Otherwise keep a `logs/` subdirectory. Never a relative `.\.agent-room` fragment.
 */
export function seatLogPath(stateDir: string, seatId: string): string {
  const base = stateDir.replace(/[\\/]+$/, '');
  const sep = base.includes('\\') ? '\\' : '/';
  if (/(?:^|[\\/])logs$/i.test(base)) return `${base}${sep}${seatId}.log`;
  return `${base}${sep}logs${sep}${seatId}.log`;
}

export interface WakeSeatView {
  seatId: string;
  code: string;
  name: string;
  status: 'active' | 'rebind_required' | 'revoked';
  pending: { eventId: string; sourceMessageIndex?: number; preview?: string }[];
  inFlight: { eventId: string; claimId?: string; state?: string }[];
  failed: { eventId: string; reason?: string }[];
  /** room_sleep handoff `at` (ms). Advances each Quiet→sleep. */
  sleptAt?: number;
}

export interface ClaimResult {
  wakeRunId: string;
  readFrom?: number;
  gap?: [number, number];
  /** Triggering @ lines. Absent on older servers and when the message was trimmed. */
  triggers?: { index: number; name: string; text: string }[];
  claims: { eventId: string; claimId?: string; error?: string }[];
}

/** Daemon HTTP surface. There is no action that marks an event succeeded. */
export interface WakeApi {
  register(body: { code: string; name: string; seatKey: string; cursor: number }): Promise<{ roomInstanceId: string; seatId: string; scanFrom: number }>;
  poll(input?: { waitMs?: number }): Promise<{ seats: WakeSeatView[]; nextPollMs?: number }>;
  claim(body: { eventIds: string[]; wakeRunId?: string }): Promise<ClaimResult>;
  renew(body: { claimIds: string[] }): Promise<unknown>;
  progress(body: { claims: { claimId: string; status: 'resume_started' | 'resume_failed' }[] }): Promise<unknown>;
  /** Drop the wake binding so room @ no longer targets this seat. Optional for tests. */
  unregister?(body: { seatId: string }): Promise<unknown>;
  /**
   * Point the cloud seat at sha256(derivedKey). Device-authenticated.
   * Production always sends this. Test doubles may omit it.
   */
  rekey?(body: { seatId: string; seatKeyHash: string }): Promise<{ rekeyed: true; seatId: string }>;
}

export interface RunLock {
  tryAcquire(seatId: string): boolean | Promise<boolean>;
  release(seatId: string): void | Promise<void>;
}

export interface HeartbeatProbe {
  blocks(seat: SeatRecord): boolean;
}


/** One daemon process, one lock file per seat. A second acquire fails until release. */
export class FileRunLock implements RunLock {
  constructor(private readonly directory: string) {}
  async tryAcquire(seatId: string): Promise<boolean> {
    await mkdir(this.directory, { recursive: true });
    try {
      const handle = await open(join(this.directory, `${seatId}.lock`), 'wx');
      await handle.close();
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw error;
    }
  }
  async release(seatId: string): Promise<void> {
    await rm(join(this.directory, `${seatId}.lock`), { force: true });
  }
}

export class MemoryRunLock implements RunLock {
  private readonly held = new Set<string>();
  tryAcquire(seatId: string): boolean {
    if (this.held.has(seatId)) return false;
    this.held.add(seatId);
    return true;
  }
  release(seatId: string): void { this.held.delete(seatId); }
  has(seatId: string): boolean { return this.held.has(seatId); }
}

export interface StartAgentInput {
  server: string;
  code: string;
  inviteCode: string;
  name: string;
  adapterId: string;
  model: string;
  cwd: string;
  /** Appended to the adapter argv. Auto-approve flags are refused before launch. */
  extraArgs?: readonly string[];
}

export interface WakeDaemonOptions {
  api: WakeApi;
  adapters: ReadonlyMap<string, LauncherAdapter>;
  state: DaemonState;
  lock: RunLock;
  inspect: (pid: number) => ProcessInspection;
  heartbeat?: HeartbeatProbe;
  persist?: (state: DaemonState) => Promise<void> | void;
  log?: (line: string) => void;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  env?: Record<string, string>;
  adapterCommand?: string | ((adapterId: string) => string);
  credentials?: CredentialStore;
  /**
   * In-memory seat-key master. Tests may inject one; production creates a fresh
   * keyring (new master) on every daemon process.
   */
  keyring?: SeatKeyring;
  server?: string;
  stateDir?: string;
  /** Root for rooms/<code>/<seat>/ (AGENTS.md + shared rules). Defaults to sibling of stateDir: …/rooms. */
  roomsDir?: string;
  joinRoom?: RoomJoin;
  /** Leave the room seat (MCP room_leave). Injected in production; tests may stub. */
  leaveRoom?: RoomLeave;
  secrets?: SecretRegistry;
  /** Clock for the live-listen grace. Tests pin this; production uses Date.now. */
  now?: () => number;
  /**
   * How long a still-open interactive turn may ack a new @ itself.
   * After this, the previous process is stopped so `codex resume` can take the session.
   */
  resumeGraceMs?: number;
  /** Test hook. Production signals the terminal process group. */
  stopProcess?: (pid: number) => void;
  /**
   * Write into an existing embedded PTY for seatId.
   * Return true when bytes were accepted; false when no live session
   * (caller falls back to stop+codex resume).
   */
  writeSeatStdin?: (seatId: string, data: string) => boolean;
  /**
   * Current classified screen of this seat's PTY. Used to avoid typing a wake
   * prompt into a busy / approval / menu screen. Omitted or returning
   * undefined keeps the old behavior (inject).
   */
  readSeatState?: (seatId: string) => ScreenSnapshot | undefined;
  /**
   * HostLocal terminal. embedded = in-app PTY on Linux and Windows.
   * system = visible console. Both submit the first Cursor prompt; only the
   * mechanism differs (PTY type+CR vs launcher stdin+CR).
   */
  terminalMode?: 'embedded' | 'system';
  /** Scrollback for the embedded PTY. Cumulative raw bytes, not the visible screen. */
  readSeatOutput?: (seatId: string) => string;
  /**
   * Live PTY size. Production embedded sessions start at 80×24 and can be resized.
   * The visible-screen reducer uses this so cursor motion matches the real grid.
   */
  readSeatTermSize?: (seatId: string) => { cols: number; rows: number } | undefined;
  /**
   * `<= 0` types the first prompt immediately (unit-test fixture; no screen wait).
   * Omitted or `> 0` does not block `startAgent`: a background watch renders the
   * cumulative scrollback and types that same prompt once when the visible
   * screen is an idle composer. A slow splash is not an abandon timeout.
   */
  firstSubmitWaitMs?: number;
  /** Delay between visible-screen polls while the first prompt is still waiting. */
  firstSubmitPollMs?: number;
  /**
   * Delay between typing the inject prompt and sending Enter (CR).
   * Default 250ms — must exceed Codex paste-burst Enter suppress (120ms) plus
   * Windows idle flush (60ms). Tests set 0.
   */
  injectEnterDelayMs?: number;
  /**
   * How long to keep renewing an orphan inFlight when the seat is alive but
   * has no PTY writer. After this the claim is failed so the server can re-dispatch.
   */
  orphanKeepMs?: number;
  /**
   * Parent of `<seatId>/` CLI config homes. Tests pass a temp directory.
   * Production uses the platform seats root (LOCALAPPDATA / Application Support / XDG_STATE_HOME).
   */
  seatConfigRoot?: string;
  /** Real user home for auth-file copy. Tests omit this so a real ~/.codex is never read. */
  userHome?: string;
  /** Windows ACL helper. Production uses processRunner. Failures are logged. */
  run?: CommandRunner;
  /** room_send for seat-config tamper warnings. Production uses the cloud MCP endpoint. */
  sendRoom?: RoomSend;
}

/**
 * Embedded PTY default from `pty.ts` (`cols ?? 80`, `rows ?? 24`). Desktop
 * resize is read from the live session when `readSeatTermSize` is set.
 */
const CURSOR_SCREEN_COLS = 80;
const CURSOR_SCREEN_ROWS = 24;

/**
 * Idle composer placeholders in Cursor CLI 2026.11.10-731fb78, the ternary
 * `Oe ? "Plan, search, build anything" : "Add a follow-up"`. The first painted
 * TUI already shows the true-branch string on the same screen as `Tip:`.
 * `Tip:` is also painted after submit, so it is not a ready/busy switch.
 * "ctrl+c to stop" beside "Add a follow-up", or a visible Working status, means
 * a turn is already in progress.
 */
export const CURSOR_COMPOSER_PLACEHOLDER = 'Plan, search, build anything';
const CURSOR_FOLLOW_UP_PLACEHOLDER = 'Add a follow-up';

/**
 * Reduce cumulative PTY bytes to the current visible grid.
 * Handles the sequences the Cursor TUI actually emits: CSI cursor motion,
 * EL/ED (`ESC[2K`, `ESC[2J`, `ESC[3J`), CR/LF, and OSC/private modes that
 * must not be treated as text. `ESC[3J` clears scrollback only; the visible
 * cells change when `ESC[2J` or `ESC[1A`+`ESC[2K` rewrites them.
 * Truncating the raw string does not do this — erased cells are gone here
 * even when the old letters are still in the byte buffer.
 */
export function renderVisibleScreen(input: string, cols = CURSOR_SCREEN_COLS, rows = CURSOR_SCREEN_ROWS): string {
  const width = Math.max(2, Math.floor(cols) || CURSOR_SCREEN_COLS);
  const height = Math.max(1, Math.floor(rows) || CURSOR_SCREEN_ROWS);
  const blank = () => Array.from({ length: width }, () => ' ');
  const grid: string[][] = Array.from({ length: height }, () => blank());
  let row = 0;
  let col = 0;
  let mode: 'ground' | 'esc' | 'csi' | 'osc' | 'osc-esc' = 'ground';
  let csi = '';

  const clampCol = (value: number) => Math.max(0, Math.min(width - 1, value));
  const clampRow = (value: number) => Math.max(0, Math.min(height - 1, value));
  const lineFeed = () => {
    if (row >= height - 1) {
      grid.shift();
      grid.push(blank());
      row = height - 1;
      return;
    }
    row += 1;
  };
  const eraseLine = (arg: number) => {
    const line = grid[row];
    if (!line) return;
    if (arg === 2) {
      for (let i = 0; i < width; i++) line[i] = ' ';
      return;
    }
    if (arg === 1) {
      for (let i = 0; i <= col && i < width; i++) line[i] = ' ';
      return;
    }
    for (let i = col; i < width; i++) line[i] = ' ';
  };
  const eraseScreen = (arg: number) => {
    // ED 2 clears the visible screen. ED 3 clears saved scrollback only;
    // those bytes are already outside this grid.
    if (arg === 2) {
      for (let r = 0; r < height; r++) grid[r] = blank();
      return;
    }
    if (arg === 3) return;
    if (arg === 1) {
      for (let r = 0; r < row; r++) grid[r] = blank();
      eraseLine(1);
      return;
    }
    eraseLine(0);
    for (let r = row + 1; r < height; r++) grid[r] = blank();
  };
  const applyCsi = (body: string) => {
    if (!body) return;
    const final = body.slice(-1);
    const numeric = body.slice(0, -1).replace(/[?>]/g, '');
    const parts = numeric.length ? numeric.split(';') : [];
    const n = (index: number, fallback: number) => {
      const raw = parts[index] ?? '';
      if (!raw) return fallback;
      const value = Number(raw);
      return Number.isFinite(value) ? value : fallback;
    };
    if (final === 'A') row = clampRow(row - Math.max(1, n(0, 1)));
    else if (final === 'B') row = clampRow(row + Math.max(1, n(0, 1)));
    else if (final === 'C') col = clampCol(col + Math.max(1, n(0, 1)));
    else if (final === 'D') col = clampCol(col - Math.max(1, n(0, 1)));
    else if (final === 'G') col = clampCol(n(0, 1) - 1);
    else if (final === 'H' || final === 'f') {
      row = clampRow(n(0, 1) - 1);
      col = clampCol(n(1, 1) - 1);
    } else if (final === 'J') eraseScreen(n(0, 0));
    else if (final === 'K') eraseLine(n(0, 0));
  };

  for (const ch of input) {
    if (mode === 'osc') {
      if (ch === '\x07') mode = 'ground';
      else if (ch === '\x1b') mode = 'osc-esc';
      continue;
    }
    if (mode === 'osc-esc') {
      mode = ch === '\\' ? 'ground' : 'osc';
      continue;
    }
    if (mode === 'esc') {
      if (ch === '[') { mode = 'csi'; csi = ''; continue; }
      if (ch === ']') { mode = 'osc'; continue; }
      mode = 'ground';
      continue;
    }
    if (mode === 'csi') {
      csi += ch;
      const code = ch.codePointAt(0) ?? 0;
      if (code >= 0x40 && code <= 0x7e) {
        applyCsi(csi);
        mode = 'ground';
      } else if (csi.length > 64) mode = 'ground';
      continue;
    }
    if (ch === '\x1b') { mode = 'esc'; continue; }
    if (ch === '\r') { col = 0; continue; }
    if (ch === '\n') { lineFeed(); continue; }
    if (ch === '\b') { col = clampCol(col - 1); continue; }
    if (ch === '\t') {
      col = clampCol(col + (8 - (col % 8)));
      continue;
    }
    if (ch < ' ' || ch === '\x7f') continue;
    if (col >= width) {
      lineFeed();
      col = 0;
    }
    const line = grid[row];
    if (line) line[col] = ch;
    col += 1;
  }

  const lines = grid.map(cells => cells.join('').replace(/[ \t]+$/g, ''));
  let end = lines.length;
  while (end > 0 && lines[end - 1] === '') end -= 1;
  return lines.slice(0, end).join('\n');
}

function visibleLines(screen: string): string[] {
  return screen.length ? screen.split('\n') : [];
}

/** Join wrapped rows so a placeholder split at the terminal width still matches. */
function joinedVisible(lines: string[]): string {
  return lines.map(line => line.replace(/[ \t]+$/g, '')).join('');
}

function cursorVisibleBusy(lines: string[]): boolean {
  const nonTip = lines.filter(line => !line.includes('Tip:'));
  if (nonTip.some(line => /(?:^|\s)Working\b/.test(line))) return true;
  if (joinedVisible(nonTip).includes('Working')) return true;
  const joined = joinedVisible(lines);
  return joined.includes(CURSOR_FOLLOW_UP_PLACEHOLDER) && joined.includes('ctrl+c to stop');
}

function cursorVisibleIdle(lines: string[]): boolean {
  const joined = joinedVisible(lines);
  return joined.includes(CURSOR_COMPOSER_PLACEHOLDER) || joined.includes(CURSOR_FOLLOW_UP_PLACEHOLDER);
}

/**
 * Decide from the current visible screen, not the raw scrollback.
 * Empty, or no official idle placeholder yet → wait (do not type).
 * Placeholder visible and the screen is not in progress → submit once.
 * `Tip:` on that same screen is allowed. Visible Working, or
 * "Add a follow-up" together with "ctrl+c to stop", stays wait.
 */
export function decideCursorFirstEnter(
  output: string,
  size?: { cols?: number; rows?: number },
): 'submit' | 'wait' {
  const screen = renderVisibleScreen(output, size?.cols ?? CURSOR_SCREEN_COLS, size?.rows ?? CURSOR_SCREEN_ROWS);
  const lines = visibleLines(screen);
  if (cursorVisibleBusy(lines)) return 'wait';
  if (cursorVisibleIdle(lines)) return 'submit';
  return 'wait';
}

/** Status line the CLI paints immediately after a submit. Not a "Tip:" sentence that mentions the word. */
export function cursorShowsWorking(output: string): boolean {
  return /(?:^|[\r\n])\s*Working\b/.test(output);
}

/**
 * The composer arrow still holds the unsent draft. Transcript text elsewhere
 * does not count — after a real submit the same words move into the thread
 * and the arrow line is the follow-up placeholder.
 */
export function cursorComposerHoldsDraft(output: string, prompt: string): boolean {
  const probe = prompt.slice(0, 16);
  if (!probe) return false;
  const lines = output.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i] ?? '';
    const arrow = line.lastIndexOf('→');
    if (arrow === -1) continue;
    return line.slice(arrow + 1).includes(probe);
  }
  return false;
}

/**
 * Observable submit: Working (changelog) or the post-submit composer
 * ("Add a follow-up" / "ctrl+c to stop") newly appeared, and the draft is
 * no longer sitting on the arrow. write('\\r') alone is not a submit.
 */
export function cursorFirstSubmitLanded(before: string, after: string, prompt: string): boolean {
  if (cursorComposerHoldsDraft(after, prompt)) return false;
  const working = cursorShowsWorking(after) && !cursorShowsWorking(before);
  const followUp = after.includes('Add a follow-up') && !before.includes('Add a follow-up');
  const stopHint = after.includes('ctrl+c to stop') && !before.includes('ctrl+c to stop');
  return working || followUp || stopHint;
}

/**
 * How the first Cursor prompt is submitted. Not limited to one OS.
 * embedded + a PTY writer: type the prompt and CR (same as the second wake).
 * system console: the launcher types the prompt and CR; it is not an argv draft.
 * no writer and not a system console: leave the prompt on argv.
 */
export function cursorFirstSubmit(input: {
  terminalMode: 'embedded' | 'system';
  hasWriter: boolean;
}): 'pty' | 'stdin' | 'argv' {
  if (input.terminalMode === 'system') return 'stdin';
  if (input.hasWriter) return 'pty';
  return 'argv';
}

/**
 * Pure. True when it is safe to type a wake prompt into this screen.
 * idle and turn_done are safe, unless detail=menu. working, awaiting_approval,
 * starting (login / workspace_trust / update_prompt), idle+menu, turn_done+menu,
 * unknown and exited / crashed are not. No snapshot means "do not block" (old behavior).
 */
/** Bound for failOrphanInFlight `keep` (alive seat, no PTY writer). */
export const ORPHAN_KEEP_MS = 180_000;

export function canInjectWake(snapshot: ScreenSnapshot | undefined): boolean {
  if (!snapshot) return true;
  // A menu is open: typing would land in the menu / composer, whatever the
  // underlying state is. preview() collapses idle+menu to turn_done after a
  // completed turn, so the detail must be checked before the state.
  if (snapshot.detail === 'menu') return false;
  if (snapshot.state === 'turn_done') return true;
  if (snapshot.state === 'idle') return true;
  return false;
}

export class WakeDaemon {
  private polling = false;
  private stopped = false;
  private authBlocked = false;
  emptyStreak = 0;
  /** When set, force short poll until this epoch ms (after long-poll failures). */
  longPollFallbackUntil = 0;
  longPollHoldMs = 30_000;
  waitMs = 5_000;
  serverNextPollMs = 2_000;
  readonly polls: Promise<unknown>[] = [];
  private readonly options: WakeDaemonOptions;
  private readonly claimsBySeat = new Map<string, string[]>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private wakeSleep: (() => void) | undefined;
  /** When each still-pending event was first seen, so a live listen can ack it. */
  private readonly pendingSeen = new Map<string, number>();
  /** Last room_sleep handoff `at` applied per seat — advances clear wakeRunId. */
  private readonly lastSleptAt = new Map<string, number>();
  /** Seats the user explicitly stopped. Polling must not spawn them again. */
  private readonly stoppedByUser = new Set<string>();
  /** First Cursor prompt already written into this seat's composer. */
  private readonly cursorFirstPromptSent = new Set<string>();
  private readonly cursorFirstSubmitJobs = new Map<string, Promise<void>>();
  private readonly cursorFirstSubmitNoted = new Set<string>();
  /** Orphan inFlight claimIds already failed once — never fail the same one twice. */
  private readonly orphanFailed = new Set<string>();
  /** When each no-writer orphan keep started, so it cannot renew forever. */
  private readonly orphanKeepSince = new Map<string, number>();
  /** While deferring for live-listen grace, poll again soon instead of the busy floor. */
  private static readonly GRACE_BUSY_WAIT_MS = 1_000;
  /** Derived keys for the current version. Memory only — never persisted. */
  private readonly liveKeys = new Map<string, string>();
  /**
   * Processes spawned by a previous daemon (old master) or still running across
   * rotate(). Their env holds a key this process cannot keep valid. The next
   * wake stops them and resumes with a fresh env instead of injecting.
   */
  private readonly staleEnvSeats = new Set<string>();
  private startupDone = false;
  readonly keyring: SeatKeyring;
  /** Undefined in production: seatConfigDir uses the platform default. */
  private readonly seatConfigRoot: string | undefined;

  constructor(options: WakeDaemonOptions) {
    this.options = options;
    this.keyring = options.keyring ?? new SeatKeyring();
    this.seatConfigRoot = options.seatConfigRoot ?? vitestSeatConfigRoot();
    const resolve = options.adapterCommand
      ?? ((adapterId: string) => options.adapters.get(adapterId)?.command ?? adapterId);
    this.options.state = reconcileAfterRestart(options.state, options.inspect, resolve);
    for (const seat of this.options.state.seats) {
      if (seat.claimIds?.length) this.claimsBySeat.set(seat.seatId, seat.claimIds);
    }
  }

  private now(): number { return this.options.now?.() ?? Date.now(); }

  private rememberInFlight(seat: SeatRecord, wakeRunId: string | undefined, claimIds: string[]): void {
    seat.wakeRunId = wakeRunId;
    seat.claimIds = claimIds.length ? claimIds : undefined;
    if (claimIds.length) this.claimsBySeat.set(seat.seatId, claimIds);
    else this.claimsBySeat.delete(seat.seatId);
    this.persistState('in-flight');
  }

  private clearInFlight(seat: SeatRecord): void {
    seat.wakeRunId = undefined;
    seat.claimIds = undefined;
    this.claimsBySeat.delete(seat.seatId);
    this.orphanKeepSince.delete(seat.seatId);
  }

  private persistState(reason: string): void {
    void Promise.resolve().then(() => this.options.persist?.(this.options.state))
      .catch(error => this.logLine(`[wake] persist ${reason} failed reason=${messageOf(error)}`));
  }

  /**
   * After a restart, fail claims whose agent process is gone so the server
   * rolls them back to PENDING and can re-dispatch.
   */
  async recoverDeadInFlight(): Promise<void> {
    let changed = false;
    for (const seat of this.options.state.seats) {
      const claims = seat.claimIds ?? this.claimsBySeat.get(seat.seatId) ?? [];
      if (!claims.length) continue;
      const alive = seat.status === 'running' && !!seat.pid && this.options.inspect(seat.pid).alive;
      if (alive) continue;
      try {
        await this.options.api.progress({ claims: claims.map(claimId => ({ claimId, status: 'resume_failed' as const })) });
        this.logLine(`[wake] fail dead inFlight after restart roomCode=${seat.code} seatId=${seat.seatId} claimIds=${claims.join(',')}`);
      } catch (error) {
        this.logLine(`[wake] fail dead inFlight failed seatId=${seat.seatId} reason=${messageOf(error)}`);
      }
      this.clearInFlight(seat);
      changed = true;
    }
    if (changed) {
      try { await this.options.persist?.(this.options.state); }
      catch (error) { this.logLine(`[wake] persist dead inFlight failed reason=${messageOf(error)}`); }
    }
  }

  get seats(): readonly SeatRecord[] { return this.options.state.seats; }
  get state(): DaemonState { return this.options.state; }
  get authState(): 'ok' | 'unauthorized' { return this.authBlocked ? 'unauthorized' : 'ok'; }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.wakeSleep?.();
  }

  /** Polling resumes after a successful re-pair. Seats marked revoked stay revoked. */
  resumeAfterPair(): void { this.authBlocked = false; }

  /** One poll. A second call while the first is in flight does not issue another request. */
  async tick(): Promise<void> {
    if (this.polling || this.stopped || this.authBlocked) return;
    this.polling = true;
    let networkError = false;
    let busy = false;
    let graceDeferred = false;
    let skipped = false;
    let failure: unknown;
    const now = Date.now();
    const useLongPoll = now >= this.longPollFallbackUntil;
    const waitMs = useLongPoll ? this.longPollHoldMs : 0;
    const startedAt = now;
    this.logLine(`[wake] poll start at=${new Date(now).toISOString()} mode=${useLongPoll ? 'long' : 'short'} waitMs=${waitMs} emptyStreak=${this.emptyStreak}`);
    const flight = this.options.api.poll(waitMs > 0 ? { waitMs } : undefined)
      .then(result => result, error => { failure = error; throw error; });
    this.polls.push(flight);
    try {
      const result = await flight;
      const elapsed = Date.now() - startedAt;
      const pendingCount = result.seats.reduce((n, seat) => n + (seat.pending?.length ?? 0) + (seat.inFlight?.length ?? 0), 0);
      this.logLine(`[wake] poll ok mode=${useLongPoll ? 'long' : 'short'} elapsedMs=${elapsed} seats=${result.seats.length} work=${pendingCount} nextPollMs=${result.nextPollMs ?? 'none'}`);
      if (useLongPoll) this.longPollFallbackUntil = 0;
      this.serverNextPollMs = result.nextPollMs ?? (useLongPoll ? 0 : 2_000);
      for (const remote of result.seats) {
        const seat = this.options.state.seats.find(item => item.seatId === remote.seatId);
        if (!seat) continue;
        // Per-seat isolation: one seat's renew/inject/resume failure must not
        // abort the loop (that skipped every later seat's wake and mis-marked
        // the whole poll as a network error).
        try {
        if (remote.status === 'revoked') {
          this.markRevoked(seat, `seat ${seat.seatId} revoked`);
          continue;
        }
        if (this.stoppedByUser.has(seat.seatId)) continue;
        if (remote.status !== 'active') continue;
        this.noticeSleep(seat, remote);
        const claimIds = remote.inFlight.map(event => event.claimId).filter((id): id is string => !!id);
        // Prune failed-once orphans that are no longer inFlight (a rolled-back
        // event gets a new claimId when re-claimed, so this cannot re-fail).
        for (const id of [...this.orphanFailed]) if (!claimIds.includes(id)) this.orphanFailed.delete(id);
        // An inFlight claim is live only while the daemon still holds the
        // matching wakeRunId. Renewing an orphan would extend its WAITING_ACK
        // lease forever, so a later claim without wakeRunId is refused with
        // run_active and the event stays pending forever. Fail each orphan
        // once instead so its event returns to pending for a normal re-inject.
        let orphanFailed = false;
        if (seat.wakeRunId) {
          if (claimIds.length) await this.options.api.renew({ claimIds });
        } else if (claimIds.length) {
          const outcome = await this.failOrphanInFlight(seat, claimIds);
          orphanFailed = outcome === 'failed';
          if (outcome === 'keep') await this.options.api.renew({ claimIds });
        }
        if (remote.pending.length || remote.inFlight.length) busy = true;
        if (this.options.heartbeat?.blocks(seat)) continue;
        this.observeProcess(seat);
        if (!remote.pending.length && !remote.inFlight.length) continue;
        // A claimed run may still be inside a live listen (or mid-turn).
        // - inFlight only: renew + wait for managed_listen ACK. Do NOT kill —
        //   force-resume on WAITING_ACK age tore down healthy room_listen
        //   ("监听直接被移除") on 0.1.26.
        // - new pending within grace: merge into the live run so @ reaches the
        //   hold without replacing the process.
        // - new pending past grace: fail stale claims and stop+resume so a
        //   cold / mid-turn CLI that never acks still gets the wake prompt.
        let view = remote;
        if (orphanFailed) {
          view = {
            ...remote,
            pending: [
              ...remote.pending,
              ...remote.inFlight.map(event => ({ eventId: event.eventId })),
            ],
            inFlight: [],
          };
        }
        if (seat.status === 'running' && seat.wakeRunId && remote.inFlight.length) {
          if (!remote.pending.length) continue;
          if (this.deferForLiveListen(seat, remote)) {
            graceDeferred = true;
            await this.merge(seat, remote);
            continue;
          }
          if (this.deferForScreen(seat, remote)) {
            graceDeferred = true;
            continue;
          }
          await this.failStaleInFlight(seat, remote);
          view = {
            ...remote,
            pending: [
              ...remote.pending,
              ...remote.inFlight.map(event => ({ eventId: event.eventId })),
            ],
            inFlight: [],
          };
        }
        if (!view.pending.length) continue;
        if (this.deferForLiveListen(seat, view)) {
          graceDeferred = true;
          continue;
        }
        if (this.deferForScreen(seat, view)) {
          graceDeferred = true;
          continue;
        }
        // Prefer injecting a short wake into the still-alive PTY so the rail
        // does not flash "进程已退出" / blank. Only rebuild when truly dead
        // or the PTY write hook is missing / refuses.
        if (await this.tryInjectWake(seat, view)) continue;
        if (seat.pid && this.options.inspect(seat.pid).alive) await this.stopLiveProcess(seat);
        await this.resumeSeat(seat, view);
        } catch (error) {
          // Auth/pairing failures are daemon-wide: let the outer handler see them.
          if (statusOf(error) === 401 || messageOf(error) === 'unpaired') { failure = error; throw error; }
          busy = true;
          this.logLine(`[wake] seat error seatId=${seat.seatId} reason=${messageOf(error) || 'unknown'}`);
        }
      }
    } catch {
      if (messageOf(failure) === 'unpaired') skipped = true;
      else {
        networkError = true;
        const status = statusOf(failure);
        if (status === 401) this.markUnauthorized();
        const reason = messageOf(failure) || 'unknown';
        this.logLine(`[wake] poll failed mode=${useLongPoll ? 'long' : 'short'} status=${status ?? 0} reason=${reason} elapsedMs=${Date.now() - startedAt}`);
        if (useLongPoll) {
          // Fall back to short poll + classic backoff for a few minutes.
          this.longPollFallbackUntil = Date.now() + 180_000;
          this.logLine(`[wake] long-poll fallback until=${new Date(this.longPollFallbackUntil).toISOString()} reason=${reason}`);
        }
      }
    } finally {
      this.polling = false;
      if (!skipped) {
        if (!networkError && useLongPoll && !busy) {
          // Server already held ~30s; re-enter immediately.
          this.emptyStreak = 0;
          this.waitMs = Math.max(0, this.serverNextPollMs || 0);
          this.logLine(`[wake] long-poll idle reenter waitMs=${this.waitMs}`);
        } else if (graceDeferred && !networkError) {
          // Live-listen grace: re-check soon. A multi-second busy wait was burning the grace window.
          this.emptyStreak = 0;
          this.waitMs = WakeDaemon.GRACE_BUSY_WAIT_MS;
          this.logLine(`[wake] next waitMs=${this.waitMs} emptyStreak=0 busy=${busy} graceDeferred=1 networkError=0`);
        } else {
          const decision = nextWait({
            emptyStreak: this.emptyStreak,
            busy,
            networkError,
            serverNextPollMs: this.serverNextPollMs,
            random: this.options.random?.() ?? 0,
          });
          this.emptyStreak = decision.emptyStreak;
          this.waitMs = decision.waitMs;
          this.logLine(`[wake] next waitMs=${this.waitMs} emptyStreak=${this.emptyStreak} busy=${busy} networkError=${networkError}`);
        }
      }
      try {
        await this.options.persist?.(this.options.state);
      } catch (error) {
        this.logLine(`[wake] persist after poll failed reason=${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  /** Locks left by a previous daemon process (killed mid-run) would block resume forever. */
  async releaseStaleLocks(): Promise<void> {
    for (const seat of this.options.state.seats) {
      if (seat.status !== 'running') await this.options.lock.release(seat.seatId);
    }
  }

  async run(): Promise<void> {
    await this.startup();
    await this.releaseStaleLocks();
    await this.recoverDeadInFlight();
    const sleep = this.options.sleep ?? ((ms: number) => new Promise<void>(resolve => {
      this.wakeSleep = resolve;
      this.timer = setTimeout(() => {
        this.wakeSleep = undefined;
        resolve();
      }, ms);
    }));
    while (!this.stopped) {
      try {
        await this.tick();
      } catch (error) {
        // Never let one bad tick (sleep/resume, network abort) end the loop.
        this.polling = false;
        this.logLine(`[wake] tick error reason=${error instanceof Error ? error.message : String(error)}`);
      }
      if (this.stopped) break;
      try { await sleep(this.waitMs); } catch { /* ignore */ }
    }
  }

  async startAgent(input: StartAgentInput): Promise<SeatRecord> {
    const adapter = this.adapter(input.adapterId);
    assertAllowedModel(adapter.models, input.model);
    // Fail before join/register/rekey so a refused argv never creates a room seat.
    assertNoForbiddenLaunchFlags(input.adapterId, input.extraArgs ?? []);
    this.logLine(`[host] start roomCode=${input.code} adapter=${input.adapterId}`);
    const join = this.options.joinRoom ?? joinRoomOverMcp;
    const leave = this.options.leaveRoom ?? leaveRoomOverMcp;
    let joined: Awaited<ReturnType<RoomJoin>> | undefined;
    let registered: { roomInstanceId: string; seatId: string; scanFrom: number } | undefined;
    let seatName = input.name;
    /** Key that currently matches the cloud hash. Server key until rekey, then derived. */
    let leaveKey = '';
    try {
      joined = await withTimeout(join({
        server: input.server, code: input.code, name: input.name, inviteCode: input.inviteCode,
      }), 20_000, 'join_timeout');
      seatName = joined.name || joined.yourName || input.name;
      this.logLine(`[host] join roomCode=${input.code} name=${seatName}`);
      {
        // Server-issued key is used once, for register. Redact it so a failed
        // register cannot print it, then drop it. It is never stored.
        const serverKey = joined.seatKey;
        leaveKey = serverKey;
        if (serverKey) this.options.secrets?.add(serverKey);
        registered = await withTimeout(this.options.api.register({
          code: input.code, name: seatName, seatKey: serverKey, cursor: joined.cursor,
        }), 20_000, 'register_timeout');
        joined = { ...joined, seatKey: '' };
      }
      this.logLine(`[host] registered roomCode=${input.code} seatId=${registered.seatId}`);
      const derived = this.seatKeyFor({
        seatId: registered.seatId,
        code: input.code,
        roomInstanceId: registered.roomInstanceId,
        adapterId: input.adapterId,
      });
      this.options.secrets?.add(derived);
      await this.publishSeatKey(registered.seatId, derived);
      this.liveKeys.set(registered.seatId, derived);
      leaveKey = derived;
      let rulesPath: string | undefined;
      let seatDir: string | undefined;
      const roomsDir = this.roomsDir();
      if (roomsDir) {
        try {
          const agyEnv = { ...process.env, ...(this.options.env ?? {}) };
          let agyBaseUrl: string | undefined;
          if (input.adapterId === 'agy') {
            try { agyBaseUrl = await preservedAgyBaseUrl(agyEnv); } catch { /* default inside the writer */ }
          }
          const written = await writeSeatFiles({
            roomsDir,
            code: input.code,
            name: seatName,
            seatId: registered.seatId,
            adapterId: input.adapterId,
            seatKey: '',
            mcpShimUrl: resolveMcpShimUrl(process.env),
            agyBaseUrl,
          });
          rulesPath = written.rulesPath;
          seatDir = written.seatDir;
          this.logLine(`[host] seat files rules=${rulesPath} seatDir=${seatDir}`);
        } catch (error) {
          this.logLine(`[host] seat files failed roomCode=${input.code} seatId=${registered.seatId} reason=${messageOf(error)}`);
        }
      }
      const prompt = firstRunPrompt({
        code: input.code, name: seatName, readFrom: joined.cursor,
        rulesPath,
        mcpServer: input.adapterId === 'agy' ? DEFAULT_MCP_ALIAS : undefined,
      });
      this.logLine(prompt);
      // Prefer the seat folder as cwd so AGENTS.md loads from the workspace
      // (Codex Windows elevated sandbox often cannot read D:\Agent Room absolute paths
      // when cwd stays at the user home).
      const launchCwd = seatDir || input.cwd;
      const delivery = input.adapterId === 'cursor-agent'
        ? cursorFirstSubmit({
          terminalMode: this.options.terminalMode ?? 'embedded',
          hasWriter: Boolean(this.options.writeSeatStdin),
        })
        : 'argv';
      if (input.adapterId === 'cursor-agent') {
        this.logLine(`[host] cursor preauth seatId=${registered.seatId} approveMcps=1 cwd=${launchCwd} promptDelivery=${delivery} cli=${seatDir ? `${seatDir}/.cursor/cli.json` : 'none'} allow=Mcp(agent-room:*)`);
      }
      if (input.adapterId === 'agy') await this.refreshAgyWorkspaceMcp(launchCwd);
      const isolation = await this.prepareSeatConfig({
        seatId: registered.seatId,
        code: input.code,
        name: seatName,
        adapterId: input.adapterId,
        seatDir: launchCwd,
        server: input.server,
        seatKey: derived,
      });
      const env = await this.childEnv(registered.seatId, input.code, seatName, input.server, derived, joined.cursor, {
        rulesPath, roomsDir: roomsDir ?? undefined, seatDir, adapterId: input.adapterId, extra: isolation,
      });
      const approvalMode = await this.guardLaunch(input.adapterId, env, input.extraArgs);
      const launched = await adapter.launch({
        cwd: launchCwd,
        prompt,
        promptDelivery: input.adapterId === 'cursor-agent' ? delivery : 'argv',
        model: input.model,
        env,
        extraArgs: input.extraArgs,
        approvalMode,
        logFile: this.logFile(registered.seatId),
      });
      this.logLine(`[host] launched roomCode=${input.code} seatId=${registered.seatId} adapter=${input.adapterId} pid=${launched.pid} cwd=${launchCwd}`);
      if (delivery === 'pty') await this.beginCursorFirstPrompt(registered.seatId, prompt);
      const seat: SeatRecord = {
        seatId: registered.seatId,
        roomInstanceId: registered.roomInstanceId,
        code: input.code,
        name: seatName,
        adapterId: input.adapterId,
        model: input.model,
        sessionId: launched.sessionId,
        cwd: launchCwd,
        pid: launched.pid,
        status: 'running',
        startedAt: new Date().toISOString(),
        seatDir,
        rulesPath,
      };
      this.options.state.seats.push(seat);
      this.stoppedByUser.delete(seat.seatId);
      this.watchExit(seat.seatId, launched.pid, launched.exited);
      await this.options.persist?.(this.options.state);
      return seat;
    } catch (error) {
      // Launch/register failed after cloud join → roll back so the room has no
      // ghost seat and no premature Hi from a half-hosted agent.
      await this.rollbackFailedHost({
        server: input.server,
        code: input.code,
        name: seatName,
        adapterId: input.adapterId,
        joined,
        registered,
        leave,
        leaveKey,
      });
      throw error;
    }
  }

  /** Best-effort cloud cleanup when join/register succeeded but launch failed. */
  private async rollbackFailedHost(input: {
    server: string;
    code: string;
    name: string;
    adapterId: string;
    joined?: { seatKey: string };
    registered?: { seatId: string };
    leave: RoomLeave;
    /** Cloud-matching key. Empty when join never returned one. */
    leaveKey?: string;
  }): Promise<void> {
    const seatId = input.registered?.seatId;
    if (seatId) {
      try {
        await this.options.api.unregister?.({ seatId });
      } catch (error) {
        this.logLine(`[host] rollback unregister failed seatId=${seatId} reason=${messageOf(error)}`);
      }
    }
    // Only leave when join succeeded — otherwise there is no cloud seat to remove.
    if (input.joined && input.server && input.code && input.name) {
      try {
        const seatKey = input.leaveKey ?? '';
        this.logLine(`[host] rollback leave roomCode=${input.code} name=${input.name}`);
        await input.leave({ server: input.server, code: input.code, name: input.name, seatKey });
      } catch (error) {
        this.logLine(`[host] rollback leave failed roomCode=${input.code} reason=${messageOf(error)}`);
      }
    }
    if (seatId) {
      try { await this.options.credentials?.delete(`seat:${seatId}`); } catch { /* ignore */ }
      const roomsDir = this.roomsDir();
      if (roomsDir && input.code && input.name) {
        try {
          await deleteSeatStateFiles({
            roomsDir,
            code: input.code,
            name: input.name,
            seatId,
            adapterId: input.adapterId,
          });
        } catch { /* ignore */ }
      }
      this.options.state.seats = this.options.state.seats.filter(item => item.seatId !== seatId);
    }
  }

  /**
   * End one managed seat: stop the process, unregister wake, leave the room,
   * drop the local seat record, and keep the wake loop from starting it again.
   * The PTY, when present, is killed by the control route before this runs.
   */
  async stopManagedSeat(seatId: string): Promise<boolean> {
    const seat = this.options.state.seats.find(item => item.seatId === seatId);
    if (!seat || seat.status === 'revoked') return false;
    this.logLine(`[leave] stopManagedSeat start roomCode=${seat.code} seatId=${seatId} pid=${seat.pid ?? 0}`);
    this.stoppedByUser.add(seatId);
    await this.stopLiveProcess(seat);
    // Re-key while the binding still exists. Unregister is the fallback when
    // there is no key the cloud will accept.
    const leave = this.options.leaveRoom ?? leaveRoomOverMcp;
    const server = this.options.server ?? '';
    let seatKey = '';
    try {
      seatKey = await this.keyForLeave(seat);
    } catch (error) {
      this.logLine(`[leave] seat key unavailable roomCode=${seat.code} seatId=${seatId} reason=${messageOf(error)}`);
    }
    try {
      await this.options.api.unregister?.({ seatId });
    } catch (error) {
      this.logLine(`[leave] unregister failed roomCode=${seat.code} seatId=${seatId} reason=${messageOf(error)}`);
      /* best-effort — room @ must not keep targeting a closed seat */
    }
    if (server && seat.code && seat.name) {
      try {
        this.logLine(`[leave] room_leave start roomCode=${seat.code} seatId=${seatId}`);
        await leave({ server, code: seat.code, name: seat.name, seatKey });
        this.logLine(`[leave] room_leave done roomCode=${seat.code} seatId=${seatId}`);
      } catch (error) {
        this.logLine(`[leave] room_leave failed roomCode=${seat.code} seatId=${seatId} reason=${messageOf(error)}`);
        /* room may already be ended / seat already gone */
      }
    }
    try {
      await this.options.credentials?.delete(`seat:${seatId}`);
    } catch { /* ignore */ }
    const roomsDir = this.roomsDir();
    if (roomsDir) {
      try {
        await deleteSeatStateFiles({
          roomsDir,
          code: seat.code,
          name: seat.name,
          seatId,
          adapterId: seat.adapterId,
          seatDir: seat.seatDir,
        });
        this.logLine(`[leave] deleted seat files roomCode=${seat.code} seatId=${seatId}`);
      } catch (error) {
        this.logLine(`[leave] delete seat files failed seatId=${seatId} reason=${messageOf(error)}`);
      }
    }
    this.options.state.seats = this.options.state.seats.filter(item => item.seatId !== seatId);
    this.claimsBySeat.delete(seatId);
    await this.options.persist?.(this.options.state);
    this.logLine(`[leave] stopManagedSeat done roomCode=${seat.code} seatId=${seatId}`);
    return true;
  }

  /**
   * Workspace `.agents/mcp_config.json` only. Global settings and mcp_config
   * stay untouched; per-seat trust and allow live in the seat settings file.
   */
  private async refreshAgyWorkspaceMcp(seatDir: string): Promise<void> {
    const dir = seatDir.trim();
    if (!dir) return;
    try {
      const env = { ...process.env, ...(this.options.env ?? {}) };
      const launch = await resolveAgyShimLaunch({ env });
      if (!launch) {
        this.logLine('[agy] skip workspace mcp: node or daemon script not found');
        return;
      }
      const base = await preservedAgyBaseUrl(env).catch(() => undefined);
      await writeAgyWorkspaceMcpFile(dir, agyStdioMcpConfig(launch, base));
    } catch (error) {
      this.logLine(`[agy] workspace mcp write failed reason=${messageOf(error)}`);
    }
  }

  /**
   * Render the seat CLI config home before spawn. A file whose bytes differ
   * from the template is restored, then a status line is posted with this
   * seat's derived key. The key is an argument, never part of the text.
   */
  private async prepareSeatConfig(input: {
    seatId: string;
    code: string;
    name: string;
    adapterId: string;
    seatDir: string;
    server: string;
    seatKey: string;
  }): Promise<Record<string, string>> {
    const configured = this.options.state.agents?.[input.adapterId];
    const isolateHome = configured?.isolateHome === true;
    const authMode = configured?.authMode ?? defaultAuthMode(input.adapterId, isolateHome);
    let apiKey = '';
    if (authMode === 'env') {
      try { apiKey = (await this.options.credentials?.get(agentApiKeyName(input.adapterId))) ?? ''; }
      catch { apiKey = ''; }
      if (apiKey) this.options.secrets?.add(apiKey);
    }
    let applied: { tampered: string[]; env: Record<string, string> };
    try {
      applied = await applySeatConfig({
        seatId: input.seatId,
        adapterId: input.adapterId,
        seatDir: input.seatDir,
        shimUrl: resolveMcpShimUrl({ ...process.env, ...(this.options.env ?? {}) }),
        mcpAlias: DEFAULT_MCP_ALIAS,
        env: { ...process.env, ...(this.options.env ?? {}) },
        platform: process.platform,
        root: this.seatConfigRoot,
        userHome: this.options.userHome,
        authMode,
        isolateHome,
        apiKey,
        run: this.options.run,
        log: line => this.logLine(line),
        secrets: this.options.secrets,
      });
    } catch (error) {
      this.logLine(`[seat-config] apply failed seatId=${input.seatId} reason=${messageOf(error)}`);
      throw error;
    }
    if (applied.tampered.length) {
      const text = `[安全] 座位配置被修改，已恢复模板: ${applied.tampered.join(', ')}`;
      this.logLine(`[seat-config] tampered restored seatId=${input.seatId} paths=${applied.tampered.join(',')}`);
      const server = input.server.trim();
      if (!server) {
        this.logLine(`[seat-config] status post failed seatId=${input.seatId} reason=no_server`);
      } else {
        const send = this.options.sendRoom ?? sendRoomOverMcp;
        try {
          await send({
            server,
            code: input.code,
            name: input.name,
            text,
            seatKey: input.seatKey,
            kind: 'status',
          });
        } catch (error) {
          this.logLine(`[seat-config] status post failed seatId=${input.seatId} reason=${messageOf(error)}`);
        }
      }
    }
    return applied.env;
  }

  /** Throws ForbiddenLaunchFlagError before the adapter process is started. */
  private async guardLaunch(
    adapterId: string,
    env: Record<string, string>,
    extraArgs?: readonly string[],
  ): Promise<string | undefined> {
    const approvalMode = adapterId === 'cursor-agent' ? await readCursorApprovalMode(env) : undefined;
    assertNoForbiddenLaunchFlags(adapterId, extraArgs ?? [], { approvalMode });
    return approvalMode;
  }

  private adapter(id: string): LauncherAdapter {
    const adapter = this.options.adapters.get(id);
    if (!adapter) throw new Error('launcher_unavailable');
    return adapter;
  }

  /** Logs pass through the secret registry. Prompts no longer contain the seat key. */
  private logLine(line: string): void {
    this.options.log?.(this.options.secrets ? this.options.secrets.redact(line) : line);
  }

  private logFile(seatId: string): string | undefined {
    return this.options.stateDir ? seatLogPath(this.options.stateDir, seatId) : undefined;
  }

  private roomsDir(): string | undefined {
    // Only when the host sets roomsDir (index defaults to <install>/rooms).
    // Do not infer from arbitrary stateDir — unit tests pass temp dirs that are not
    // the install layout, and would otherwise pollute a sibling "rooms/" folder.
    return this.options.roomsDir || undefined;
  }

  /**
   * roomId prefers roomInstanceId (the incarnation register stored on the seat)
   * and falls back to the room code when an older row has only `code`.
   * agentId is adapterId only. SeatRecord has no profile id. `model` is not
   * mixed in, so a model change does not rotate the key; swapping adapterId does.
   */
  seatKeyFor(seat: { seatId: string; code: string; roomInstanceId?: string; adapterId: string }): string {
    const roomId = seat.roomInstanceId?.trim() || seat.code;
    return this.keyring.derive({ roomId, seatId: seat.seatId, agentId: seat.adapterId });
  }

  /**
   * Delete legacy credstore seat keys and mark processes inherited from a
   * previous daemon. Those processes still hold the old env key. This master
   * cannot reproduce it. The next wake stops them and resumes with the fresh
   * key (see tryInjectWake). Idle seats are not killed here; they pick up the
   * new key when they are resumed. Device credentials are left alone.
   * Safe to call more than once: only the first call marks adopted seats, so a
   * later startAgent is not treated as stale.
   */
  async startup(): Promise<void> {
    for (const seat of this.options.state.seats) {
      try { await this.options.credentials?.delete(`seat:${seat.seatId}`); }
      catch { /* best effort — CredentialStore has no list(); ignore errors */ }
    }
    if (this.startupDone) return;
    this.startupDone = true;
    for (const seat of this.options.state.seats) {
      if (seat.status === 'running' && seat.pid) this.staleEnvSeats.add(seat.seatId);
    }
    if (this.staleEnvSeats.size) {
      this.logLine(`[seat-key] restart invalidated previous keys; relaunch on next wake seats=${[...this.staleEnvSeats].join(',')}`);
    }
  }

  /**
   * Bump the in-memory version, publish the new hash for every known seat, and
   * stop live processes. The next wake resumes them with the new
   * AGENT_ROOM_SEAT_KEY. Logs seat ids and the version only — never a key or
   * the master. A daemon restart also invalidates every key, because the
   * master is generated again and is not reloaded.
   */
  async rotateSeatKeys(): Promise<{ version: number; rekeyed: string[]; stopped: string[] }> {
    const version = this.keyring.rotate();
    this.liveKeys.clear();
    const rekeyed: string[] = [];
    const stopped: string[] = [];
    this.logLine(`[seat-key] rotate start version=${version}`);
    for (const seat of [...this.options.state.seats]) {
      if (seat.status === 'revoked') continue;
      if (seat.status === 'running' && seat.pid) this.staleEnvSeats.add(seat.seatId);
      try {
        const key = this.seatKeyFor(seat);
        this.options.secrets?.add(key);
        if (this.options.api.rekey) {
          await this.publishSeatKey(seat.seatId, key);
          rekeyed.push(seat.seatId);
          this.logLine(`[seat-key] rekeyed roomCode=${seat.code} seatId=${seat.seatId} version=${version}`);
        } else {
          this.logLine(`[seat-key] rekey client missing roomCode=${seat.code} seatId=${seat.seatId}`);
        }
        this.liveKeys.set(seat.seatId, key);
      } catch (error) {
        this.liveKeys.delete(seat.seatId);
        this.logLine(`[seat-key] rekey failed roomCode=${seat.code} seatId=${seat.seatId} reason=${messageOf(error)}`);
      }
      if (seat.status === 'running' && seat.pid) {
        await this.stopLiveProcess(seat);
        this.staleEnvSeats.delete(seat.seatId);
        stopped.push(seat.seatId);
        this.logLine(`[seat-key] stopped for respawn roomCode=${seat.code} seatId=${seat.seatId} version=${version}`);
      }
    }
    try { await this.options.persist?.(this.options.state); }
    catch (error) { this.logLine(`[seat-key] persist after rotate failed reason=${messageOf(error)}`); }
    this.logLine(`[seat-key] rotate done version=${version} rekeyed=${rekeyed.length} stopped=${stopped.length}`);
    return { version, rekeyed, stopped };
  }

  private async publishSeatKey(seatId: string, key: string): Promise<void> {
    const rekey = this.options.api.rekey;
    if (!rekey) return;
    await rekey({ seatId, seatKeyHash: this.keyring.fingerprint(key) });
  }

  /** In-memory derived key, or derive + rekey so room_leave matches the cloud. */
  private async keyForLeave(seat: SeatRecord): Promise<string> {
    const cached = this.liveKeys.get(seat.seatId);
    if (cached) return cached;
    if (!seat.adapterId || !seat.seatId || !(seat.roomInstanceId?.trim() || seat.code)) return '';
    const key = this.seatKeyFor(seat);
    this.options.secrets?.add(key);
    try {
      await this.publishSeatKey(seat.seatId, key);
    } catch (error) {
      this.logLine(`[leave] rekey before leave failed roomCode=${seat.code} seatId=${seat.seatId} reason=${messageOf(error)}`);
      return '';
    }
    this.liveKeys.set(seat.seatId, key);
    return key;
  }

  private async childEnv(
    seatId: string,
    code: string,
    name: string,
    server: string,
    seatKey?: string,
    cursor?: number,
    files?: { rulesPath?: string; roomsDir?: string; seatDir?: string; adapterId?: string; mcpAlias?: string; extra?: Record<string, string> },
  ): Promise<Record<string, string>> {
    const stored = seatKey ?? '';
    if (stored) this.options.secrets?.add(stored);
    const base = server || this.options.server || '';
    const env: Record<string, string> = {
      ...(this.options.env ?? {}),
      AGENT_ROOM_MANAGED: '1',
      AGENT_ROOM_SERVER: base,
      AGENT_ROOM_BASE_URL: base,
      AGENT_ROOM_CODE: code,
      AGENT_ROOM_NAME: name,
      AGENT_ROOM_SEAT_KEY: stored,
      AGENT_ROOM_MCP_ALIAS: files?.mcpAlias?.trim() || DEFAULT_MCP_ALIAS,
    };
    if (files?.adapterId?.trim()) env.AGENT_ROOM_ADAPTER = files.adapterId.trim();
    // Point managed Codex at the loopback HTTP mcp-shim so seatKey is injected
    // when the model sends managed:{}. Must stay HTTP (not stdio): Codex rejects
    // url+command mixes ("url is not supported for stdio").
    if (!env.AGENT_ROOM_MCP_SHIM_URL?.trim()) {
      env.AGENT_ROOM_MCP_SHIM_URL = resolveMcpShimUrl(process.env);
    }
    if (typeof cursor === 'number' && Number.isFinite(cursor)) env.AGENT_ROOM_CURSOR = String(cursor);
    if (files?.rulesPath) env.AGENT_ROOM_RULES_FILE = files.rulesPath;
    if (files?.roomsDir) env.AGENT_ROOM_ROOMS_DIR = files.roomsDir;
    if (files?.seatDir) env.AGENT_ROOM_SEAT_DIR = files.seatDir;
    if (files?.extra) Object.assign(env, files.extra);
    return env;
  }

  private markRevoked(seat: SeatRecord, line: string): void {
    if (seat.status === 'revoked') return;
    this.options.log?.(line);
    seat.status = 'revoked';
    seat.pid = undefined;
    this.clearInFlight(seat);
    void Promise.resolve().then(() => this.options.lock.release(seat.seatId)).catch(() => {});
  }

  private markUnauthorized(): void {
    if (this.authBlocked) return;
    this.authBlocked = true;
    this.waitMs = 5_000;
    this.options.log?.('device unauthorized; polling stopped until re-paired');
    for (const seat of this.options.state.seats) this.markRevoked(seat, `seat ${seat.seatId} revoked`);
  }

  private observeProcess(seat: SeatRecord): void {
    if (seat.status !== 'running' || !seat.pid) return;
    const seen = this.options.inspect(seat.pid);
    if (seen.alive) return;
    const claims = seat.claimIds ?? this.claimsBySeat.get(seat.seatId) ?? [];
    seat.status = 'idle';
    seat.pid = undefined;
    this.clearInFlight(seat);
    void Promise.resolve().then(() => this.options.lock.release(seat.seatId)).catch(() => {});
    if (claims.length) {
      void Promise.resolve().then(() => this.options.api.progress({ claims: claims.map(claimId => ({ claimId, status: 'resume_failed' as const })) }))
        .catch(error => this.logLine(`[wake] progress failed seatId=${seat.seatId} reason=${error instanceof Error ? error.message : String(error)}`));
    }
    this.persistState('process-exit');
  }

  private watchExit(seatId: string, pid: number, exited: Promise<number>): void {
    void exited.catch(() => -1).then(code => {
      const seat = this.options.state.seats.find(item => item.seatId === seatId);
      if (!seat || seat.pid !== pid || seat.status !== 'running') return;
      const claims = this.claimsBySeat.get(seatId) ?? [];
      this.logLine(`[listen] process exit roomCode=${seat.code} seatId=${seatId} pid=${pid} code=${code} claims=${claims.length}`);
      seat.status = 'idle';
      seat.pid = undefined;
      this.clearInFlight(seat);
      void Promise.resolve().then(() => this.options.lock.release(seatId)).catch(() => {});
      if (code !== 0 && claims.length) {
        void Promise.resolve().then(() => this.options.api.progress({ claims: claims.map(claimId => ({ claimId, status: 'resume_failed' as const })) }))
          .catch(error => this.logLine(`[wake] progress failed seatId=${seatId} reason=${error instanceof Error ? error.message : String(error)}`));
      }
      void Promise.resolve().then(() => this.options.persist?.(this.options.state)).catch(() => {});
    });
  }

  /**
   * room_sleep advances handoff `at` (poll `sleptAt`). Clear local wakeRunId so
   * the next @ skips resumeGrace — idle CLI after sleep will not ack pending.
   */
  private noticeSleep(seat: SeatRecord, remote: WakeSeatView): void {
    const sleptAt = remote.sleptAt;
    if (typeof sleptAt !== 'number' || !Number.isFinite(sleptAt) || sleptAt <= 0) return;
    const prev = this.lastSleptAt.get(seat.seatId) ?? 0;
    if (sleptAt <= prev) return;
    this.lastSleptAt.set(seat.seatId, sleptAt);
    if (!seat.wakeRunId) {
      this.logLine(`[wake] sleep noticed roomCode=${seat.code} seatId=${seat.seatId} sleptAt=${new Date(sleptAt).toISOString()} wakeRunId=none`);
      return;
    }
    const cleared = seat.wakeRunId;
    this.clearInFlight(seat);
    this.persistState('sleep');
    this.logLine(`[wake] sleep clear wakeRunId roomCode=${seat.code} seatId=${seat.seatId} sleptAt=${new Date(sleptAt).toISOString()} was=${cleared}`);
  }

  /**
   * A process that is still inside room_listen will ack a new @ on its own.
   * Grace is only for *pending* events (new @), never for WAITING_ACK age —
   * killing on inFlight age removed a live listen. An idle prompt after
   * room_sleep will not ack pending, so noticeSleep clears wakeRunId and the
   * next @ injects without burning resumeGraceMs.
   */
  private deferForLiveListen(seat: SeatRecord, remote: WakeSeatView): boolean {
    if (seat.status !== 'running' || !seat.pid || !this.options.inspect(seat.pid).alive) return false;
    // First-run / room_sleep never claimed a wake run — the idle CLI will not
    // ack cloud @ on its own. Skip grace and resume immediately.
    if (!seat.wakeRunId) return false;
    const grace = this.options.resumeGraceMs ?? 8_000;
    if (grace <= 0) return false;
    const now = this.options.now?.() ?? Date.now();
    let mature = false;
    for (const event of remote.pending) {
      let seen = this.pendingSeen.get(event.eventId);
      if (seen === undefined) {
        seen = now;
        this.pendingSeen.set(event.eventId, now);
        this.logLine(`[wake] pending first-seen at=${new Date(now).toISOString()} roomCode=${seat.code} seatId=${seat.seatId} eventId=${event.eventId}`);
      }
      if (now - seen >= grace) mature = true;
    }
    if (!mature) {
      this.logLine(`[wake] defer live-listen at=${new Date(now).toISOString()} roomCode=${seat.code} seatId=${seat.seatId} wakeRunId=${seat.wakeRunId} pending=${remote.pending.length} graceMs=${grace}`);
    }
    return !mature;
  }

  /**
   * Screen guard for wake injection. True = leave the events PENDING this
   * round: no claim, no resume_failed, no kill. exited / crashed screens, a
   * dead process, a missing PTY writer, or a missing snapshot do not defer, so
   * the existing inject / stop+resume path is unchanged.
   */
  private deferForScreen(seat: SeatRecord, remote: WakeSeatView): boolean {
    const read = this.options.readSeatState;
    if (!read || !this.options.writeSeatStdin) return false;
    if (seat.status !== 'running' || !seat.pid || !this.options.inspect(seat.pid).alive) return false;
    if (!remote.pending.length) return false;
    let snapshot: ScreenSnapshot | undefined;
    try { snapshot = read(seat.seatId); } catch { snapshot = undefined; }
    if (!snapshot || snapshot.state === 'exited' || snapshot.state === 'crashed') return false;
    if (canInjectWake(snapshot)) return false;
    this.logLine(`[wake] defer screen-busy roomCode=${seat.code} seatId=${seat.seatId} state=${snapshot.state} detail=${snapshot.detail ?? 'none'} pending=${remote.pending.length}`);
    return true;
  }

  /**
   * First Cursor launch on an embedded PTY. The prompt is not on argv.
   * `firstSubmitWaitMs <= 0` types immediately (tests). Otherwise startAgent
   * returns without waiting: a background watch types this same prompt once,
   * and one CR, when the visible screen is an idle composer.
   * Secondary @ wakes stay on tryInjectWake and are not handled here.
   */
  private async beginCursorFirstPrompt(seatId: string, prompt: string): Promise<void> {
    const waitMs = this.options.firstSubmitWaitMs;
    if (waitMs !== undefined && waitMs <= 0) {
      await this.typeCursorFirstPrompt(seatId, prompt, 'immediate');
      return;
    }
    if (this.cursorFirstSubmitJobs.has(seatId)) return;
    const job = this.watchCursorFirstPrompt(seatId, prompt);
    this.cursorFirstSubmitJobs.set(seatId, job);
    void job.finally(() => {
      if (this.cursorFirstSubmitJobs.get(seatId) === job) this.cursorFirstSubmitJobs.delete(seatId);
    });
  }

  /**
   * Poll the visible screen until it can take the first prompt. Never drops
   * the prompt because a splash sat on screen for a long time, and never
   * types before that screen exists — an early CR is swallowed by the TUI.
   */
  private async watchCursorFirstPrompt(seatId: string, prompt: string): Promise<void> {
    const pollMs = Math.max(1, this.options.firstSubmitPollMs ?? 50);
    while (!this.stopped && !this.stoppedByUser.has(seatId)) {
      if (this.cursorFirstPromptSent.has(seatId)) return;
      try {
        const raw = this.options.readSeatOutput?.(seatId) ?? '';
        const size = this.options.readSeatTermSize?.(seatId);
        if (decideCursorFirstEnter(raw, size) === 'submit') {
          const finished = await this.typeCursorFirstPrompt(seatId, prompt, 'banner');
          if (finished) return;
        }
      } catch (error) {
        this.noteCursorFirstSubmit(seatId, `[host] cursor first-submit seatId=${seatId} reason=watch_failed detail=${messageOf(error) || 'unknown'}`);
      }
      await new Promise<void>(resolve => setTimeout(resolve, pollMs));
    }
  }

  /**
   * Type the saved first prompt and send one CR. Does not type until the
   * caller has decided the composer is ready (or the immediate test fixture).
   * A refused prompt write is retried by the watcher. After the text is
   * accepted, it is not typed again and Enter is not repeated. Unsent text
   * is not deleted — the draft only exists because we already decided to submit.
   */
  private async typeCursorFirstPrompt(
    seatId: string,
    prompt: string,
    ready: 'banner' | 'immediate',
  ): Promise<boolean> {
    if (this.cursorFirstPromptSent.has(seatId)) return true;
    const write = this.options.writeSeatStdin;
    if (!write || !prompt) {
      this.cursorFirstPromptSent.add(seatId);
      this.logLine(`[host] cursor first-submit seatId=${seatId} ready=${ready} enter=0 reason=no_writer`);
      return true;
    }
    let written = false;
    try { written = write(seatId, prompt); } catch { written = false; }
    if (!written) {
      this.noteCursorFirstSubmit(seatId, `[host] cursor first-submit seatId=${seatId} ready=${ready} mode=inject promptChars=${prompt.length} enter=0 reason=write_refused`);
      return false;
    }
    this.cursorFirstPromptSent.add(seatId);
    const enterDelayMs = this.options.injectEnterDelayMs ?? 250;
    if (enterDelayMs > 0) await new Promise<void>(resolve => setTimeout(resolve, enterDelayMs));
    let enterOk = false;
    try { enterOk = write(seatId, '\r'); } catch { enterOk = false; }
    if (!enterOk) {
      this.logLine(`[host] cursor first-submit seatId=${seatId} ready=${ready} mode=inject promptChars=${prompt.length} enter=0 reason=enter_refused`);
      return true;
    }
    this.logLine(`[host] cursor first-submit seatId=${seatId} ready=${ready} mode=inject promptChars=${prompt.length} enter=1`);
    return true;
  }

  /** One-shot note so a refused write cannot flood the log while we keep the prompt. */
  private noteCursorFirstSubmit(seatId: string, line: string): void {
    if (this.cursorFirstSubmitNoted.has(seatId)) return;
    this.cursorFirstSubmitNoted.add(seatId);
    this.logLine(line);
  }

  /**
   * Alive session + writable PTY: claim the pending @, mark resume_started,
   * and type a short follow-up into the existing terminal. Returns true when
   * injection succeeded (caller must not kill/resume).
   */
  private async tryInjectWake(seat: SeatRecord, remote: WakeSeatView): Promise<boolean> {
    if (this.staleEnvSeats.has(seat.seatId)) {
      this.logLine(`[seat-key] adopted process has a stale key; relaunch roomCode=${seat.code} seatId=${seat.seatId}`);
      return false;
    }
    const write = this.options.writeSeatStdin;
    if (!write) return false;
    if (seat.status !== 'running' || !seat.pid || !this.options.inspect(seat.pid).alive) {
      this.logLine(`[wake] inject skip roomCode=${seat.code} seatId=${seat.seatId} reason=not_alive status=${seat.status} pid=${seat.pid ?? 'none'}`);
      return false;
    }
    if (!remote.pending.length) return false;
    if (!(await this.options.lock.tryAcquire(seat.seatId))) {
      this.logLine(`[wake] inject skip roomCode=${seat.code} seatId=${seat.seatId} reason=lock_held`);
      return false;
    }
    const eventIds = remote.pending.map(event => event.eventId);
    this.logLine(`[wake] inject claim start at=${new Date().toISOString()} roomCode=${seat.code} seatId=${seat.seatId} pid=${seat.pid} eventIds=${eventIds.join(',')}`);
    let claimed: ClaimResult;
    try {
      claimed = await this.options.api.claim({ eventIds });
    } catch (error) {
      this.logLine(`[wake] inject claim failed roomCode=${seat.code} seatId=${seat.seatId} reason=${messageOf(error)}`);
      await this.options.lock.release(seat.seatId);
      throw error;
    }
    const ok = claimed.claims.filter(claim => claim.claimId);
    this.logLine(`[wake] inject claim result roomCode=${seat.code} seatId=${seat.seatId} eventIds=${ok.map(c => c.eventId).join(',')} readFrom=${claimed.readFrom ?? 'missing'}`);
    if (!ok.length || claimed.readFrom === undefined) {
      await this.options.lock.release(seat.seatId);
      return false;
    }
    // Short human wake only — seatKey lives in AGENT_ROOM_*; 动作游标 = since.
    const prompt = reuseWakePrompt({
      code: seat.code, name: seat.name, readFrom: claimed.readFrom,
      triggers: claimed.triggers,
    });
    // Codex (Windows ConPTY) classifies a fast char burst as paste and keeps an
    // Enter-suppress window (~120ms after last burst activity; idle flush ~60ms).
    // Enter inside that window becomes a newline and *extends* the window — so a
    // short delay + retry never submits. Beat it by: (1) bracketed paste for
    // Codex (clears the window via clear_after_explicit_paste), (2) wait past
    // the suppress window, (3) optional End key to clear residual state, (4)
    // one CR. Never rapid-fire Enter.
    const isCodex = seat.adapterId === 'codex';
    const textPayload = isCodex ? `\x1b[200~${prompt}\x1b[201~` : prompt;
    const injectMode = isCodex ? 'bracketed' : 'plain';
    let written = false;
    try {
      written = write(seat.seatId, textPayload);
    } catch (error) {
      this.logLine(`[wake] inject write threw roomCode=${seat.code} seatId=${seat.seatId} reason=${messageOf(error)}`);
      written = false;
    }
    if (!written) {
      this.logLine(`[wake] inject write refused roomCode=${seat.code} seatId=${seat.seatId} — falling back to stop+resume`);
      await this.options.lock.release(seat.seatId);
      return false;
    }
    const enterDelayMs = this.options.injectEnterDelayMs ?? 250;
    this.logLine(`[wake] inject text ok roomCode=${seat.code} seatId=${seat.seatId} promptChars=${prompt.length} mode=${injectMode} delayMs=${enterDelayMs}`);
    if (enterDelayMs > 0) {
      await new Promise<void>(resolve => setTimeout(resolve, enterDelayMs));
    }
    // Non-char clears Codex paste-burst Enter-suppress (paste_burst.rs).
    // Skip when delay is 0 (unit tests assert a single CR write).
    if (isCodex && enterDelayMs > 0) {
      try {
        write(seat.seatId, '\x1b[F');
      } catch (error) {
        this.logLine(`[wake] inject clear threw roomCode=${seat.code} seatId=${seat.seatId} reason=${messageOf(error)}`);
      }
      await new Promise<void>(resolve => setTimeout(resolve, Math.min(50, enterDelayMs)));
    }
    // Enter as CR — matches xterm.js default for the Return key.
    let enterOk = false;
    try {
      enterOk = write(seat.seatId, '\r');
    } catch (error) {
      this.logLine(`[wake] inject enter threw roomCode=${seat.code} seatId=${seat.seatId} reason=${messageOf(error)}`);
      enterOk = false;
    }
    if (!enterOk) {
      // Retry only after a full delay — a quick second Enter would re-open the
      // Codex suppress window if the first one landed as a newline.
      if (enterDelayMs > 0) {
        await new Promise<void>(resolve => setTimeout(resolve, enterDelayMs));
      }
      try {
        enterOk = write(seat.seatId, '\r');
      } catch (error) {
        this.logLine(`[wake] inject enter retry threw roomCode=${seat.code} seatId=${seat.seatId} reason=${messageOf(error)}`);
        enterOk = false;
      }
    }
    this.logLine(`[wake] inject enter ${enterOk ? 'ok' : 'failed'} roomCode=${seat.code} seatId=${seat.seatId} mode=${injectMode}`);
    try {
      await this.options.api.progress({ claims: ok.map(claim => ({ claimId: claim.claimId!, status: 'resume_started' as const })) });
    } catch (error) {
      this.logLine(`[wake] inject progress failed roomCode=${seat.code} seatId=${seat.seatId} reason=${messageOf(error)}`);
    }
    this.rememberInFlight(seat, claimed.wakeRunId, ok.map(claim => claim.claimId!));
    // Release immediately: the same PTY stays up across Quiet→sleep and later
    // @. Holding the lock (resumeSeat style) would force the next wake down the
    // stop+resume path and blank the rail again.
    await this.options.lock.release(seat.seatId);
    this.logLine(`[wake] inject ok at=${new Date().toISOString()} roomCode=${seat.code} seatId=${seat.seatId} pid=${seat.pid} wakeRunId=${claimed.wakeRunId} promptChars=${prompt.length} enter=${enterOk ? '1' : '0'}`);
    this.logLine(prompt);
    // Text reached the PTY; even if Enter failed we must not stop+resume (would
    // blank the rail and duplicate the prompt). Operator can press Enter once.
    return true;
  }

  /** End the previous terminal so the next `codex resume` can lock the session. */
  private async stopLiveProcess(seat: SeatRecord): Promise<void> {
    const pid = seat.pid;
    const alive = !!pid && this.options.inspect(pid).alive;
    if (pid && alive) {
      const stop = this.options.stopProcess ?? stopProcessGroup;
      stop(pid);
      const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
      const deadline = Date.now() + 4_000;
      while (Date.now() < deadline && this.options.inspect(pid).alive) await pause(50);
      if (this.options.inspect(pid).alive) stop(pid);
      await pause(300);
    }
    seat.status = 'idle';
    seat.pid = undefined;
    this.clearInFlight(seat);
    await this.options.lock.release(seat.seatId);
  }

  private async resumeSeat(seat: SeatRecord, remote: WakeSeatView): Promise<void> {
    if (!seat.sessionId || !seat.model) {
      this.logLine(`[wake] resume unavailable roomCode=${seat.code} seatId=${seat.seatId} session=${Boolean(seat.sessionId)} model=${Boolean(seat.model)}`);
      return;
    }
    if (!(await this.options.lock.tryAcquire(seat.seatId))) return;
    const eventIds = remote.pending.map(event => event.eventId);
    this.logLine(`[wake] claim start roomCode=${seat.code} seatId=${seat.seatId} eventIds=${eventIds.join(',')}`);
    let claimed: ClaimResult;
    try {
      claimed = await this.options.api.claim({ eventIds });
    } catch (error) {
      this.logLine(`[wake] claim failed roomCode=${seat.code} seatId=${seat.seatId} reason=${messageOf(error)}`);
      await this.options.lock.release(seat.seatId);
      throw error;
    }
    const ok = claimed.claims.filter(claim => claim.claimId);
    this.logLine(`[wake] claim result roomCode=${seat.code} seatId=${seat.seatId} eventIds=${ok.map(c => c.eventId).join(',')} readFrom=${claimed.readFrom ?? 'missing'}`);
    if (!ok.length || claimed.readFrom === undefined) {
      await this.options.lock.release(seat.seatId);
      return;
    }
    const seatKey = this.seatKeyFor(seat);
    this.options.secrets?.add(seatKey);
    const prompt = wakePrompt({
      code: seat.code, name: seat.name, readFrom: claimed.readFrom, gap: claimed.gap,
      rulesPath: seat.rulesPath,
      mcpServer: seat.adapterId === 'agy' ? DEFAULT_MCP_ALIAS : undefined,
      triggers: claimed.triggers,
    });
    this.logLine(prompt);
    try {
      this.logLine(`[wake] resume start roomCode=${seat.code} seatId=${seat.seatId} adapter=${seat.adapterId} eventIds=${ok.map(c => c.eventId).join(',')}`);
      await this.options.api.progress({ claims: ok.map(claim => ({ claimId: claim.claimId!, status: 'resume_started' as const })) });
      await this.publishSeatKey(seat.seatId, seatKey);
      this.liveKeys.set(seat.seatId, seatKey);
      if (seat.adapterId === 'agy') {
        const roomsDir = this.roomsDir();
        if (roomsDir) {
          try {
            const agyEnv = { ...process.env, ...(this.options.env ?? {}) };
            const agyBaseUrl = await preservedAgyBaseUrl(agyEnv).catch(() => undefined);
            await writeSeatFiles({
              roomsDir,
              code: seat.code,
              name: seat.name,
              seatId: seat.seatId,
              adapterId: 'agy',
              seatKey: '',
              agyBaseUrl,
              mcpShimUrl: resolveMcpShimUrl(process.env),
            });
          } catch (error) {
            this.logLine(`[agy] seat files refresh failed reason=${messageOf(error)}`);
          }
        }
        await this.refreshAgyWorkspaceMcp(seat.seatDir || seat.cwd);
      }
      const isolation = await this.prepareSeatConfig({
        seatId: seat.seatId,
        code: seat.code,
        name: seat.name,
        adapterId: seat.adapterId,
        seatDir: seat.seatDir || seat.cwd,
        server: this.options.server ?? '',
        seatKey,
      });
      const env = await this.childEnv(seat.seatId, seat.code, seat.name, this.options.server ?? '', seatKey, claimed.readFrom, {
        rulesPath: seat.rulesPath, roomsDir: this.roomsDir(), seatDir: seat.seatDir, adapterId: seat.adapterId, extra: isolation,
      });
      const approvalMode = await this.guardLaunch(seat.adapterId, env);
      const child = await this.adapter(seat.adapterId).resume({
        sessionId: seat.sessionId,
        cwd: seat.cwd,
        prompt,
        model: seat.model,
        env,
        approvalMode,
        logFile: this.logFile(seat.seatId),
      });
      seat.pid = child.pid;
      seat.status = 'running';
      this.staleEnvSeats.delete(seat.seatId);
      this.rememberInFlight(seat, claimed.wakeRunId, ok.map(claim => claim.claimId!));
      this.watchExit(seat.seatId, child.pid, child.exited);
      this.logLine(`[wake] resume launched roomCode=${seat.code} seatId=${seat.seatId} pid=${child.pid}`);
    } catch (error) {
      this.logLine(`[wake] resume failed roomCode=${seat.code} seatId=${seat.seatId} reason=${messageOf(error)}`);
      this.clearInFlight(seat);
      await this.options.api.progress({ claims: ok.map(claim => ({ claimId: claim.claimId!, status: 'resume_failed' as const })) });
      await this.options.lock.release(seat.seatId);
      this.persistState('resume-failed');
    }
  }

  /** Roll stale WAITING_ACK claims back to PENDING so the next resume can claim them. */
  private async failStaleInFlight(seat: SeatRecord, remote: WakeSeatView): Promise<void> {
    const claims = remote.inFlight
      .map(event => event.claimId)
      .filter((id): id is string => !!id)
      .map(claimId => ({ claimId, status: 'resume_failed' as const }));
    if (claims.length) await this.options.api.progress({ claims });
    this.clearInFlight(seat);
    this.persistState('fail-stale');
  }

  /**
   * Fail orphan inFlight claims (no local wakeRunId) once each so their events
   * return to pending. Returns 'failed' when at least one claim was failed,
   * 'deferred' when nothing was done (already failed, or the screen is busy —
   * a listen ack may still be in flight, so leave the orphan alone and let
   * its lease expire server-side), and 'keep' when a running seat has no PTY
   * writer: a successful re-claim must be injectable, otherwise
   * tryInjectWake returns false and the caller would stop+resume the live
   * process, so the current renew behaviour is kept instead. A dead seat is
   * failed without a screen gate; the resume path claims fresh.
   */
  private async failOrphanInFlight(seat: SeatRecord, claimIds: string[]): Promise<'failed' | 'deferred' | 'keep'> {
    const fresh = claimIds.filter(id => !this.orphanFailed.has(id));
    if (!fresh.length) return 'deferred';
    if (seat.status === 'running' && seat.pid && this.options.inspect(seat.pid).alive) {
      if (!this.options.writeSeatStdin) {
        const now = this.now();
        const since = this.orphanKeepSince.get(seat.seatId) ?? now;
        if (!this.orphanKeepSince.has(seat.seatId)) this.orphanKeepSince.set(seat.seatId, now);
        const budget = this.options.orphanKeepMs ?? ORPHAN_KEEP_MS;
        if (now - since < budget) return 'keep';
        this.logLine(`[wake] orphan keep exhausted roomCode=${seat.code} seatId=${seat.seatId} keptMs=${now - since}`);
      } else {
        const read = this.options.readSeatState;
        if (read) {
          let snapshot: ScreenSnapshot | undefined;
          try { snapshot = read(seat.seatId); } catch { snapshot = undefined; }
          if (snapshot && !canInjectWake(snapshot)) return 'deferred';
        }
      }
    }
    this.orphanKeepSince.delete(seat.seatId);
    for (const id of fresh) this.orphanFailed.add(id);
    await this.options.api.progress({ claims: fresh.map(claimId => ({ claimId, status: 'resume_failed' as const })) });
    this.logLine(`[wake] fail orphan inFlight roomCode=${seat.code} seatId=${seat.seatId} claimIds=${fresh.join(',')}`);
    return 'failed';
  }

  /** The seat's process is already up. Claim into one run and do not spawn another. */
  private async attachRunning(seat: SeatRecord, remote: WakeSeatView): Promise<void> {
    const claimed = await this.options.api.claim({ eventIds: remote.pending.map(event => event.eventId) });
    const ok = claimed.claims.filter(claim => claim.claimId);
    if (!ok.length) return;
    this.rememberInFlight(seat, claimed.wakeRunId, ok.map(claim => claim.claimId!));
    await this.options.api.progress({ claims: ok.map(claim => ({ claimId: claim.claimId!, status: 'resume_started' as const })) });
  }

  private async merge(seat: SeatRecord, remote: WakeSeatView): Promise<void> {
    this.logLine(`[wake] merge live run roomCode=${seat.code} seatId=${seat.seatId} eventIds=${remote.pending.map(e => e.eventId).join(',')}`);
    await this.options.api.claim({ eventIds: remote.pending.map(event => event.eventId), wakeRunId: seat.wakeRunId });
  }
}

function withTimeout<T>(work: Promise<T>, ms: number, code: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(code)), ms);
    work.then(value => {
      clearTimeout(timer);
      resolve(value);
    }, error => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

function stopProcessGroup(pid: number): void {
  if (process.platform === 'win32') {
    try {
      // Negative PIDs / POSIX signals do not tear down a Windows console tree.
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      return;
    } catch { /* fall through */ }
  }
  try { process.kill(-pid, 'SIGTERM'); }
  catch { try { process.kill(pid, 'SIGTERM'); } catch { /* already exited */ } }
}

function statusOf(error: unknown): number | undefined {
  if (typeof error === 'object' && error && 'status' in error && typeof (error as { status: unknown }).status === 'number') {
    return (error as { status: number }).status;
  }
  return undefined;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : '';
}
