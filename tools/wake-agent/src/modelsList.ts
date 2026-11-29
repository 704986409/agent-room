import { spawn } from 'node:child_process';
import type { LauncherAdapter } from './adapter.js';
import { resolveCommand, spawnCommand } from './adapter.js';
import { getCachedDetect, setCachedDetect } from './detectCache.js';
import { killProcessTree } from './processTree.js';

/**
 * Process-only model cache. Filled asynchronously at daemon start; cleared on exit.
 * Never persisted across restarts.
 */
const liveModels = new Map<string, readonly string[]>();

export function getLiveModels(adapterId: string): readonly string[] | undefined {
  return liveModels.get(adapterId);
}

export function setLiveModels(adapterId: string, models: readonly string[]): void {
  const clean = models.map(m => m.trim()).filter(Boolean);
  if (clean.length) liveModels.set(adapterId, clean);
}

export function clearLiveModels(): void {
  liveModels.clear();
  resetAgyModelsCapture();
  agyModelsTimeoutMs = AGY_MODELS_TIMEOUT_MS;
}

/** Drop the agy memo so the next probe runs `agy models`. In-flight runs keep their own timeout. */
export function invalidateAgyModelCache(): void {
  liveModels.delete('agy');
  agyCaptureMemo = null;
}

/** Boot and host-dialog probes. Tests may shorten this default; production stays at 12s. */
export const AGY_MODELS_TIMEOUT_MS = 12_000;

/** Login-window `agy models` timeout. After the attempt ends, the UI waits `AGY_LOGIN_POLL_INTERVAL_MS` (1s) before the next one. */
export const AGY_LOGIN_MODELS_TIMEOUT_MS = 2_000;

export interface AgyModelsRun {
  models: readonly string[];
  text: string;
  code: number | null;
  timedOut: boolean;
  spawnFailed: boolean;
}

export interface CaptureAgyModelsOptions {
  /** Omitted callers use {@link AGY_MODELS_TIMEOUT_MS} (or the test override). */
  timeoutMs?: number;
  /** Login poll: skip the memo so a 12s result cannot satisfy a 2s login attempt. */
  fresh?: boolean;
}

let agyModelsTimeoutMs = AGY_MODELS_TIMEOUT_MS;
let agyCaptureGeneration = 0;
let agyCaptureMemo: { key: string; run: AgyModelsRun } | null = null;
const agyCaptureInflight = new Map<string, Promise<AgyModelsRun>>();
let agyTreeKiller = (pid: number) => { killProcessTree(pid); };

export function setAgyModelsTimeoutForTests(ms: number): void {
  agyModelsTimeoutMs = ms;
}

/** Tests record the kill without spawning `taskkill` or signalling a real group. */
export function setAgyProcessTreeKillerForTests(killer: ((pid: number) => void) | null): void {
  agyTreeKiller = killer ?? ((pid: number) => { killProcessTree(pid); });
}

function resetAgyModelsCapture(): void {
  agyCaptureGeneration += 1;
  agyCaptureMemo = null;
  agyCaptureInflight.clear();
}

function agyCaptureKey(command: string, env?: NodeJS.ProcessEnv): string {
  const source = env ?? process.env;
  return `${command}\0${source.HOME ?? ''}\0${source.USERPROFILE ?? ''}`;
}

function agyFlightKey(command: string, env: NodeJS.ProcessEnv | undefined, timeoutMs: number): string {
  return `${agyCaptureKey(command, env)}\0${timeoutMs}`;
}

/** Login window uses 2s. Boot refresh and the host dialog keep the 12s default. */
export function agyModelsTimeoutFor(loginPoll: boolean): number {
  return loginPoll ? AGY_LOGIN_MODELS_TIMEOUT_MS : agyModelsTimeoutMs;
}

/**
 * True while an `agy models` process with this timeout is still running.
 * Omit `timeoutMs` to ask about any in-flight capture. Different timeouts
 * do not share a wait: a 12s boot probe must not hold the 2s login poll.
 */
