/** Loopback port the desktop daemon binds by default. No Tauri command is required. */
export const DESKTOP_CONTROL_PORT = 17421;

export const DESKTOP_CONTROL_ORIGIN = `http://127.0.0.1:${DESKTOP_CONTROL_PORT}`;

export type TauriInvoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

interface TauriInternals {
  invoke?: TauriInvoke;
  transformCallback?: (callback: (response: unknown) => void, once?: boolean) => number;
  unregisterCallback?: (id: number) => void;
}

interface TauriGlobal {
  core?: { invoke?: TauriInvoke };
}

interface DesktopWindow {
  __TAURI_INTERNALS__?: TauriInternals | unknown;
  __TAURI__?: TauriGlobal | unknown;
  __AGENT_ROOM_DESKTOP__?: unknown;
}

function invokeFrom(view: DesktopWindow): TauriInvoke | null {
  const internals = view.__TAURI_INTERNALS__;
  if (internals && typeof internals === 'object' && 'invoke' in internals) {
    const invoke = (internals as TauriInternals).invoke;
    if (typeof invoke === 'function') return invoke;
  }
  const tauri = view.__TAURI__;
  if (tauri && typeof tauri === 'object' && 'core' in (tauri as TauriGlobal)) {
    const invoke = (tauri as TauriGlobal).core?.invoke;
    if (typeof invoke === 'function') return invoke;
  }
  return null;
}

/** Tauri `invoke` inside the desktop webview. Null in a normal browser. */
export function desktopTauriInvoke(target?: DesktopWindow): TauriInvoke | null {
  const view = target ?? (typeof window === 'undefined' ? undefined : window as DesktopWindow);
  if (!view) return null;
  return invokeFrom(view);
}

/** Close the pop-out for this seat. The shell docks the PTY back into the room rail. */
export async function closeManagedTerminal(
  seatId: string | undefined,
  invoke?: TauriInvoke | null,
): Promise<void> {
  const id = seatId?.trim();
  if (!id) return;
  const call = invoke === undefined ? desktopTauriInvoke() : invoke;
  if (!call) return;
  try {
    await call('close_terminal_window', { seatId: id });
  } catch {
    /* The window may already be gone. */
  }
}

/**
 * Ask the shell to open this seat's embedded terminal. The control token stays in Rust.
 * Returns a short failure detail, or null when the window was asked to open (or there is nothing to open).
 * A missing invoke or a command error does not throw — hosting already succeeded.
 */
export async function revealManagedTerminal(
  seatId: string | undefined,
  invoke?: TauriInvoke | null,
): Promise<string | null> {
  const id = seatId?.trim();
  if (!id) return null;
  const call = invoke === undefined ? desktopTauriInvoke() : invoke;
  if (!call) return null;
  try {
    await call('open_managed_terminal', { seatId: id });
    return null;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.warn('open_managed_terminal failed', detail);
    return detail;
  }
}

function eventPayload(response: unknown): unknown {
  if (response && typeof response === 'object' && 'payload' in response) {
    return (response as { payload: unknown }).payload;
  }
  return response;
}

/**
 * Listen for a shell event (used when a popped-out terminal window closes).
 * Returns an unlisten function, or null when the webview cannot listen.
 */
export async function listenDesktopEvent(
  event: string,
  handler: (payload: unknown) => void,
  target?: DesktopWindow,
): Promise<(() => void) | null> {
  const view = target ?? (typeof window === 'undefined' ? undefined : window as DesktopWindow);
  const internals = view?.__TAURI_INTERNALS__;
  if (!internals || typeof internals !== 'object') return null;
  const api = internals as TauriInternals;
  if (typeof api.invoke !== 'function' || typeof api.transformCallback !== 'function') return null;
  const handlerId = api.transformCallback(response => {
    handler(eventPayload(response));
  });
  try {
    await api.invoke('plugin:event|listen', {
      event,
      target: { kind: 'Any' },
      handler: handlerId,
    });
  } catch (error) {
    api.unregisterCallback?.(handlerId);
    console.warn('desktop event listen failed', error);
    return null;
  }
  return () => {
    void api.invoke?.('plugin:event|unlisten', { event, handler: handlerId });
    api.unregisterCallback?.(handlerId);
  };
}

