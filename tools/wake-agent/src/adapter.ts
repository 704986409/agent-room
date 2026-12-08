import { spawn } from 'node:child_process';
import { accessSync, chmodSync, closeSync, constants, mkdirSync, openSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, delimiter, dirname, join } from 'node:path';
import { assertNoForbiddenLaunchFlags } from './launchFlags.js';
import { existingDirectory, prepareWindowsSeatLaunch, splitPromptArg, stdinSubmitCommand, windowsConsoleSpawn } from './winlaunch.js';
import { shouldEmbedTerminal } from './terminalMode.js';
import { seatIdFromLogFile, spawnPtySession } from './pty.js';
import { homedir, tmpdir } from 'node:os';

/** Launcher adapter. Arguments below are the interactive CLI contracts (2026-10-21). */
export interface LaunchOptions {
  cwd: string;
  prompt: string;
  env: Record<string, string>;
  model: string;
  logFile?: string;
  /** Window title for the terminal emulator (interactive spawn). */
  title?: string;
  /**
   * argv: prompt is a CLI argument (direct / no terminal).
   * pty: daemon types the prompt and CR into the in-app PTY.
   * stdin: the visible system console launcher types the prompt and CR.
   */
  promptDelivery?: 'argv' | 'pty' | 'stdin';
  /** Set by launch() when promptDelivery is stdin. Spawners read this. */
  stdinSubmit?: boolean;
  /** User-supplied argv inserted before the prompt. Auto-approve flags are refused. */
  extraArgs?: readonly string[];
  /** Cursor cli-config approvalMode. `unrestricted` is refused. */
  approvalMode?: string;
}

export interface DetectResult {
  installed: boolean;
  version?: string;
  path?: string;
  /** stderr/stdout when the binary exists but `--version` failed. */
  detail?: string;
}

export interface LauncherAdapter {
  readonly id: string;
  readonly command: string;
  readonly models: readonly string[];
  /** Replace the allowlist with a live CLI list (process cache). Optional. */
  setModels?(models: readonly string[]): void;
  detect(): Promise<DetectResult>;
  launch(opts: LaunchOptions): Promise<{ pid: number; sessionId: string; exited: Promise<number> }>;
  resume(opts: LaunchOptions & { sessionId: string }): Promise<{ pid: number; exited: Promise<number> }>;
  /** Parse a session id from stdout (kept for tests / legacy headless probes). */
  parseSessionId(stdoutChunk: string): string | undefined;
  launchArgv(model: string, prompt: string, sessionId?: string): readonly string[];
  resumeArgv(sessionId: string, model: string, prompt: string): readonly string[];
}

export interface SpawnedProcess {
  pid: number;
  stdout: AsyncIterable<string>;
  exited: Promise<number>;
}

export interface ProcessSpawner {
  spawn(command: string, args: readonly string[], opts: {
    cwd: string;
    env: Record<string, string>;
    logFile?: string;
    /** Full prompt. On Windows it is written to a file and is not placed on the cmd line. */
    prompt?: string;
    /** System console: launcher writes the prompt and a CR to the CLI stdin. */
    stdinSubmit?: boolean;
    /**
     * When set, managed seats embed in the in-app PTY (any adapter id).
     * AGENT_ROOM_TERMINAL=system keeps the system console / wrapInTerminal path.
     */
    terminalTitle?: string;
    /** Managed seat adapter. Embedded PTYs use it to classify the CLI screen. */
    adapterId?: string;
  }): SpawnedProcess;
}

export type VersionProbe = (command: string) => Promise<DetectResult>;

function isCommandPath(command: string): boolean {
  return command.includes('/') || command.includes('\\') || /^[A-Za-z]:/.test(command);
}

/** Resolve a command via PATH. Absolute paths are returned when they are executable. */
export function resolveCommand(command: string, pathEnv: string = process.env.PATH ?? ''): string | undefined {
  const candidates = isCommandPath(command)
    ? [command]
    : pathEnv.split(delimiter).filter(Boolean).map(dir => join(dir, command));
  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch { /* try the next PATH entry */ }
  }
  return undefined;
}

export function rejectUnsafe(args: readonly string[]): void {
  args.forEach((arg, index) => {
    const isPromptArg = index === args.length - 1;
    void isPromptArg; // no YOLO exemption: --dangerously-* is always refused.
    if (arg === '--force' || arg === '--yolo' || arg === '--full-auto') throw new Error('launcher_unavailable');
    if (arg.startsWith('--dangerously')) throw new Error('launcher_unavailable');
    if (/(?:^|\s)(--yolo|--force|--full-auto|--dangerously[\w-]*)(?:\s|$)/i.test(arg)) {
      throw new Error('launcher_unavailable');
    }
  });
}

/** Same charset as `parseCursorListModels` / `parseAgyModels` slugs. */
const SAFE_MODEL_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;
const MAX_MODEL_TOKEN_LENGTH = 128;

/** Model strings are interpolated into CLI argv (`--model`, `-m`), so they must be a single safe token. */
export function isSafeModelToken(model: string): boolean {
  return model.length > 0 && model.length <= MAX_MODEL_TOKEN_LENGTH && SAFE_MODEL_TOKEN.test(model);
}

/**
 * Shared create/resume spawn check. An empty effective list disables the adapter
 * (Claude). Otherwise any safe token is allowed: hardcoded `models` arrays are
 * Host UI fallbacks, not a product allowlist.
 */
export function assertAllowedModel(models: readonly string[], model: string): void {
  if (models.length === 0 || !isSafeModelToken(model)) throw new Error('model_not_allowed');
}

export function sessionIdFromLines(buffer: string, pick: (value: unknown) => string | undefined): string | undefined {
  for (const part of buffer.split(/\r?\n/)) {
    const line = part.trim();
    if (!line) continue;
    try {
      const id = pick(JSON.parse(line) as unknown);
      if (id) return id;
    } catch { /* partial chunk or non-json noise */ }
  }
  return undefined;
}

