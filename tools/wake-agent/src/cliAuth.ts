import { spawn } from 'node:child_process';
import { accessSync, constants, existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { DetectResult } from './adapter.js';

/** Auth-only probe result. Never starts a chat turn. */
export interface CliAuthStatus {
  /** true / false when known; null when the probe could not decide. */
  loggedIn: boolean | null;
  detail?: string;
}

type AuthProbe = (command: string, env?: NodeJS.ProcessEnv) => Promise<CliAuthStatus>;

const authCache = new Map<string, CliAuthStatus>();
let authInflight: Promise<void> | null = null;
let authLastRefreshAt = 0;

export function getCachedAuth(adapterId: string): CliAuthStatus | undefined {
  return authCache.get(adapterId);
}

export function setCachedAuth(adapterId: string, status: CliAuthStatus): void {
  authCache.set(adapterId, status);
  if (authLastRefreshAt === 0) authLastRefreshAt = Date.now();
}

export function clearAuthCache(): void {
  authCache.clear();
  authLastRefreshAt = 0;
  authInflight = null;
}

export function invalidateAuth(adapterId: string): void {
  authCache.delete(adapterId);
}

export function authCacheSize(): number {
  return authCache.size;
}

export function authCacheAgeMs(now = Date.now()): number {
  return authLastRefreshAt > 0 ? now - authLastRefreshAt : Number.POSITIVE_INFINITY;
}

function runCapture(
  command: string,
  args: readonly string[],
  timeoutMs: number,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise(resolve => {
    let settled = false;
    const child = spawn(command, [...args], {
      env: { ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      shell: false,
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      if (!settled) {
        settled = true;
        resolve({ code: null, stdout, stderr: stderr || 'timeout' });
      }
    }, timeoutMs);
    child.stdout?.on('data', chunk => { stdout += String(chunk); });
    child.stderr?.on('data', chunk => { stderr += String(chunk); });
    child.on('error', error => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        resolve({ code: null, stdout, stderr: error.message });
      }
    });
    child.on('close', code => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        resolve({ code, stdout, stderr });
      }
    });
  });
}

function looksLoggedIn(text: string): boolean {
  return /logged\s*in|signed\s*in|authenticated|已登录/i.test(text)
    && !/not\s+logged\s*in|not\s+signed\s*in|logged\s*out|未登录/i.test(text);
}

function looksLoggedOut(text: string): boolean {
  return /not\s+logged\s*in|not\s+signed\s*in|logged\s*out|please\s+log\s*in|未登录|需要登录/i.test(text);
}

async function probeCodex(command: string, env?: NodeJS.ProcessEnv): Promise<CliAuthStatus> {
  const result = await runCapture(command, ['login', 'status'], 8_000, env);
  const text = `${result.stdout}\n${result.stderr}`;
  if (looksLoggedIn(text)) return { loggedIn: true, detail: text.trim().slice(0, 200) };
  if (looksLoggedOut(text) || result.code === 1) return { loggedIn: false, detail: text.trim().slice(0, 200) };
  if (result.code === 0 && /chatgpt|api\s*key/i.test(text)) return { loggedIn: true, detail: text.trim().slice(0, 200) };
  return { loggedIn: null, detail: text.trim().slice(0, 200) || 'codex login status unknown' };
}

async function probeCursor(command: string, env?: NodeJS.ProcessEnv): Promise<CliAuthStatus> {
  const result = await runCapture(command, ['status'], 8_000, env);
  const text = `${result.stdout}\n${result.stderr}`;
  if (looksLoggedIn(text)) return { loggedIn: true, detail: text.trim().slice(0, 200) };
  if (looksLoggedOut(text)) return { loggedIn: false, detail: text.trim().slice(0, 200) };
  if (result.code === 0 && /@|email/i.test(text)) return { loggedIn: true, detail: text.trim().slice(0, 200) };
  if (result.code === 1) return { loggedIn: false, detail: text.trim().slice(0, 200) };
  return { loggedIn: null, detail: text.trim().slice(0, 200) || 'agent status unknown' };
}

