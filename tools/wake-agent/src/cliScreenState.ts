import xtermHeadless from '@xterm/headless';
import type { Terminal } from '@xterm/headless';

const { Terminal: TerminalCtor } = xtermHeadless;

/** Reported seat CLI state. Live only — never written to daemon.json. */
export type CliScreenState =
  | 'starting'
  | 'idle'
  | 'working'
  | 'awaiting_approval'
  | 'turn_done'
  | 'exited'
  | 'crashed'
  | 'unknown';

export type ScreenRuleState = 'awaiting_approval' | 'working' | 'starting' | 'idle';

export interface ScreenRule {
  id: string;
  state: ScreenRuleState;
  /** At least one pattern matches the viewport text. */
  any?: RegExp[];
  /** Every pattern matches the viewport text. */
  all?: RegExp[];
  /** None of these patterns match the viewport text. */
  none?: RegExp[];
  /** OSC 0/2 window title. */
  title?: RegExp;
  verified: 'linux' | 'windows' | 'both' | 'unverified';
  /**
   * Why this screen is showing, when the state alone is not enough
   * (`workspace_trust`, `login`, `update_prompt`, `permission`, …).
   */
  detail?: string;
}

export interface AdapterRules {
  rules: readonly ScreenRule[];
  /** Optional turn-completion line folded into the turn_done marker. */
  completion?: RegExp;
  /**
   * How long a post-startup miss must last before the state becomes `unknown`.
   * Overrides the tracker default; an explicit tracker option still wins.
   */
  unknownGraceMs?: number;
  /**
   * This CLI reports its own lifecycle on OSC 7501 (`state=working`, …).
   * Once any such state arrives it is authoritative. Adapters that only
   * probe with `7501;?` must leave this unset so the tracker does not
   * answer the query.
   */
  lifecycleOsc?: boolean;
}

const EVAL_ORDER: readonly ScreenRuleState[] = ['awaiting_approval', 'working', 'starting', 'idle'];

/** Coalesce screen evaluations. A trailing pass still runs after the last chunk. */
const COALESCE_MS = 50;

const MARKER_TEXT_MAX = 80;

/**
 * Per-adapter screen rules. Evaluation order is awaiting_approval → working →
 * starting → idle; the first match wins. Unknown adapter ids use an empty table.
 */