/** True inside the Agent Room desktop webview. A normal browser has none of these. */
export function isDesktopShell(target?: DesktopWindow): boolean {
  const view = target ?? (typeof window === 'undefined' ? undefined : window as DesktopWindow);
  if (!view) return false;
  return Boolean(view.__TAURI_INTERNALS__ || view.__TAURI__ || view.__AGENT_ROOM_DESKTOP__);
}

export interface DesktopHostInput {
  code: string;
  inviteCode: string;
  name: string;
  adapterId?: string;
  model?: string;
}

export interface DesktopAdapterChoice {
  id: string;
  models: string[];
  /** CLI account login. false → HostLocal disables Host and shows login CTA. */
  loggedIn?: boolean | null;
}

/** Process/window cache so HostLocal does not flash "reading CLIs" on every open. */
let adapterChoicesCache: DesktopAdapterChoice[] | null = null;
let adapterChoicesInflight: Promise<DesktopAdapterChoice[]> | null = null;

/** Synchronous peek for dialog first paint. */
export function peekInstalledDesktopAdapters(): DesktopAdapterChoice[] | null {
  return adapterChoicesCache;
}

/** Test helper / logout path. */
export function clearInstalledDesktopAdaptersCache(): void {
  adapterChoicesCache = null;
  adapterChoicesInflight = null;
}

/** Installed adapters that can actually launch (have a model list). */
export function installedAdapterChoices(payload: unknown): DesktopAdapterChoice[] {
  const adapters = payload && typeof payload === 'object' && 'adapters' in payload
    ? (payload as { adapters?: unknown }).adapters
    : undefined;
  if (!Array.isArray(adapters)) return [];
  const choices: DesktopAdapterChoice[] = [];
  for (const row of adapters) {
    if (!row || typeof row !== 'object') continue;
    const item = row as { id?: unknown; installed?: unknown; models?: unknown; loggedIn?: unknown };
    if (item.installed !== true || typeof item.id !== 'string' || !item.id.trim()) continue;
    const models = Array.isArray(item.models)
      ? item.models.filter((model): model is string => typeof model === 'string' && model.trim().length > 0)
      : [];
    if (models.length === 0) continue;
    const loggedIn = item.loggedIn === true ? true : item.loggedIn === false ? false : null;
    choices.push({ id: item.id, models, loggedIn });
  }
  return choices;
}