/** Official Antigravity CLI credential file. Presence is positive evidence only. */
export function agyTokenPath(home = homedir()): string {
  return join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
}

/**
 * HOME and USERPROFILE can differ on Windows; check each explicit home once.
 * Fall back to os.homedir() only when neither is set, so a test or daemon env
 * overlay does not also read the process owner's real credential directory.
 */
export function agyHomeDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  const found: string[] = [];
  for (const value of [env.HOME, env.USERPROFILE]) {
    if (typeof value !== 'string') continue;
    const home = value.trim();
    if (!home || found.includes(home)) continue;
    found.push(home);
  }
  if (found.length === 0) {
    const fallback = homedir().trim();
    if (fallback) found.push(fallback);
  }
  return found;
}

export type AgyCredentialKind = 'token' | 'missing' | 'empty' | 'unreadable';

/**
 * Account / plan splash and "Esc to dismiss" are the interactive banner.
 * They are not an authentication result.
 */
export function agyTextLooksLikeBanner(text: string): boolean {
  return /antigravity\s+cli|esc to dismiss|current plan|account status|\bplan\s*:/i.test(text);
}

/**
 * Terminal text never grants agy login. A banner, an email, or a plan name
 * can appear before credentials are stored.
 */
export function agyCliTextGrantsLogin(text: string): boolean {
  if (!text.trim()) return false;
  if (agyTextLooksLikeBanner(text)) return false;
  return false;
}

function agyExplicitLogout(text: string): boolean {
  return /you are not logged into antigravity|not\s+logged\s*in|not\s+signed\s*in|please\s+log\s*in|logged\s*out|未登录|需要登录/i.test(text);
}

/**
 * Credential file contents are never returned. A missing file, an empty file,
 * or a resume search with no session is unknown — not logged out.
 * Explicit CLI logout text is the only negative signal, and banner text cannot
 * override that or count as logged in.
 */
export function resolveAgyLogin(input: {
  credential: AgyCredentialKind;
  cliText?: string;
  resumeMatched?: boolean;
}): CliAuthStatus {
  const text = input.cliText ?? '';
  if (input.credential === 'token') {
    return { loggedIn: true, detail: 'agy credential present' };
  }
  // Banner / plan / account copy must not become loggedIn true.
  if (agyCliTextGrantsLogin(text)) {
    return { loggedIn: true, detail: 'agy cli text' };
  }
  if (text.trim() && agyExplicitLogout(text)) {
    return { loggedIn: false, detail: 'agy cli reported logged out' };
  }
  // A resume search with no session is not logout. Fall through on purpose.
  if (input.resumeMatched === false) {
    /* credential result below */
  }
  if (input.credential === 'empty') {
    return { loggedIn: null, detail: 'agy credential file empty' };
  }
  if (input.credential === 'unreadable') {
    return { loggedIn: null, detail: 'agy credential unreadable' };
  }
  return { loggedIn: null, detail: 'agy credential file absent' };
}

function kindFromCredentialRaw(raw: string): 'token' | 'empty' {
  const trimmed = raw.trim();
  if (!trimmed) return 'empty';
  try {
    const json = JSON.parse(trimmed) as { access_token?: unknown; token?: unknown; refresh_token?: unknown };
    const hasKnown = [json.access_token, json.token, json.refresh_token]
      .some(value => typeof value === 'string' && value.length > 0);
    if (hasKnown) return 'token';
  } catch {
    // Non-JSON token material still counts as a stored credential.
    return 'token';
  }
  // Non-empty JSON without the known keys is still a stored session file.
  return 'token';
}

function readAgyCredentialKind(env: NodeJS.ProcessEnv): AgyCredentialKind {
  const paths = agyHomeDirs(env).map(home => agyTokenPath(home));
  let sawEmpty = false;
  let sawUnreadable = false;
  for (const path of paths) {
    if (!existsSync(path)) continue;
    try {
      const kind = kindFromCredentialRaw(readFileSync(path, 'utf8'));
      if (kind === 'token') return 'token';
      sawEmpty = true;
    } catch {
      sawUnreadable = true;
    }
  }
  if (sawUnreadable) return 'unreadable';
  if (sawEmpty) return 'empty';
  return 'missing';
}