export const CLI_SCREEN_RULES: Record<string, AdapterRules> = {
  codex: {
    completion: /Worked for (?:\d+m )?\d+s/,
    lifecycleOsc: true,
    rules: [
      {
        id: 'codex-approval-title',
        state: 'awaiting_approval',
        title: /\[\s*!\s*\]\s*Action Required/i,
        detail: 'permission',
        verified: 'windows',
      },
      {
        id: 'codex-approval-submit',
        state: 'awaiting_approval',
        any: [/enter to submit \| esc to cancel/i],
        detail: 'permission',
        verified: 'windows',
      },
      {
        id: 'codex-approval-allow',
        state: 'awaiting_approval',
        any: [/Allow Codex to /i],
        detail: 'permission',
        verified: 'windows',
      },
      {
        id: 'codex-approval-command',
        state: 'awaiting_approval',
        any: [/Would you like to run the following command\?/i],
        detail: 'permission',
        verified: 'unverified',
      },
      {
        id: 'codex-approval-confirm',
        state: 'awaiting_approval',
        any: [/Press enter to confirm or esc to cancel/i],
        detail: 'permission',
        verified: 'unverified',
      },
      {
        id: 'codex-working',
        state: 'working',
        any: [/\bWorking \(\d+[^\n]{0,40}/, /esc to interrupt/],
        verified: 'windows',
      },
      {
        id: 'codex-starting-loading',
        state: 'starting',
        // Startup paints the word alone on its own row. A later mention inside
        // a sentence must not beat the idle composer.
        any: [/^[ \t]*loading[ \t]*$/im],
        verified: 'windows',
      },
      {
        id: 'codex-starting-trust',
        state: 'starting',
        any: [/Trust this folder\?/],
        // A leftover trust line must not beat the composer or a running turn.
        none: [/Ask Codex to do anything/, /Working \(/],
        detail: 'workspace_trust',
        verified: 'linux',
      },
      {
        id: 'codex-starting-update',
        state: 'starting',
        any: [/Update available/, /Update now/, /enter continue · esc skip/],
        // The "Update available!" banner stays on the composer after the dialog.
        none: [/Ask Codex to do anything/, /Working \(/],
        detail: 'update_prompt',
        verified: 'windows',
      },
      {
        id: 'codex-idle-ask',
        state: 'idle',
        any: [/Ask Codex to do anything/],
        verified: 'windows',
      },
      {
        id: 'codex-idle-shortcuts',
        state: 'idle',
        any: [/\? for shortcuts/],
        verified: 'windows',
      },
      {
        // Typed composer: the placeholder and "? for shortcuts" are both
        // cleared, but the footer warning hint stays (replay of codex-conpty).
        id: 'codex-idle-footer',
        state: 'idle',
        any: [/f2 to view/],
        verified: 'windows',
      },
    ],
  },
  'cursor-agent': {
    rules: [
      {
        id: 'cursor-approval-command',
        state: 'awaiting_approval',
        any: [/Run this command\?/, /Not in allowlist/, /Tell the agent what to do instead/],
        none: [/Sign in with your Cursor account/i, /Choose a sign-in method/],
        detail: 'permission',
        verified: 'linux',
      },
      {
        // Live web-search approval (VPS 2026-12-05): the question line plus
        // the "Allow search (y)" option. The "→ Allow search (y)" line
        // otherwise falls through to the idle composer rule.
        id: 'cursor-approval-search',
        state: 'awaiting_approval',
        all: [/Allow this web search\?/, /Allow search \(y\)/],
        none: [/Sign in with your Cursor account/i, /Choose a sign-in method/],
        detail: 'permission',
        verified: 'windows',
      },
      {
        // Batch approval with a different question line: the "Approval N of M"
        // header plus the distinctive "Skip (esc or n)" option. The header
        // alone is not enough — normal output could quote it.
        id: 'cursor-approval-batch',
        state: 'awaiting_approval',
        all: [/Approval \d+ of \d+/, /Skip \(esc or n\)/],
        none: [/Sign in with your Cursor account/i, /Choose a sign-in method/],
        detail: 'permission',
        verified: 'windows',
      },
      {
        id: 'cursor-working',
        state: 'working',
        all: [/ctrl\+c to stop/, /[\u2800-\u28FF]/],
        none: [/Tell the agent what to do instead/],
        verified: 'linux',
      },
      {
        id: 'cursor-starting-trust',
        state: 'starting',
        any: [/Workspace Trust Required/, /Trusting workspace/],
        // The trust box stays in the viewport after the user trusts. Any
        // composer line (placeholder, typed text, or ctrl+c) means it is stale.
        none: [
          /→ (?:Plan, search, build anything|Add a follow-up)/,
          /ctrl\+c to stop/,
          /→ /,
        ],
        detail: 'workspace_trust',
        verified: 'linux',
      },
      {
        id: 'cursor-starting-login',
        state: 'starting',
        any: [/Choose a sign-in method/, /Sign in with your Cursor account/i],
        detail: 'login',
        verified: 'linux',
      },
      {
        // `/model` covers the composer. Esc closes it. Must beat the composer
        // idle rules, and must not look like working or approval.
        id: 'cursor-idle-picker',
        state: 'idle',
        all: [/Available models/, /Enter to select/],
        detail: 'menu',
        verified: 'linux',
      },
      {
        // `/model` slash-command autocomplete (VPS 2026-12-05): the dropdown
        // shows "/model [filter]  Select model (Tab to edit)". It has no
        // "Available models" / "Enter to select", so the full-picker rule
        // misses it and the "→ /model" line falls through to the idle
        // composer rule. Must beat the composer idle rules.
        id: 'cursor-idle-model-menu',
        state: 'idle',
        all: [/\/model \[filter\]/, /Select model/],
        detail: 'menu',
        verified: 'windows',
      },
      {
        id: 'cursor-idle-fresh',
        state: 'idle',
        any: [/Plan, search, build anything/],
        none: [/ctrl\+c to stop/],
        verified: 'linux',
      },
      {
        id: 'cursor-idle-followup',
        state: 'idle',
        any: [/Add a follow-up/],
        none: [/ctrl\+c to stop/, /Tell the agent what to do instead/],
        verified: 'linux',
      },
      {
        // Composer line while the user is typing or the prompt has just been
        // submitted, before ctrl+c / the spinner show up.
        id: 'cursor-idle-composer',
        state: 'idle',
        any: [/→ /],
        none: [/ctrl\+c to stop/, /Tell the agent what to do instead/, /Workspace Trust Required/, /Sign in with your Cursor account/i],
        verified: 'linux',
      },
    ],
  },
  agy: {
    rules: [
      {
        id: 'agy-approval-permission',
        state: 'awaiting_approval',
        any: [/Requesting permission for:/],
        detail: 'permission',
        verified: 'linux',
      },
      {
        id: 'agy-approval-command',
        state: 'awaiting_approval',
        all: [/Run this command\?/, /1\. Yes/],
        detail: 'permission',
        verified: 'linux',
      },
      {
        id: 'agy-approval-numbered',
        state: 'awaiting_approval',
        all: [/1\. Yes/, /No, cancel/],
        detail: 'permission',
        verified: 'unverified',
      },
      {
        id: 'agy-working',
        state: 'working',
        all: [/(?:^|\n)\s*esc to cancel/],
        any: [/[\u2800-\u28FF]\s+\S[^\n]{0,40}/, /\.\.\.\s+\d+s\b/],
        none: [/Navigate · enter Select/, /Requesting permission for:/, /Run this command\?/, /1\. Yes/],
        verified: 'linux',
      },
      {
        id: 'agy-starting-trust',
        state: 'starting',
        any: [/Do you trust the contents of this project\?/, /Accessing workspace:/],
        // Live dialog options are "> Yes, ...", not a prompt between rules.
        none: [/\? for shortcuts/, /─{8,}\n>[^\n]*\n─{8,}/],
        detail: 'workspace_trust',
        verified: 'linux',
      },
      {
        id: 'agy-idle-shortcuts',
        state: 'idle',
        any: [/(?:^|\n)\s*\? for shortcuts/],
        verified: 'linux',
      },
      {
        // Typed composer drops "? for shortcuts" but keeps the mode/model footer.
        id: 'agy-idle-footer',
        state: 'idle',
        any: [/(?:^|\s)auto · /, /accept-edits · /],
        none: [/esc to cancel/, /Requesting permission for:/],
        verified: 'linux',
      },
    ],
  },
  claude: {
    rules: [],
  },
};

export interface ScreenMarker {
  id: string;
  /** Short matched text, at most 80 characters. Never a full screen. */
  text: string;
}

export interface ScreenSnapshot {
  state: CliScreenState;
  /** ISO time when `state` began. */
  since: string;
  marker?: ScreenMarker;
  title?: string;
  exitCode?: number;
  adapterId: string;
  /** Prior reported state. Set when a miss outlasts the unknown grace. */
  previous?: CliScreenState;
  /** Finer label from the matching rule or an OSC 7501 `kind`. */
  detail?: string;
}

export interface ScreenStateTrackerOptions {
  adapterId: string;
  cols: number;
  rows: number;
  /** Fired only when the reported state changes. */
  onChange?: (snapshot: ScreenSnapshot, previous: CliScreenState) => void;
  now?: () => Date;
  /** Screen-eval coalesce window. Default 50ms. Does not change state by itself. */
  coalesceMs?: number;
  /**
   * Hold the last state this long when nothing matches after startup.
   * Default 3000. Wins over `AdapterRules.unknownGraceMs`.
   */
  unknownGraceMs?: number;
}

const DEFAULT_UNKNOWN_GRACE_MS = 3000;

function finiteGrace(ms: number | undefined): number | undefined {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return undefined;
  return ms;
}

interface RawHit {
  state: ScreenRuleState;
  rule: ScreenRule;
  text: string;
}

interface OscLifecycle {
  state: string;
  kind?: string;
  app?: string;
}

const OSC_LIFECYCLE_STATES = new Set(['working', 'idle', 'done', 'blocked', 'clear']);

/** Parse OSC 7501 payload. Queries (`?`) are ignored. `:` and `;` both separate fields. */
function parseLifecycleOsc(data: string): OscLifecycle | undefined {
  const raw = data.trim();
  if (!raw || raw === '?' || raw.startsWith('?')) return undefined;
  const fields: Record<string, string> = {};
  for (const part of raw.split(/[;:]/)) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (key && value && !value.includes('?')) fields[key] = value;
  }
  const state = fields.state;
  if (!state || !OSC_LIFECYCLE_STATES.has(state)) return undefined;
  const parsed: OscLifecycle = { state };
  if (fields.kind) parsed.kind = fields.kind;
  if (fields.app) parsed.app = fields.app;
  return parsed;
}

function testRe(re: RegExp, text: string): boolean {
  re.lastIndex = 0;
  return re.test(text);
}

function firstMatch(re: RegExp, text: string): string | undefined {
  re.lastIndex = 0;
  const match = re.exec(text);
  const raw = match?.[0];
  if (!raw) return undefined;
  return raw.replace(/\s+/g, ' ').trim();
}

/** Bottom-most match in viewport order (the string is top-to-bottom). */
function lastMatch(re: RegExp, text: string): string | undefined {
  const flags = re.flags.includes('g') ? re.flags : `${re.flags}g`;
  const global = new RegExp(re.source, flags);
  let last: string | undefined;
  for (;;) {
    const match = global.exec(text);
    if (!match) break;
    last = match[0];
    if (match[0].length === 0) global.lastIndex += 1;
  }
  if (!last) return undefined;
  return last.replace(/\s+/g, ' ').trim();
}

function clip(text: string): string {
  return text.length <= MARKER_TEXT_MAX ? text : text.slice(0, MARKER_TEXT_MAX);
}

function ruleMatches(rule: ScreenRule, screen: string, title: string): boolean {
  if (rule.title && !testRe(rule.title, title)) return false;
  if (rule.any && !rule.any.some(re => testRe(re, screen))) return false;
  if (rule.all && !rule.all.every(re => testRe(re, screen))) return false;
  if (rule.none && rule.none.some(re => testRe(re, screen))) return false;
  const constrained = Boolean(rule.title || rule.any?.length || rule.all?.length || rule.none?.length);
  return constrained;
}

function markerText(rule: ScreenRule, screen: string, title: string): string {
  if (rule.title) {
    const fromTitle = firstMatch(rule.title, title);
    if (fromTitle) return clip(fromTitle);
  }
  for (const re of [...(rule.any ?? []), ...(rule.all ?? [])]) {
    const hit = firstMatch(re, screen);
    if (hit) return clip(hit);
  }
  return clip(rule.id);
}

function classify(adapterId: string, screen: string, title: string): RawHit | undefined {
  const table = CLI_SCREEN_RULES[adapterId] ?? { rules: [] };
  for (const state of EVAL_ORDER) {
    for (const rule of table.rules) {
      if (rule.state !== state) continue;
      if (!ruleMatches(rule, screen, title)) continue;
      return { state, rule, text: markerText(rule, screen, title) };
    }
  }
  return undefined;
}

function viewportText(term: Terminal): string {
  const buf = term.buffer.active;
  const start = buf.viewportY;
  const lines: string[] = [];
  for (let row = start; row < start + term.rows; row++) {
    lines.push(buf.getLine(row)?.translateToString(true) ?? '');
  }
  return lines.join('\n');
}

/**
 * One headless terminal per managed seat. A matched screen keeps its state
 * until a later evaluation says otherwise. The only timer that changes state
 * is the unknown grace, and it only moves a held state to `unknown`.
 */
export class ScreenStateTracker {
  readonly adapterId: string;
  private readonly term: Terminal;
  private readonly onChange?: (snapshot: ScreenSnapshot, previous: CliScreenState) => void;
  private readonly now: () => Date;
  private title = '';
  private current: ScreenSnapshot;
  private frozen = false;
  private stopped = false;
  /** True after the first idle / working / approval screen. */
  private seenLive = false;
  /** Work or an approval happened since the last idle classification. */
  private workSinceIdle = false;
  /** Set after the first real OSC 7501 state. Screen rules are then only an approval override. */
  private oscAuthoritative = false;
  private osc: OscLifecycle | undefined;
  /**
   * Bottom-most completion line on the screen when this seat last entered
   * `working`. A later turn_done whose bottom-most line is still that text
   * is the previous turn (OSC `done` often beats the redraw).
   */
  private completionAtWorking: string | undefined;
  private readonly coalesceMs: number;
  private readonly unknownGraceMs: number;
  private pending = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** Armed on the first consecutive miss. Only this timer may commit `unknown`. */
  private unknownTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(options: ScreenStateTrackerOptions) {
    this.adapterId = options.adapterId;
    this.onChange = options.onChange;
    this.now = options.now ?? (() => new Date());
    this.coalesceMs = options.coalesceMs ?? COALESCE_MS;
    const adapterGrace = CLI_SCREEN_RULES[options.adapterId]?.unknownGraceMs;
    this.unknownGraceMs = finiteGrace(options.unknownGraceMs)
      ?? finiteGrace(adapterGrace)
      ?? DEFAULT_UNKNOWN_GRACE_MS;
    this.term = new TerminalCtor({
      cols: Math.max(2, options.cols),
      rows: Math.max(1, options.rows),
      scrollback: 200,
      allowProposedApi: true,
    });
    this.term.onTitleChange(title => {
      this.title = title;
    });
    if (CLI_SCREEN_RULES[this.adapterId]?.lifecycleOsc) {
      // Return true so xterm swallows the sequence, including `7501;?` probes.
      // The handler must not write a reply; the PTY is not this terminal's onData.
      this.term.parser.registerOscHandler(7501, data => {
        try {
          const parsed = parseLifecycleOsc(data);
          if (parsed) {
            this.osc = parsed;
            this.oscAuthoritative = true;
          }
        } catch { /* isolate */ }
        return true;
      });
    }
    this.current = {
      state: 'starting',
      since: this.now().toISOString(),
      adapterId: this.adapterId,
    };
  }

  /** Resolves once xterm has parsed `chunk` and a trailing evaluation is queued. */
  /** Drop pending work. A later `exit` on this instance still records the terminal state. */
  dispose(): void {
    try {
      this.stopped = true;
      this.clearTimer();
      this.clearUnknownGrace();
    } catch { /* isolate */ }
  }

  feed(chunk: string): Promise<void> {
    if (this.frozen || this.stopped || !chunk) return Promise.resolve();
    return new Promise(resolve => {
      try {
        this.term.write(chunk, () => {
          try { this.schedule(); } catch { /* isolate */ }
          resolve();
        });
      } catch {
        resolve();
      }
    });
  }

  resize(cols: number, rows: number): void {
    if (this.frozen || this.stopped) return;
    try {
      this.term.resize(Math.max(2, Math.floor(cols)), Math.max(1, Math.floor(rows)));
      this.schedule();
    } catch { /* isolate */ }
  }

  /** PTY exit. Code 0 is `exited`; anything else is `crashed`. Terminal. */
  exit(code: number): void {
    try {
      this.clearTimer();
      this.clearUnknownGrace();
      if (this.frozen) return;
      this.frozen = true;
      const exitCode = Number.isFinite(code) ? code : 1;
      this.commit(exitCode === 0 ? 'exited' : 'crashed', this.current.marker, exitCode, this.current.detail);
    } catch { /* isolate */ }
  }

  snapshot(): ScreenSnapshot {
    return { ...this.current, marker: this.current.marker ? { ...this.current.marker } : undefined };
  }

  /** Run a coalesced evaluation now. Used by tests and fixture replay. */
  flush(): void {
    try {
      const pending = this.pending;
      this.clearTimer();
      if (!pending || this.frozen) return;
      this.evaluate();
    } catch { /* isolate */ }
  }

  private schedule(): void {
    if (this.frozen || this.stopped) return;
    this.pending = true;
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (!this.pending || this.frozen) return;
      this.pending = false;
      try { this.evaluate(); } catch { /* isolate */ }
    }, this.coalesceMs);
    this.timer.unref?.();
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.pending = false;
  }

  private clearUnknownGrace(): void {
    if (!this.unknownTimer) return;
    clearTimeout(this.unknownTimer);
    this.unknownTimer = undefined;
  }

  /** Keep the current state until the miss has lasted `unknownGraceMs`. */
  private armUnknownGrace(): void {
    if (this.unknownTimer || this.frozen || this.stopped) return;
    try {
      this.unknownTimer = setTimeout(() => {
        this.unknownTimer = undefined;
        try {
          if (this.frozen || this.stopped) return;
          this.commit('unknown', undefined);
        } catch { /* isolate */ }
      }, this.unknownGraceMs);
      this.unknownTimer.unref?.();
    } catch { /* isolate */ }
  }

  private evaluate(): void {
    if (this.frozen) return;
    const screen = viewportText(this.term);
    const hit = classify(this.adapterId, screen, this.title);
    if (this.oscAuthoritative) {
      this.clearUnknownGrace();
      this.evaluateOsc(screen, hit);
      return;
    }
    // A redraw/clear between two good screens is not a new state yet.
    if (!hit && this.seenLive) {
      this.armUnknownGrace();
      return;
    }
    this.clearUnknownGrace();
    const next = this.preview(hit?.state);
    if (next === 'working') this.rememberWorkingCompletion(screen);
    const marker = hit ? this.markerFor(hit, screen, next) : undefined;
    this.applyFlags(hit?.state);
    this.commit(next, marker, undefined, hit?.rule.detail);
  }

  /**
   * OSC 7501 is the lifecycle. Screen rules do not infer turn_done from idle.
   * A visible approval prompt still wins over `working`, because that prompt
   * is waiting on a person.
   */
  private evaluateOsc(screen: string, hit: RawHit | undefined): void {
    const osc = this.osc;
    if (!osc || osc.state === 'clear') return;
    if (osc.state === 'working' && hit?.state === 'awaiting_approval') {
      this.commit('awaiting_approval', { id: hit.rule.id, text: hit.text }, undefined, hit.rule.detail ?? 'permission');
      return;
    }
    if (osc.state === 'working') {
      this.rememberWorkingCompletion(screen);
      this.commit('working', { id: 'codex-osc-working', text: 'state=working' });
      return;
    }
    if (osc.state === 'blocked') {
      const kind = osc.kind;
      const id = kind ? `codex-osc-blocked:kind=${kind}` : 'codex-osc-blocked';
      this.commit('awaiting_approval', { id, text: kind ? `kind=${kind}` : 'blocked' }, undefined, kind || 'permission');
      return;
    }
    if (osc.state === 'done' || (osc.state === 'idle' && this.current.state === 'turn_done')) {
      this.commit('turn_done', this.oscDoneMarker(screen), undefined, this.current.detail);
      return;
    }
    if (osc.state === 'idle') {
      this.commit('idle', { id: 'codex-osc-idle', text: 'state=idle' });
    }
  }

  private oscDoneMarker(screen: string): ScreenMarker {
    let text = 'state=done';
    const extra = this.freshCompletion(screen);
    if (extra) text = clip(`${text} | ${extra}`);
    return { id: 'codex-osc-done', text };
  }

  private completionText(screen: string): string | undefined {
    const completion = CLI_SCREEN_RULES[this.adapterId]?.completion;
    return completion ? lastMatch(completion, screen) : undefined;
  }

  /** Snapshot the line that is already on screen as this turn starts. */
  private rememberWorkingCompletion(screen: string): void {
    if (this.current.state === 'working') return;
    this.completionAtWorking = this.completionText(screen);
  }

  /**
   * Bottom-most completion line, unless it is the same text we saw when the
   * turn entered `working` — that one is still the previous turn.
   * A legitimately identical duration back-to-back then shows no extra
   * rather than a wrong one.
   */
  private freshCompletion(screen: string): string | undefined {
    const extra = this.completionText(screen);
    if (!extra || extra === this.completionAtWorking) return undefined;
    return extra;
  }

  private markerFor(hit: RawHit, screen: string, next: CliScreenState): ScreenMarker {
    let text = hit.text;
    if (next === 'turn_done') {
      const extra = this.freshCompletion(screen);
      if (extra) text = clip(`${text} | ${extra}`);
    }
    return { id: hit.rule.id, text };
  }

  private preview(raw: ScreenRuleState | undefined): CliScreenState {
    if (raw === 'working' || raw === 'awaiting_approval') return raw;
    if (raw === 'starting') return 'starting';
    if (raw === 'idle') {
      const done = this.workSinceIdle || this.current.state === 'turn_done';
      return done ? 'turn_done' : 'idle';
    }
    if (!this.seenLive) return 'starting';
    return 'unknown';
  }

  private applyFlags(raw: ScreenRuleState | undefined): void {
    if (raw === 'working' || raw === 'awaiting_approval') {
      this.workSinceIdle = true;
      this.seenLive = true;
      return;
    }
    if (raw === 'idle') {
      this.seenLive = true;
      this.workSinceIdle = false;
    }
  }

  private commit(state: CliScreenState, marker: ScreenMarker | undefined, exitCode?: number, detail?: string): void {
    if (state === this.current.state && exitCode === undefined) {
      const markerChanged = !!marker && (marker.id !== this.current.marker?.id || marker.text !== this.current.marker?.text);
      const detailChanged = detail !== this.current.detail;
      if (markerChanged || detailChanged) {
        this.current = { ...this.current, marker: marker ?? this.current.marker, detail };
      }
      return;
    }
    const previous = this.current.state;
    const next: ScreenSnapshot = {
      state,
      since: this.now().toISOString(),
      adapterId: this.adapterId,
      title: this.title || undefined,
      marker,
    };
    if (detail) next.detail = detail;
    if (exitCode !== undefined) next.exitCode = exitCode;
    if (state === 'unknown') next.previous = previous;
    this.current = next;
    try { this.onChange?.(this.snapshot(), previous); } catch { /* isolate */ }
  }
}

export function formatSeatStateLog(seatId: string, snapshot: ScreenSnapshot, previous: CliScreenState): string {
  const marker = snapshot.marker ? `${snapshot.marker.id}:"${snapshot.marker.text}"` : '';
  const detail = snapshot.detail ? ` detail=${snapshot.detail}` : '';
  return `[seat-state] seatId=${seatId} adapter=${snapshot.adapterId} state=${snapshot.state} prev=${previous} since=${snapshot.since}${detail} marker=${marker}`;
}

/** Injected by the daemon. Unset in tests, so classification has no log side effect. */
let seatStateLogger: ((line: string) => void) | undefined;

export function setSeatStateLogger(logger: ((line: string) => void) | undefined): void {
  seatStateLogger = logger;
}

export function logSeatState(seatId: string, snapshot: ScreenSnapshot, previous: CliScreenState): void {
  if (!seatStateLogger) return;
  try { seatStateLogger(formatSeatStateLog(seatId, snapshot, previous)); } catch { /* isolate */ }
}