async function fetchInstalledDesktopAdapters(
  fetchImpl: typeof fetch,
): Promise<DesktopAdapterChoice[]> {
  let response: Response;
  try {
    response = await fetchImpl(`${DESKTOP_CONTROL_ORIGIN}/api/status`, {
      headers: { 'x-agent-room-desktop': '1' },
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'network';
    throw new Error(`本机后台没有响应（${detail}）。请确认桌面端已打开。`);
  }
  const body = await response.json().catch(() => ({})) as { error?: string; hint?: string };
  if (!response.ok) {
    throw new Error(body.hint || body.error || `无法读取本机 CLI（HTTP ${response.status}）`);
  }
  return installedAdapterChoices(body);
}

/**
 * Prefetch into the window/module cache (call when the host room mounts).
 * Concurrent callers share one request.
 */
export function prefetchInstalledDesktopAdapters(
  fetchImpl: typeof fetch = fetch,
): Promise<DesktopAdapterChoice[]> {
  if (adapterChoicesInflight) return adapterChoicesInflight;
  adapterChoicesInflight = fetchInstalledDesktopAdapters(fetchImpl)
    .then(rows => {
      adapterChoicesCache = rows;
      return rows;
    })
    .finally(() => {
      adapterChoicesInflight = null;
    });
  return adapterChoicesInflight;
}

/** Installed CLI adapters from cache or the local daemon status payload. */
export async function listInstalledDesktopAdapters(
  fetchImpl: typeof fetch = fetch,
): Promise<DesktopAdapterChoice[]> {
  if (adapterChoicesCache) {
    // Refresh in the background; dialog can render immediately from cache.
    void prefetchInstalledDesktopAdapters(fetchImpl).catch(() => { /* keep stale */ });
    return adapterChoicesCache;
  }
  return prefetchInstalledDesktopAdapters(fetchImpl);
}

export interface DesktopHostResult {
  ok: true;
  seat: { seatId?: string; name?: string; code?: string };
}

/** Ask the local daemon to join this room as a managed seat. The invite is the authorization. */
export async function hostOnThisMachine(
  input: DesktopHostInput,
  fetchImpl: typeof fetch = fetch,
): Promise<DesktopHostResult> {
  let response: Response;
  try {
    response = await fetchImpl(`${DESKTOP_CONTROL_ORIGIN}/api/desktop/host`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-agent-room-desktop': '1',
      },
      body: JSON.stringify(input),
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'network';
    throw new Error(`本机后台没有响应（${detail}）。请确认桌面端已打开。`);
  }
  const body = await response.json().catch(() => ({})) as { ok?: boolean; error?: string; hint?: string; seat?: DesktopHostResult['seat'] };
  if (!response.ok || !body.ok) {
    throw new Error(body.hint || body.error || `本机托管失败（HTTP ${response.status}）`);
  }
  return { ok: true, seat: body.seat ?? {} };
}

export interface DesktopCliLoginResult {
  ok: true;
  seatId: string;
  adapterId: string;
  hint?: string;
}

/** Spawn an embedded PTY that runs the CLI login command (agy / codex login / …). */
export async function startDesktopCliLogin(
  adapterId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<DesktopCliLoginResult> {
  const id = adapterId.trim();
  if (!id) throw new Error('adapter_id');
  let response: Response;
  try {
    response = await fetchImpl(`${DESKTOP_CONTROL_ORIGIN}/api/desktop/cli-login`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-agent-room-desktop': '1',
      },
      body: JSON.stringify({ adapterId: id }),
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'network';
    throw new Error(`本机后台没有响应（${detail}）。请确认桌面端已打开。`);
  }
  const body = await response.json().catch(() => ({})) as {
    ok?: boolean; error?: string; hint?: string; seatId?: string; adapterId?: string;
  };
  if (!response.ok || !body.ok || !body.seatId) {
    throw new Error(body.hint || body.error || `无法打开登录终端（HTTP ${response.status}）`);
  }
  return { ok: true, seatId: body.seatId, adapterId: body.adapterId || id, hint: body.hint };
}

export interface DesktopCliLoginRefreshResult {
  ok: true;
  adapterId: string;
  loggedIn: boolean | null;
  detail?: string | null;
  models: string[];
}

export type LoginSettleReason = 'poll' | 'pty-exit' | 'close';

export type LoginSettleDecision = 'host' | 'ready' | 'stay-logged-out' | 'unknown' | 'ignore';

/**
 * Gap after one login `agy models` attempt ends (success, failure, or the 2s timeout)
 * before the next attempt. Hang cycle is 2s + 1s. Other CLIs keep a 2.5s interval.
 */
export const AGY_LOGIN_POLL_INTERVAL_MS = 1_000;

/** agy waits {@link AGY_LOGIN_POLL_INTERVAL_MS} after each attempt. Other CLIs stay at 2.5s. */
export function loginPollIntervalMs(adapterId: string): number {
  return adapterId === 'agy' ? AGY_LOGIN_POLL_INTERVAL_MS : 2_500;
}

/** Do not start another agy models fetch while one is still running or the poll has stopped. */
export function agyPollTick(input: { inFlight: boolean; stopped: boolean }): 'fetch' | 'wait' {
  if (input.stopped || input.inFlight) return 'wait';
  return 'fetch';
}

/** Wait after the current login attempt ends, then start the next. Not a wall-clock slot. */
export function agyPollDelayAfterRun(): number {
  return AGY_LOGIN_POLL_INTERVAL_MS;
}

/**
 * Manual close stops the poll and does not start a new fetch.
 * An in-flight fetch is the last result; otherwise use the previous one.
 */
export function agyLoginClosePlan(inFlight: boolean): 'wait-current' | 'use-last' {
  return inFlight ? 'wait-current' : 'use-last';
}

/**
 * Poll finishes other CLIs only on a positive result.
 * agy `ready` fills the model list and closes the login window without hosting.
 * A poll that did not parse models keeps waiting. Close uses the last result.
 * Other CLIs still resume hosting when login is unknown.
 */
export function shouldSettleLogin(input: {
  reason: LoginSettleReason;
  loggedIn: boolean | null;
  alreadyFinished: boolean;
  adapterId?: string;
}): LoginSettleDecision {
  if (input.alreadyFinished) return 'ignore';
  if (input.adapterId === 'agy') {
    if (input.reason === 'poll' && input.loggedIn !== true) return 'ignore';
    if (input.reason === 'pty-exit') return 'ignore';
    if (input.loggedIn === true) return 'ready';
    if (input.reason === 'poll') return 'ignore';
    if (input.loggedIn === false) return 'stay-logged-out';
    return 'unknown';
  }
  if (input.reason === 'poll' && input.loggedIn !== true) return 'ignore';
  if (input.loggedIn === false) return 'stay-logged-out';
  return 'host';
}

/** agy never auto-starts hosting. Other CLIs still resume unless explicitly logged out. */
export function shouldResumeHostAfterLogin(input: {
  loggedIn: boolean | null;
  resumeMatched?: boolean;
  adapterId?: string;
}): boolean {
  if (input.adapterId === 'agy') return false;
  if (input.loggedIn === false) return false;
  return input.resumeMatched === false || input.resumeMatched === true || input.resumeMatched === undefined;
}

/** Hardcoded agy fallback models are not selectable until a live list marks the user logged in. */
export function hostSelectableModels(input: {
  adapterId: string;
  loggedIn: boolean | null;
  models: readonly string[];
}): string[] {
  if (input.adapterId === 'agy' && input.loggedIn !== true) return [];
  return input.models.filter(model => model.trim().length > 0);
}

/** agy can host only after a live model list. Other CLIs are blocked only when explicitly logged out. */
export function canStartHost(input: {
  adapterId: string;
  loggedIn: boolean | null;
  model: string;
  models: readonly string[];
}): boolean {
  const models = hostSelectableModels(input);
  if (!input.model || !models.includes(input.model)) return false;
  if (input.adapterId === 'agy') return input.loggedIn === true;
  return input.loggedIn !== false;
}

/** agy needs the login button whenever models have not been fetched. Other CLIs only when logged out. */
export function needsCliLogin(input: { adapterId: string; loggedIn: boolean | null }): boolean {
  if (input.adapterId === 'agy') return input.loggedIn !== true;
  return input.loggedIn === false;
}

/** Keep the current model when it is still offered; otherwise take the first refreshed id. */
export function mergeRefreshedModels(current: readonly string[], refreshed: readonly string[], selected: string): { models: string[]; model: string } {
  const models = refreshed.length > 0 ? [...refreshed] : [...current];
  const model = models.includes(selected) ? selected : (models[0] ?? '');
  return { models, model };
}

/** Force-reprobe CLI auth after the user finishes login in the embedded terminal. */
export async function refreshDesktopCliLoginAuth(
  adapterId: string,
  fetchImpl: typeof fetch = fetch,
  options?: { refreshModels?: boolean; loginPoll?: boolean },
): Promise<DesktopCliLoginRefreshResult> {
  const id = adapterId.trim();
  if (!id) throw new Error('adapter_id');
  let response: Response;
  try {
    response = await fetchImpl(`${DESKTOP_CONTROL_ORIGIN}/api/desktop/cli-login/refresh`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-agent-room-desktop': '1',
      },
      body: JSON.stringify({
        adapterId: id,
        refreshModels: options?.refreshModels === true,
        ...(options?.loginPoll === true ? { loginPoll: true } : {}),
      }),
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'network';
    throw new Error(`本机后台没有响应（${detail}）。请确认桌面端已打开。`);
  }
  const body = await response.json().catch(() => ({})) as {
    ok?: boolean; error?: string; adapterId?: string; loggedIn?: boolean | null; detail?: string | null; models?: unknown;
  };
  if (!response.ok || !body.ok) {
    throw new Error(body.error || `无法刷新登录状态（HTTP ${response.status}）`);
  }
  const models = Array.isArray(body.models)
    ? body.models.filter((model): model is string => typeof model === 'string' && model.trim().length > 0)
    : [];
  return {
    ok: true,
    adapterId: body.adapterId || id,
    loggedIn: body.loggedIn === true ? true : body.loggedIn === false ? false : null,
    detail: body.detail ?? null,
    models,
  };
}