async function probeAgy(_command: string, env: NodeJS.ProcessEnv = process.env): Promise<CliAuthStatus> {
  // Do not scrape the login terminal. Banner / plan text is not authentication,
  // and a missing credential file is not proof of logout.
  return resolveAgyLogin({
    credential: readAgyCredentialKind(env),
    resumeMatched: false,
  });
}

async function probeClaude(command: string, env?: NodeJS.ProcessEnv): Promise<CliAuthStatus> {
  const result = await runCapture(command, ['auth', 'status'], 8_000, env);
  const text = `${result.stdout}\n${result.stderr}`.trim();
  try {
    const json = JSON.parse(result.stdout) as { loggedIn?: unknown };
    if (typeof json.loggedIn === 'boolean') {
      return { loggedIn: json.loggedIn, detail: text.slice(0, 200) };
    }
  } catch { /* plain text */ }
  if (looksLoggedIn(text)) return { loggedIn: true, detail: text.slice(0, 200) };
  if (looksLoggedOut(text)) return { loggedIn: false, detail: text.slice(0, 200) };
  return { loggedIn: null, detail: text.slice(0, 200) || 'claude auth unknown' };
}

const PROBES: Record<string, AuthProbe> = {
  codex: probeCodex,
  'cursor-agent': probeCursor,
  agy: probeAgy,
  claude: probeClaude,
};

function commandExists(command: string): boolean {
  if (!command) return false;
  if (command.includes('/') || command.includes('\\') || /^[A-Za-z]:/.test(command)) {
    try {
      accessSync(command, constants.X_OK);
      return true;
    } catch {
      return existsSync(command);
    }
  }
  return true; // PATH name — let the probe spawn fail if missing
}

/** Probe one adapter's login state without starting a conversation. */
export async function probeCliAuth(
  adapterId: string,
  command: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<CliAuthStatus> {
  const probe = PROBES[adapterId];
  if (!probe) return { loggedIn: null, detail: `no auth probe for ${adapterId}` };
  if (!commandExists(command)) return { loggedIn: false, detail: `command missing: ${command}` };
  try {
    return await probe(command, env);
  } catch (error) {
    return { loggedIn: null, detail: error instanceof Error ? error.message : 'auth probe failed' };
  }
}

export interface AuthRefreshTarget {
  id: string;
  command: string;
  detect?: DetectResult;
}

/**
 * Refresh auth cache for installed adapters only. Concurrent callers share one run.
 */
export function beginAuthRefresh(
  targets: Iterable<AuthRefreshTarget>,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  if (authInflight) return authInflight;
  const list = [...targets].filter(item => item.detect?.installed !== false);
  authInflight = (async () => {
    for (const target of list) {
      const command = target.detect?.path || target.command;
      const status = await probeCliAuth(target.id, command, env);
      setCachedAuth(target.id, status);
    }
    authLastRefreshAt = Date.now();
  })().finally(() => {
    authInflight = null;
  });
  return authInflight;
}

/** Argv for interactive CLI login in an embedded PTY (no YOLO). */
export function loginArgsFor(adapterId: string): readonly string[] {
  switch (adapterId) {
    case 'codex':
      return ['login'];
    case 'cursor-agent':
      return ['login'];
    case 'agy':
      // Gemini CLI: run `agy` and follow Google sign-in prompts.
      return [];
    case 'claude':
      return ['auth', 'login'];
    default:
      return ['login'];
  }
}

/** Login hint shown in the HostLocal dialog / host error. */
export function loginHintFor(adapterId: string): string {
  switch (adapterId) {
    case 'codex':
      return '请先在本机终端运行：codex login';
    case 'cursor-agent':
      return '请先在本机终端运行：agent login（或 cursor-agent login）';
    case 'agy':
      return '请先在本机终端运行：agy，按提示完成 Google 登录';
    case 'claude':
      return '请先在本机终端运行：claude auth login';
    default:
      return '请先登录该 CLI 后再托管';
  }
}