export function agyModelsCapturePending(timeoutMs?: number): boolean {
  if (timeoutMs == null) return agyCaptureInflight.size > 0;
  const suffix = `\0${timeoutMs}`;
  for (const key of agyCaptureInflight.keys()) {
    if (key.endsWith(suffix)) return true;
  }
  return false;
}

export function captureAgyModels(
  command: string,
  env?: NodeJS.ProcessEnv,
  options?: CaptureAgyModelsOptions,
): Promise<AgyModelsRun> {
  const timeoutMs = options?.timeoutMs ?? agyModelsTimeoutMs;
  const key = agyFlightKey(command, env, timeoutMs);
  if (!options?.fresh && agyCaptureMemo?.key === key) return Promise.resolve(agyCaptureMemo.run);
  const pending = agyCaptureInflight.get(key);
  if (pending) return pending;
  const generation = agyCaptureGeneration;
  const fresh = options?.fresh === true;
  const promise = executeAgyModels(command, env, timeoutMs).then(run => {
    if (generation === agyCaptureGeneration) {
      if (!fresh) agyCaptureMemo = { key, run };
      if (run.models.length > 0 && !run.timedOut && !run.spawnFailed) {
        setLiveModels('agy', run.models);
      }
    }
    return run;
  }).finally(() => {
    if (agyCaptureInflight.get(key) === promise) agyCaptureInflight.delete(key);
  });
  agyCaptureInflight.set(key, promise);
  return promise;
}

function executeAgyModels(command: string, env?: NodeJS.ProcessEnv, timeoutMs = agyModelsTimeoutMs): Promise<AgyModelsRun> {
  const resolved = resolveCommand(command) ?? command;
  const spec = spawnCommand(resolved, ['models'], process.platform, env ?? process.env);
  return new Promise(resolve => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    let child: ReturnType<typeof spawn> | undefined;
    const finish = (run: AgyModelsRun) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(run);
    };
    const timer = setTimeout(() => {
      const pid = child?.pid;
      if (pid) {
        try { agyTreeKiller(pid); } catch { /* already exited */ }
      }
      finish(agyRunFromOutput(stdout, stderr, null, true, false));
    }, timeoutMs);
    try {
      child = spawn(spec.command, spec.args, {
        env: { ...process.env, ...(env ?? {}) },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: spec.windowsHide,
        // New process group so a timeout can SIGKILL the whole tree.
        detached: process.platform !== 'win32',
        ...(spec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      });
    } catch {
      finish({ models: [], text: '', code: null, timedOut: false, spawnFailed: true });
      return;
    }
    child.stdout?.on('data', chunk => { stdout += String(chunk); });
    child.stderr?.on('data', chunk => { stderr += String(chunk); });
    child.on('error', () => {
      finish(agyRunFromOutput(stdout, stderr, null, false, true));
    });
    child.on('close', code => {
      finish(agyRunFromOutput(stdout, stderr, code, false, false));
    });
  });
}

function agyRunFromOutput(
  stdout: string,
  stderr: string,
  code: number | null,
  timedOut: boolean,
  spawnFailed: boolean,
): AgyModelsRun {
  const parsedFrom = stdout || stderr;
  return {
    models: spawnFailed || timedOut ? [] : parseAgyModels(parsedFrom),
    text: `${stdout}\n${stderr}`,
    code,
    timedOut,
    spawnFailed,
  };
}

export function modelsForAdapter(adapter: LauncherAdapter): readonly string[] {
  return getLiveModels(adapter.id) ?? adapter.models;
}

/** `agent --list-models` / `cursor-agent --list-models`: `slug - Label`. */
export function parseCursorListModels(stdout: string): string[] {
  const out: string[] = [];
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || /^available models$/i.test(line)) continue;
    const match = /^([A-Za-z0-9][A-Za-z0-9._+-]*)\s+-\s+/.exec(line);
    if (match) out.push(match[1]!);
  }
  return unique(out);
}