function stringField(value: unknown, key: string): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const field = (value as Record<string, unknown>)[key];
  return typeof field === 'string' && field.length > 0 ? field : undefined;
}

function pickCodex(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  if (record.type !== 'thread.started') return undefined;
  return stringField(value, 'thread_id');
}

function pickInitSession(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  if (record.type !== 'system' || record.subtype !== 'init') return undefined;
  return stringField(value, 'session_id');
}

function pickAgy(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  if (record.event !== 'init') return undefined;
  return stringField(value, 'conversation_id');
}

function shellEscape(value: string): string {
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Escape for cmd.exe when building a single command line after `cmd /k` or `cmd /c`. */
export function windowsCmdEscape(value: string): string {
  // `%` expands inside quotes too; double it so a prompt cannot expand env vars.
  const escaped = value.replace(/%/g, '%%').replace(/"/g, '""');
  if (escaped === value && /^[A-Za-z0-9_./:@+=,\\-]+$/.test(value)) return value;
  return `"${escaped}"`;
}

/**
 * Windows managed seats open a console by default. `DISPLAY` is unset on
 * win32, so the Linux headless check must not force a hidden `cmd /c`.
 * `AGENT_ROOM_DIRECT_SPAWN=1` still skips the console (tests, probes).
 */
export function shouldDirectSpawn(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (env.AGENT_ROOM_DIRECT_SPAWN === '1') return true;
  if (env.AGENT_ROOM_DIRECT_SPAWN === '0') return false;
  if (platform === 'win32') return false;
  return !env.DISPLAY && !env.WAYLAND_DISPLAY;
}

/** Session `-c` override. Approves agent-room MCP tools without `--yolo` / `--full-auto`. */
export const CODEX_MANAGED_MCP_APPROVAL = 'mcp_servers.agent-room.default_tools_approval_mode="approve"';

/** Quiet Codex's "unstable features" stderr banner on managed launch/resume. */
export const CODEX_SUPPRESS_UNSTABLE_FEATURES_WARNING = 'suppress_unstable_features_warning=true';

/**
 * Codex MCP server keys we auto-approve + URL-override for managed seats.
 * Users may name the server `airoom-e2e` / `airoom` instead of `agent-room`.
 */
export const CODEX_MANAGED_MCP_NAMES = ['agent-room', 'airoom-e2e', 'airoom'] as const;

export function codexMcpApprovalArg(name: string): string {
  return `mcp_servers.${name}.default_tools_approval_mode="approve"`;
}

/**
 * Point this process at the paired room server.
 * `~/.codex/config.toml` often names a different host; a managed seat must not follow it.
 * Prefer {@link codexMcpShimOverrides} when AGENT_ROOM_MCP_SHIM_URL is set — remote
 * HTTP MCP cannot read AGENT_ROOM_SEAT_KEY, so Quiet never sleeps if the model sends managed:{}.
 */
export function codexMcpUrlArg(server: string | undefined, name = 'agent-room'): string | undefined {
  const base = server?.trim().replace(/\/+$/, '');
  if (!base || !/^https?:\/\/[^\s"'\\]+$/i.test(base)) return undefined;
  return `mcp_servers.${name}.url="${base}/mcp"`;
}

/** Escape a path/command for Codex `-c` TOML basic strings. */
export function codexTomlBasicString(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/**
 * Local HTTP MCP seat-key shim overrides for one server name.
 *
 * Codex rejects mixing `url` (even empty) with stdio `command`/`args`
 * ("url is not supported for stdio"). Keep transport as HTTP and point
 * url at the daemon's loopback `/mcp-shim`, which injects seatKey from
 * the Bearer token (AGENT_ROOM_SEAT_KEY).
 */
export function codexMcpShimOverrides(
  shimUrl: string,
  name = 'agent-room',
): string[] {
  const url = shimUrl.trim().replace(/\/+$/, '');
  if (!url) return [];
  if (/[\r\n\0]/.test(url) || url.length > 512) return [];
  // Loopback only — never send seatKey bearer to a remote host via this path.
  if (!/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|\?|#|$)/i.test(url)) return [];
  return [
    `mcp_servers.${name}.url=${codexTomlBasicString(url)}`,
    `mcp_servers.${name}.bearer_token_env_var="AGENT_ROOM_SEAT_KEY"`,
  ];
}

/**
 * Mark a directory trusted for this Codex process so the "trust this folder?"
 * gate does not block managed seats whose cwd is under the install tree.
 * Does not change MCP/YOLO policy — project trust only.
 */
export function codexProjectTrustArg(dir: string | undefined): string | undefined {
  const raw = dir?.trim();
  if (!raw) return undefined;
  // Reject junk that would break -c parsing or look like a flag injection.
  if (/[\r\n\0]/.test(raw) || raw.length > 512) return undefined;
  const escaped = raw.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return `projects."${escaped}".trust_level="trusted"`;
}

/** Extra argv inserted before the prompt when `AGENT_ROOM_MANAGED=1`. */
export function managedApprovalArgs(adapterId: string, env?: Record<string, string>): readonly string[] {
  if (adapterId === 'codex') {
    const args: string[] = ['-c', CODEX_SUPPRESS_UNSTABLE_FEATURES_WARNING];
    for (const name of CODEX_MANAGED_MCP_NAMES) {
      args.push('-c', codexMcpApprovalArg(name));
    }
    const shimUrl = env?.AGENT_ROOM_MCP_SHIM_URL?.trim();
    const server = env?.AGENT_ROOM_SERVER || env?.AGENT_ROOM_BASE_URL;
    if (shimUrl) {
      for (const name of CODEX_MANAGED_MCP_NAMES) {
        for (const override of codexMcpShimOverrides(shimUrl, name)) {
          args.push('-c', override);
        }
      }
    } else {
      for (const name of CODEX_MANAGED_MCP_NAMES) {
        const url = codexMcpUrlArg(server, name);
        if (url) args.push('-c', url);
      }
    }
    // Pre-trust seat/rooms cwd so Windows elevated sandbox + trust prompt do not
    // strand firstRun when the working directory is under D:\Agent Room\rooms.
    const seen = new Set<string>();
    // CODEX_HOME already trusts only the seat workdir. Do not also trust the
    // rooms parent, which contains every other seat.
    const trustDirs = env?.CODEX_HOME?.trim()
      ? [env.AGENT_ROOM_SEAT_DIR]
      : [env?.AGENT_ROOM_SEAT_DIR, env?.AGENT_ROOM_ROOMS_DIR];
    for (const dir of trustDirs) {
      const trust = codexProjectTrustArg(dir);
      if (!trust || seen.has(trust)) continue;
      seen.add(trust);
      args.push('-c', trust);
    }
    return args;
  }
  // --approve-mcps skips the MCP server connect prompt only.
  // Tool calls are pre-authorized by the seat `.cursor/cli.json` allow entry
  // `Mcp(<alias>:*)`. Do not pass --yolo/--force; those allow commands unless
  // denied and are not how MCP tools are allowlisted.
  if (adapterId === 'cursor-agent') return ['--approve-mcps'];
  return [];
}

export interface CommandSpawn {
  command: string;
  args: string[];
  windowsHide: boolean;
  /** Args are already a cmd.exe command line; Node must not quote them again. */
  windowsVerbatimArguments?: boolean;
}

/**
 * One command line for `cmd.exe /d /s /c`.
 * `/s` strips the first and last quote, so the extra pair keeps quotes around
 * paths that contain spaces (`D:\Agent Room\...`).
 */
export function winCmdLine(command: string, args: readonly string[]): string {
  const inner = [windowsCmdEscape(command), ...args.map(windowsCmdEscape)].join(' ');
  return `"${inner}"`;
}

/**
 * File and argv for `child_process.spawn`.
 * Windows `.cmd`/`.bat` must go through `cmd.exe`; a direct spawn returns EINVAL.
 */
export function spawnCommand(
  command: string,
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): CommandSpawn {
  if (platform === 'win32' && /\.(cmd|bat)$/i.test(command)) {
    return {
      command: env.ComSpec || env.comspec || 'cmd.exe',
      args: ['/d', '/s', '/c', winCmdLine(command, args)],
      windowsHide: true,
      windowsVerbatimArguments: true,
    };
  }
  return {
    command,
    args: [...args],
    windowsHide: platform === 'win32',
  };
}

/**
 * Open the CLI in a visible terminal so the user can approve tools.
 * - Linux: xfce4-terminal / x-terminal-emulator when DISPLAY is set
 * - Windows: `command` is a launcher `.cmd`. Args are not placed on the cmd line.
 * - Otherwise: spawn the CLI directly (tests / no display)
 */
export function wrapInTerminal(
  command: string,
  args: readonly string[],
  title: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): CommandSpawn {
  if (platform === 'win32') {
    return windowsConsoleSpawn(command, env.ComSpec || env.comspec || 'cmd.exe');
  }

  const line = [command, ...args.map(shellEscape)].join(' ');
  const xfce = resolveCommand('xfce4-terminal');
  if (xfce && (process.env.DISPLAY || process.env.WAYLAND_DISPLAY)) {
    return { command: xfce, args: ['--title', title, '--disable-server', '-e', line], windowsHide: false };
  }
  const xterm = resolveCommand('x-terminal-emulator');
  if (xterm && (process.env.DISPLAY || process.env.WAYLAND_DISPLAY)) {
    return { command: xterm, args: ['-T', title, '-e', 'bash', '-lc', line], windowsHide: false };
  }
  return { command, args: [...args], windowsHide: false };
}

export interface SessionWaiter {
  (input: { cwd: string; sinceMs: number; timeoutMs?: number; home?: string; codexHome?: string }): Promise<string>;
}

export function waitForCodexSession(input: { cwd: string; sinceMs: number; timeoutMs?: number; home?: string; codexHome?: string }): Promise<string> {
  const home = input.home ?? homedir();
  const timeoutMs = input.timeoutMs ?? 30_000;
  const deadline = Date.now() + timeoutMs;
  const codexHome = input.codexHome?.trim();
  const sessionsRoot = codexHome ? join(codexHome, 'sessions') : join(home, '.codex', 'sessions');
  return new Promise((resolve, reject) => {
    const tick = () => {
      try {
        const found = newestCodexSessionId(sessionsRoot, input.sinceMs);
        if (found) { resolve(found); return; }
      } catch { /* keep polling */ }
      if (Date.now() >= deadline) {
        reject(new Error('launcher_unavailable'));
        return;
      }
      setTimeout(tick, 100);
    };
    tick();
  });
}

/** Newest rollout-* file whose mtime is >= sinceMs. Filename embeds the session id. */
export function newestCodexSessionId(sessionsRoot: string, sinceMs: number): string | undefined {
  let best: { id: string; mtime: number } | undefined;
  const years = safeList(sessionsRoot);
  for (const year of years) {
    const yearDir = join(sessionsRoot, year);
    for (const month of safeList(yearDir)) {
      const monthDir = join(yearDir, month);
      for (const day of safeList(monthDir)) {
        const dayDir = join(monthDir, day);
        for (const name of safeList(dayDir)) {
          const match = /^rollout-.*-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i.exec(name);
          if (!match) continue;
          const path = join(dayDir, name);
          let mtime = 0;
          try { mtime = statSync(path).mtimeMs; } catch { continue; }
          if (mtime + 1000 < sinceMs) continue;
          if (!best || mtime > best.mtime) best = { id: match[1]!, mtime };
        }
      }
    }
  }
  return best?.id;
}

export function waitForAgyConversation(input: { cwd: string; sinceMs: number; timeoutMs?: number; home?: string }): Promise<string> {
  const home = input.home ?? homedir();
  const timeoutMs = input.timeoutMs ?? 30_000;
  const deadline = Date.now() + timeoutMs;
  const cache = join(home, '.gemini', 'antigravity-cli', 'cache', 'last_conversations.json');
  const dir = join(home, '.gemini', 'antigravity-cli', 'conversations');
  const cwdKey = input.cwd.replace(/\/$/, '') || input.cwd;
  return new Promise((resolve, reject) => {
    const tick = () => {
      try {
        const raw = readFileSync(cache, 'utf8');
        const map = JSON.parse(raw) as Record<string, string>;
        const id = map[cwdKey] ?? map[input.cwd];
        if (id && /^[0-9a-f-]{36}$/i.test(id)) {
          // Prefer ids whose db appeared after sinceMs; fall back to map entry.
          try {
            const mtime = statSync(join(dir, `${id}.db`)).mtimeMs;
            if (mtime + 1000 >= input.sinceMs) { resolve(id); return; }
          } catch {
            resolve(id);
            return;
          }
        }
        const newest = newestAgyConversationId(dir, input.sinceMs);
        if (newest) { resolve(newest); return; }
      } catch { /* keep polling */ }
      if (Date.now() >= deadline) {
        reject(new Error('launcher_unavailable'));
        return;
      }
      setTimeout(tick, 100);
    };
    tick();
  });
}

export function newestAgyConversationId(dir: string, sinceMs: number): string | undefined {
  let best: { id: string; mtime: number } | undefined;
  for (const name of safeList(dir)) {
    const match = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.db$/i.exec(name);
    if (!match) continue;
    let mtime = 0;
    try { mtime = statSync(join(dir, name)).mtimeMs; } catch { continue; }
    if (mtime + 1000 < sinceMs) continue;
    if (!best || mtime > best.mtime) best = { id: match[1]!, mtime };
  }
  return best?.id;
}

function safeList(dir: string): string[] {
  try { return readdirSync(dir); } catch { return []; }
}

export type CreateChat = (cwd?: string, env?: NodeJS.ProcessEnv) => Promise<string>;

/** `cursor-agent create-chat` prints a UUID and exits. Used so interactive launch already has a session id. */
export function cursorCreateChat(command = 'cursor-agent', timeoutMs = 15_000, cwd?: string, env?: NodeJS.ProcessEnv): Promise<string> {
  const resolved = resolveCommand(command) ?? command;
  return new Promise((resolve, reject) => {
    const spec = spawnCommand(resolved, ['create-chat']);
    const child = spawn(spec.command, spec.args, {
      cwd,
      env: env ? { ...process.env, ...env } : undefined,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: spec.windowsHide,
      ...(spec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
    let output = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error('launcher_unavailable')); }, timeoutMs);
    child.stdout?.on('data', chunk => { output += String(chunk); });
    child.stderr?.on('data', chunk => { output += String(chunk); });
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('exit', code => {
      clearTimeout(timer);
      const match = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(output);
      if (code === 0 && match) resolve(match[1]!);
      else reject(new Error('launcher_unavailable'));
    });
  });
}

interface AdapterDefinition {
  id: string;
  command: string;
  models: readonly string[];
  /** Interactive launch argv. sessionId is set when the adapter pre-allocates one (Cursor). */
  launchArgs(model: string, prompt: string, sessionId?: string): string[];
  resumeArgs(sessionId: string, model: string, prompt: string): string[];
  pick(value: unknown): string | undefined;
}

export interface AdapterOptions {
  command?: string;
  probe?: VersionProbe;
  detectTimeoutMs?: number;
  createChat?: CreateChat;
  waitCodexSession?: SessionWaiter;
  waitAgyConversation?: SessionWaiter;
  /** Skip terminal wrapping (unit tests that assert agent argv directly). Default false. */
  directSpawn?: boolean;
}

export class CliAdapter implements LauncherAdapter {
  readonly id: string;
  readonly command: string;
  private liveModels: string[] | undefined;
  private readonly probe?: VersionProbe;
  private readonly detectTimeoutMs: number;
  private readonly createChat?: CreateChat;
  private readonly waitCodexSession: SessionWaiter;
  private readonly waitAgyConversation: SessionWaiter;
  private readonly directSpawn: boolean;
  /** Absolute path from the last successful detect (installers often land outside PATH). */
  private resolvedCommand?: string;

  constructor(
    private readonly spawner: ProcessSpawner,
    private readonly definition: AdapterDefinition,
    options: AdapterOptions = {},
  ) {
    this.id = definition.id;
    this.command = options.command ?? definition.command;
    this.probe = options.probe;
    this.detectTimeoutMs = options.detectTimeoutMs ?? 5_000;
    this.createChat = options.createChat;
    this.waitCodexSession = options.waitCodexSession ?? (input => waitForCodexSession(input));
    this.waitAgyConversation = options.waitAgyConversation ?? (input => waitForAgyConversation(input));
    this.directSpawn = options.directSpawn ?? false;
  }

  get models(): readonly string[] {
    return this.liveModels ?? this.definition.models;
  }

  setModels(models: readonly string[]): void {
    const clean = models.map(m => m.trim()).filter(Boolean);
    this.liveModels = clean.length ? clean : undefined;
  }

  launchArgv(model: string, prompt: string, sessionId?: string): readonly string[] {
    return this.definition.launchArgs(model, prompt, sessionId);
  }

  resumeArgv(sessionId: string, model: string, prompt: string): readonly string[] {
    return this.definition.resumeArgs(sessionId, model, prompt);
  }

  parseSessionId(stdoutChunk: string): string | undefined {
    return sessionIdFromLines(stdoutChunk, value => this.definition.pick(value));
  }

  async detect(): Promise<DetectResult> {
    if (this.probe) return this.probe(this.command);
    const result = await detectCli({
      id: this.id,
      command: this.definition.command,
      timeoutMs: this.detectTimeoutMs,
    });
    this.resolvedCommand = result.installed && result.path ? result.path : undefined;
    return result;
  }

  private executable(): string {
    return this.resolvedCommand ?? this.command;
  }

  async launch(opts: LaunchOptions): Promise<{ pid: number; sessionId: string; exited: Promise<number> }> {
    this.assertModel(opts.model);
    assertNoForbiddenLaunchFlags(this.id, [opts.prompt, ...(opts.extraArgs ?? [])], { approvalMode: opts.approvalMode });
    let sessionId: string | undefined;
    if (this.id === 'cursor-agent') {
      const create = this.createChat ?? ((dir?: string, env?: NodeJS.ProcessEnv) => cursorCreateChat(this.executable(), 15_000, dir, env));
      sessionId = await create(opts.cwd, opts.env);
    }
    const delivery = opts.promptDelivery ?? 'argv';
    const argvPrompt = delivery === 'argv' ? opts.prompt : '';
    const args = this.withManaged(this.launchArgv(opts.model, argvPrompt, sessionId), opts.env, opts.extraArgs);
    assertNoForbiddenLaunchFlags(this.id, args, { approvalMode: opts.approvalMode });
    rejectUnsafe(args);
    const sinceMs = Date.now();
    const child = this.spawnInteractive(args, {
      ...opts,
      prompt: delivery === 'stdin' ? opts.prompt : argvPrompt,
      stdinSubmit: delivery === 'stdin',
    });
    if (!sessionId) {
      if (this.id === 'codex') sessionId = await this.waitCodexSession({ cwd: opts.cwd, sinceMs, codexHome: opts.env.CODEX_HOME });
      else if (this.id === 'agy') sessionId = await this.waitAgyConversation({ cwd: opts.cwd, sinceMs, home: opts.env.AGENT_ROOM_AGY_HOME });
      else {
        // Headless-style parse kept as last resort for adapters that still emit JSON.
        sessionId = await readSession(child, chunk => this.parseSessionId(chunk));
      }
    }
    return { pid: child.pid, sessionId, exited: child.exited };
  }

  async resume(opts: LaunchOptions & { sessionId: string }): Promise<{ pid: number; exited: Promise<number> }> {
    this.assertModel(opts.model);
    const args = this.withManaged(this.resumeArgv(opts.sessionId, opts.model, opts.prompt), opts.env, opts.extraArgs);
    assertNoForbiddenLaunchFlags(this.id, args, { approvalMode: opts.approvalMode });
    rejectUnsafe(args);
    const child = this.spawnInteractive(args, opts);
    return { pid: child.pid, exited: child.exited };
  }

  private withManaged(args: readonly string[], env: Record<string, string>, userArgs?: readonly string[]): string[] {
    const extra: string[] = [];
    if (this.id === 'agy') {
      const settings = env.AGENT_ROOM_AGY_SETTINGS?.trim();
      if (settings && !/[\r\n\0]/.test(settings)) extra.push('--settings', settings);
    }
    if (env.AGENT_ROOM_MANAGED === '1') extra.push(...managedApprovalArgs(this.id, env));
    if (userArgs?.length) extra.push(...userArgs);
    if (extra.length === 0) return [...args];
    const last = args[args.length - 1] ?? '';
    const lastIsPrompt = last !== '' && !last.startsWith('-');
    if (!lastIsPrompt) return [...args, ...extra];
    return [...args.slice(0, -1), ...extra, last];
  }

  private spawnInteractive(args: readonly string[], opts: LaunchOptions): SpawnedProcess {
    const title = opts.title ?? `Agent Room · ${this.id}`;
    const command = this.executable();
    if (this.directSpawn) {
      return this.spawner.spawn(command, args, { ...opts, terminalTitle: undefined, adapterId: this.id });
    }
    return this.spawner.spawn(command, args, { ...opts, terminalTitle: title, adapterId: this.id });
  }

  private assertModel(model: string): void {
    assertAllowedModel(this.models, model);
  }
}

async function readSession(child: SpawnedProcess, parse: (chunk: string) => string | undefined): Promise<string> {
  let combined = '';
  for await (const chunk of child.stdout) {
    combined += chunk;
    const sessionId = parse(combined);
    if (sessionId) return sessionId;
  }
  throw new Error('launcher_unavailable');
}

const codexModelArgs = (model: string): string[] => (model && model !== 'default' ? ['-m', model] : []);

/** Interactive Codex TUI (no `exec`, no `--json`). */
const CODEX: AdapterDefinition = {
  id: 'codex',
  command: 'codex',
  // Verified with ChatGPT-account Codex (gpt-6.1-sol → 400 not supported).
  // 'default' = no -m, use the model from ~/.codex/config.toml.
  models: ['default', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-sol'],
  launchArgs: (model, prompt) => [...codexModelArgs(model), prompt],
  resumeArgs: (sessionId, model, prompt) => ['resume', sessionId, ...codexModelArgs(model), prompt],
  pick: pickCodex,
};

/** Interactive Cursor agent. Session id comes from `create-chat` before spawn. */
const CURSOR: AdapterDefinition = {
  id: 'cursor-agent',
  command: 'cursor-agent',
  models: ['grok-4.7-high', 'grok-4.7'],
  launchArgs: (model, prompt, sessionId) => {
    if (!sessionId) throw new Error('launcher_unavailable');
    const args = ['--resume', sessionId, '--model', model, '--trust'];
    if (prompt) args.push(prompt);
    return args;
  },
  resumeArgs: (sessionId, model, prompt) => {
    const args = ['--resume', sessionId, '--model', model, '--trust'];
    if (prompt) args.push(prompt);
    return args;
  },
  pick: pickInitSession,
};

/** Interactive Antigravity (`-i` / --prompt-interactive). */
const AGY: AdapterDefinition = {
  id: 'agy',
  command: 'agy',
  models: ['gemini-3.8-flash-high'],
  // accept-edits stays. `auto` approves every tool and is refused before spawn.
  launchArgs: (model, prompt) => {
    const mode = process.env.AGENT_ROOM_AGY_MODE;
    const args = ['-i', prompt, '--model', model];
    if (mode === 'accept-edits' || mode === 'auto') args.push('--mode', mode);
    return args;
  },
  resumeArgs: (sessionId, model, prompt) => {
    const mode = process.env.AGENT_ROOM_AGY_MODE;
    const args = ['-i', prompt, '--model', model, '--conversation', sessionId];
    if (mode === 'accept-edits' || mode === 'auto') args.push('--mode', mode);
    return args;
  },
  pick: pickAgy,
};

/** Claude interactive form kept for completeness; allowlist empty → launch refused. */
const CLAUDE: AdapterDefinition = {
  id: 'claude',
  command: 'claude',
  models: [],
  launchArgs: (model, prompt) => ['--model', model, prompt],
  resumeArgs: (sessionId, model, prompt) => ['--resume', sessionId, '--model', model, prompt],
  pick: pickInitSession,
};

export class CodexCliAdapter extends CliAdapter {
  constructor(spawner: ProcessSpawner, options: AdapterOptions = {}) {
    super(spawner, CODEX, options);
  }
}

export function createCursorAdapter(spawner: ProcessSpawner, options: AdapterOptions = {}): CliAdapter {
  return new CliAdapter(spawner, CURSOR, options);
}

export function createAgyAdapter(spawner: ProcessSpawner, options: AdapterOptions = {}): CliAdapter {
  return new CliAdapter(spawner, AGY, options);
}

export function createClaudeAdapter(spawner: ProcessSpawner, options: AdapterOptions = {}): CliAdapter {
  return new CliAdapter(spawner, CLAUDE, options);
}

export function createDefaultAdapters(spawner: ProcessSpawner = nodeSpawner(), options: AdapterOptions = {}): Map<string, LauncherAdapter> {
  return new Map<string, LauncherAdapter>([
    ['codex', new CodexCliAdapter(spawner, options)],
    ['cursor-agent', createCursorAdapter(spawner, options)],
    ['agy', createAgyAdapter(spawner, options)],
    ['claude', createClaudeAdapter(spawner, options)],
  ]);
}

/** True when PATH resolved a Microsoft Store / WindowsApps execution alias. */
export function isWindowsAppsPath(path: string | undefined): boolean {
  if (!path) return false;
  return /(?:^|[\\/])WindowsApps(?:[\\/]|$)/i.test(path);
}

/** OpenAI desktop Codex `bin/<hash>/codex.exe` installs (newest mtime first). */
export function openAiCodexExeCandidates(home = homedir(), env: NodeJS.ProcessEnv = process.env): string[] {
  const local = env.LOCALAPPDATA || join(home, 'AppData', 'Local');
  const root = join(local, 'OpenAI', 'Codex', 'bin');
  let entries: string[] = [];
  try {
    entries = readdirSync(root);
  } catch {
    return [];
  }
  const ranked = entries
    .map(name => {
      const file = join(root, name, 'codex.exe');
      try {
        const st = statSync(file);
        if (!st.isFile()) return undefined;
        return { file, mtime: st.mtimeMs };
      } catch {
        return undefined;
      }
    })
    .filter((item): item is { file: string; mtime: number } => !!item)
    .sort((a, b) => b.mtime - a.mtime);
  return ranked.map(item => item.file);
}

/** Directories installers use when they do not update the daemon PATH. */
export function extraCliBinDirs(home = homedir(), platform = process.platform, env: NodeJS.ProcessEnv = process.env): string[] {
  const dirs = [join(home, '.local', 'bin')];
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA || join(home, 'AppData', 'Local');
    const roaming = env.APPDATA || join(home, 'AppData', 'Roaming');
    dirs.push(join(local, 'cursor-agent'), join(roaming, 'npm'));
    // Desktop-launched daemons often miss nvm in PATH; still find npm global shims.
    const nvmSymlink = env.NVM_SYMLINK?.trim();
    if (nvmSymlink) dirs.push(nvmSymlink);
    for (const guess of ['C:\\nvm4w\\nodejs', 'C:\\Program Files\\nodejs']) {
      dirs.push(guess);
    }
  }
  return dirs;
}

/** PATH names first, then absolute install locations. `cursor-agent` also tries `agent`. */
export function commandCandidates(
  id: string,
  command: string,
  home = homedir(),
  platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const bases = [command];
  if (id === 'cursor-agent' && command !== 'agent') bases.push('agent');
  const names: string[] = [];
  for (const name of bases) {
    names.push(name);
    if (platform === 'win32' && !/\.(cmd|exe|bat)$/i.test(name)) {
      names.push(`${name}.cmd`, `${name}.exe`);
    }
  }
  const preferred: string[] = [];
  if (platform === 'win32' && id === 'codex') {
    // Prefer real binaries over Microsoft Store `WindowsApps\codex.cmd` aliases.
    preferred.push(...openAiCodexExeCandidates(home, env));
  }
  const absolute: string[] = [];
  for (const name of names) {
    if (isCommandPath(name)) continue;
    for (const dir of extraCliBinDirs(home, platform, env)) absolute.push(join(dir, name));
  }
  // Absolute preferred exes / installer dirs before bare PATH names so a Store
  // alias earlier on PATH does not win detect.
  return [...preferred, ...absolute, ...names];
}

/**
 * `--version` probe that also sees installer paths (`~/.local/bin`, Windows cursor-agent / npm).
 * A broken binary on PATH does not hide a working copy in those directories.
 */
export async function detectCli(options: {
  id: string;
  command: string;
  timeoutMs?: number;
  home?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  pathEnv?: string;
}): Promise<DetectResult> {
  const home = options.home ?? homedir();
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const timeoutMs = options.timeoutMs ?? 5_000;
  const basePath = options.pathEnv ?? env.PATH ?? '';
  const extra = extraCliBinDirs(home, platform, env).filter(Boolean).join(delimiter);
  const pathEnv = [extra, basePath].filter(Boolean).join(delimiter);
  let broken: DetectResult | undefined;
  let windowsApps: DetectResult | undefined;
  const seen = new Set<string>();
  for (const candidate of commandCandidates(options.id, options.command, home, platform, env)) {
    const result = await probeVersion(candidate, timeoutMs, isCommandPath(candidate) ? undefined : pathEnv);
    if (result.path) {
      const key = result.path.replace(/\\/g, '/').toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
    }
    if (result.installed) {
      // Store aliases often only `call` another .cmd; keep looking for a real exe.
      if (isWindowsAppsPath(result.path)) {
        if (!windowsApps) windowsApps = result;
        continue;
      }
      return result;
    }
    if (result.path && !broken) broken = result;
  }
  return windowsApps ?? broken ?? { installed: false };
}

function clipProbe(text: string): string {
  const clean = text.trim();
  if (clean.length <= 500) return clean;
  return `${clean.slice(0, 500)}…`;
}

/** Windows `.cmd` shims need cmd.exe; `spawn` without a shell returns EINVAL. */
function spawnVersionProbe(resolved: string) {
  const spec = spawnCommand(resolved, ['--version']);
  return spawn(spec.command, spec.args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: spec.windowsHide,
    ...(spec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
  });
}

/** `<cmd> --version` with a timeout. No model flag is passed. */
export function probeVersion(command: string, timeoutMs = 5_000, pathEnv?: string): Promise<DetectResult> {
  const resolved = resolveCommand(command, pathEnv);
  if (!resolved) return Promise.resolve({ installed: false });
  return new Promise(resolve => {
    const child = spawnVersionProbe(resolved);
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (result: DetectResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      child.kill();
      finish({ installed: false, path: resolved, detail: 'timeout' });
    }, timeoutMs);
    child.stdout?.on('data', chunk => { stdout += String(chunk); });
    child.stderr?.on('data', chunk => { stderr += String(chunk); });
    child.on('error', error => {
      finish({ installed: false, path: resolved, detail: clipProbe(error instanceof Error ? error.message : 'spawn_failed') });
    });
    child.on('exit', code => {
      const combined = stdout.trim() || stderr.trim();
      if (code === 0) {
        const version = combined.split('\n')[0]?.trim();
        finish({ installed: true, version: version || undefined, path: resolved });
      } else {
        finish({ installed: false, path: resolved, detail: clipProbe(stderr.trim() || stdout.trim() || `exit ${code ?? 1}`) });
      }
    });
  });
}

function tailLog(path: string, stopped: () => boolean): AsyncIterable<string> {
  return {
    async *[Symbol.asyncIterator]() {
      const handle = await open(path, 'r');
      let position = 0;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        for (;;) {
          const stat = await handle.stat();
          if (stat.size > position) {
            const length = Number(stat.size - position);
            const buffer = Buffer.alloc(length);
            const read = await handle.read(buffer, 0, length, position);
            position += read.bytesRead;
            if (read.bytesRead > 0) yield buffer.subarray(0, read.bytesRead).toString('utf8');
          } else if (stopped()) {
            return;
          } else {
            await new Promise<void>(resolve => { timer = setTimeout(resolve, 40); });
            if (timer) clearTimeout(timer);
            timer = undefined;
          }
        }
      } finally {
        if (timer) clearTimeout(timer);
        await handle.close();
      }
    },
  };
}

function windowsSeatConsole(
  command: string,
  args: readonly string[],
  opts: { cwd: string; env: Record<string, string>; prompt?: string; terminalTitle?: string; stdinSubmit?: boolean },
  logFile: string,
): CommandSpawn {
  const split = opts.stdinSubmit
    ? { args: [...args], promptIndex: -1 }
    : splitPromptArg(args, opts.prompt ?? '');
  const seatId = basename(logFile).replace(/\.log$/i, '') || 'seat';
  return prepareWindowsSeatLaunch({
    directory: dirname(logFile),
    seatId,
    command,
    args: split.args,
    promptIndex: split.promptIndex,
    prompt: opts.prompt ?? '',
    stdinSubmit: opts.stdinSubmit,
    cwd: opts.cwd,
    env: opts.env,
    nodePath: process.execPath,
    title: opts.terminalTitle,
    comspec: process.env.ComSpec || process.env.comspec || 'cmd.exe',
  }).spawn;
}

/**
 * ConPTY cannot CreateProcess a `.cmd` shim (nvm's codex.cmd / cursor-agent.cmd).
 * That returns ERROR_BAD_NETPATH, which Windows shows as 找不到网络路径.
 * Spawn bundled node.exe and let seat-launch.mjs resolve the shim to a real exe.
 */
export function embeddedSeatCommand(
  command: string,
  args: readonly string[],
  opts: { cwd: string; env: Record<string, string>; prompt?: string; terminalTitle?: string },
  logFile: string,
  platform: NodeJS.Platform = process.platform,
): { command: string; args: readonly string[] } {
  if (platform !== 'win32') return { command, args };
  const split = splitPromptArg(args, opts.prompt ?? '');
  const seatId = basename(logFile).replace(/\.log$/i, '') || 'seat';
  const prepared = prepareWindowsSeatLaunch({
    directory: dirname(logFile),
    seatId,
    command,
    args: split.args,
    promptIndex: split.promptIndex,
    prompt: opts.prompt ?? '',
    cwd: existingDirectory(opts.cwd),
    env: opts.env,
    nodePath: process.execPath,
    title: opts.terminalTitle,
    comspec: process.env.ComSpec || process.env.comspec || 'cmd.exe',
  });
  return { command: prepared.node.command, args: prepared.node.args };
}

/**
 * Spawns an interactive CLI. When `terminalTitle` is set and a terminal emulator
 * is available, opens a visible window so the user can approve tool permissions.
 * stdout/stderr of the terminal (or CLI) still append to a 0600 log file.
 */

/**
 * Testable decision for managed interactive spawn (no side effects).
 * Adapter-agnostic: a terminalTitle embeds unless AGENT_ROOM_TERMINAL=system.
 */
export type ManagedSpawnKind = 'embedded' | 'system-wrap' | 'direct';

export function resolveManagedSpawnKind(
  opts: { terminalTitle?: string },
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): ManagedSpawnKind {
  if (!opts.terminalTitle) return 'direct';
  if (shouldEmbedTerminal(opts, env)) return 'embedded';
  // Mirror nodeSpawner system path: wrap when title set (Windows always; Linux if display).
  if (platform === 'win32') return 'system-wrap';
  if (shouldDirectSpawn(env, platform)) return 'direct';
  return 'system-wrap';
}

export function nodeSpawner(): ProcessSpawner {
  return {
    spawn(command, args, opts) {
      const logFile = opts.logFile ?? join(tmpdir(), `agent-room-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.log`);
      const logDir = dirname(logFile);
      mkdirSync(logDir, { recursive: true, mode: 0o700 });
      if (opts.logFile) chmodSync(logDir, 0o700);

      // Embedded managed seat: real PTY (Unix / ConPTY), not system CMD / xfce4-terminal.
      if (shouldEmbedTerminal(opts)) {
        const seatId = seatIdFromLogFile(opts.logFile) ?? `seat-${process.pid}-${Date.now()}`;
        const cwd = existingDirectory(opts.cwd);
        // ConPTY cannot execute npm/Cursor .cmd shims as a native process, and
        // passing the multiline prompt through cmd.exe splits it into commands.
        // Use the same UTF-8 prompt-file launcher as the system console path.
        const embedded = embeddedSeatCommand(command, args, { ...opts, cwd }, logFile);
        const session = spawnPtySession({
          seatId,
          command: embedded.command,
          args: embedded.args,
          cwd,
          env: opts.env,
          logFile,
          adapterId: opts.adapterId,
        });
        return {
          pid: session.pid,
          stdout: {
            async *[Symbol.asyncIterator]() {
              const queue: string[] = [];
              let wake: (() => void) | undefined;
              let done = false;
              const unsub = session.onData(chunk => {
                queue.push(chunk);
                wake?.();
              });
              void session.exited.then(() => { done = true; wake?.(); });
              try {
                for (;;) {
                  if (queue.length === 0) {
                    if (done) return;
                    await new Promise<void>(resolve => { wake = resolve; });
                    wake = undefined;
                    continue;
                  }
                  yield queue.shift()!;
                }
              } finally {
                unsub();
              }
            },
          },
          exited: session.exited,
        };
      }

      const fd = openSync(logFile, 'a', 0o600);
      chmodSync(logFile, 0o600);
      // Interactive Windows consoles must not be CREATE_NO_WINDOW, and must not
      // have their stdio stolen by the log file (that blanks the TUI).
      // The prompt is a file. cmd.exe only runs the launcher, so newlines in the
      // prompt cannot split the command.
      const interactiveWin = process.platform === 'win32' && Boolean(opts.terminalTitle);
      const consoleSubmit = opts.stdinSubmit === true && Boolean(opts.prompt) && !shouldEmbedTerminal(opts);
      let wrapped: CommandSpawn;
      if (consoleSubmit && !interactiveWin) {
        const launch = stdinSubmitCommand({
          directory: logDir,
          command,
          args,
          prompt: opts.prompt ?? '',
          cwd: existingDirectory(opts.cwd),
          env: opts.env,
        });
        wrapped = opts.terminalTitle
          ? wrapInTerminal(launch.command, launch.args, opts.terminalTitle)
          : { command: launch.command, args: launch.args, windowsHide: false };
      } else if (interactiveWin) {
        wrapped = windowsSeatConsole(command, args, opts, logFile);
      } else if (opts.terminalTitle) {
        wrapped = wrapInTerminal(command, args, opts.terminalTitle);
      } else {
        wrapped = spawnCommand(command, args);
      }
      // Record the intended agent argv for diagnostics (never secrets).
      try {
        writeFileSync(logFile, `# spawn ${wrapped.command} ${JSON.stringify(wrapped.args)}\n`, { flag: 'a', mode: 0o600 });
      } catch { /* log best-effort */ }
      const child = spawn(wrapped.command, wrapped.args, {
        cwd: existingDirectory(opts.cwd),
        env: { ...process.env, ...opts.env },
        // Windows: detached gives the seat its own visible console. Without it the
        // CLI inherits the daemon's hidden console and no window ever appears.
        detached: true,
        stdio: interactiveWin ? (['ignore', 'ignore', 'ignore'] as const) : (['ignore', fd, fd] as const),
        windowsHide: wrapped.windowsHide,
        ...(wrapped.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      });
      closeSync(fd);
      child.unref();
      let exited = false;
      const exitedPromise = new Promise<number>(resolve => {
        child.on('exit', code => { exited = true; resolve(code ?? 1); });
        child.on('error', () => { exited = true; resolve(1); });
      });
      return {
        pid: child.pid ?? 0,
        stdout: tailLog(logFile, () => exited),
        exited: exitedPromise,
      };
    },
  };
}