/** `agy models`: `slug\\tLabel` or `slug  Label`. */
export function parseAgyModels(stdout: string): string[] {
  const out: string[] = [];
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || /fetching/i.test(line)) continue;
    const tab = line.split(/\t/);
    if (tab.length >= 2 && /^[A-Za-z0-9][A-Za-z0-9._+-]*$/.test(tab[0]!.trim())) {
      out.push(tab[0]!.trim());
      continue;
    }
    const match = /^([A-Za-z0-9][A-Za-z0-9._+-]*)\s{2,}/.exec(line);
    if (match) out.push(match[1]!);
  }
  return unique(out);
}

/** `codex debug models` JSON: prefer `models[].slug`. */
export function parseCodexDebugModels(stdout: string): string[] {
  const start = stdout.indexOf('{');
  if (start < 0) return [];
  try {
    const json = JSON.parse(stdout.slice(start)) as { models?: unknown };
    if (!Array.isArray(json.models)) return [];
    const out: string[] = [];
    for (const row of json.models) {
      if (!row || typeof row !== 'object') continue;
      const slug = (row as { slug?: unknown }).slug;
      if (typeof slug === 'string' && slug.trim()) out.push(slug.trim());
    }
    return unique(out);
  } catch {
    return [];
  }
}

function unique(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

function runCapture(command: string, args: readonly string[], timeoutMs: number): Promise<string> {
  const resolved = resolveCommand(command) ?? command;
  const spec = spawnCommand(resolved, args);
  return new Promise(resolve => {
    const child = spawn(spec.command, spec.args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: spec.windowsHide,
      ...(spec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      resolve(stdout || stderr);
    }, timeoutMs);
    child.stdout?.on('data', chunk => { stdout += String(chunk); });
    child.stderr?.on('data', chunk => { stderr += String(chunk); });
    child.on('error', () => {
      clearTimeout(timer);
      resolve('');
    });
    child.on('exit', () => {
      clearTimeout(timer);
      resolve(stdout || stderr);
    });
  });
}

export interface ListModelsRunner {
  (adapterId: string, command: string, env?: NodeJS.ProcessEnv): Promise<string[]>;
}

const defaultRunner: ListModelsRunner = async (adapterId, command, env) => {
  if (adapterId === 'cursor-agent') {
    // Prefer `agent` when that is what detect resolved; still try --list-models.
    const text = await runCapture(command, ['--list-models'], 12_000);
    return parseCursorListModels(text);
  }
  if (adapterId === 'codex') {
    const text = await runCapture(command, ['debug', 'models'], 20_000);
    const live = parseCodexDebugModels(text);
    // Keep synthetic `default` (no -m) ahead of live slugs when present in the fallback.
    return live.length ? unique(['default', ...live.filter(m => m !== 'default')]) : [];
  }
  if (adapterId === 'agy') {
    // Boot refresh stays on the 12s default. The login window passes 2s itself.
    const run = await captureAgyModels(command, env);
    return [...run.models];
  }
  return [];
};

/**
 * Refresh the process cache for every adapter. Failures leave the hardcoded
 * fallback on the adapter untouched. Safe to call fire-and-forget at boot.
 */
export async function refreshAdapterModels(
  adapters: Iterable<LauncherAdapter>,
  runner: ListModelsRunner = defaultRunner,
  env?: NodeJS.ProcessEnv,
): Promise<void> {
  for (const adapter of adapters) {
    try {
      let exe = adapter.command;
      let detected = getCachedDetect(adapter.id);
      if (!detected) {
        try {
          detected = await adapter.detect();
          setCachedDetect(adapter.id, detected);
        } catch {
          detected = { installed: false };
          setCachedDetect(adapter.id, detected);
        }
      }
      if (!detected.installed) continue;
      if (detected.path) exe = detected.path;
      if (adapter.id === 'agy') {
        const cached = getLiveModels(adapter.id);
        if (cached?.length) {
          adapter.setModels?.([...cached]);
          continue;
        }
      }
      const models = await runner(adapter.id, exe, env);
      if (models.length) {
        setLiveModels(adapter.id, models);
        adapter.setModels?.(models);
      }
    } catch {
      /* keep hardcoded fallback */
    }
  }
}
