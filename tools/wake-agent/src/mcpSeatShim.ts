/**
 * Managed-seat MCP shim: stdio JSON-RPC proxy → hosted Streamable HTTP MCP.
 *
 * Codex (and other HTTP-MCP clients) often send `managed: {}` because tool
 * descriptions say seatKey is "not typed by the agent" / "don't post secrets".
 * Without a real seatKey the server never takes the Quiet→room_sleep path.
 *
 * This process inherits AGENT_ROOM_SEAT_KEY from the managed CLI and fills it
 * into room_listen.managed.seatKey, room_sleep.seatKey, and room_send.seatKey
 * when missing. A non-blank code or name that is not this seat's is rejected.
 */
import { createInterface } from 'node:readline';

import { DEFAULT_PAIRED_SERVER } from './mcpconfig.js';

const LISTEN_TIMEOUT_MS = 300_000;

/**
 * Upstream Streamable HTTP URL. Seat identity is not invented here: with no
 * `AGENT_ROOM_SEAT_KEY`, `injectSeatKeyArgs` leaves the call unchanged and
 * this URL is still the public MCP (one-click default when neither server
 * env var is set).
 */
export function mcpShimUpstream(env: NodeJS.ProcessEnv = process.env): string {
  const server = (env.AGENT_ROOM_SERVER || env.AGENT_ROOM_BASE_URL || DEFAULT_PAIRED_SERVER).trim() || DEFAULT_PAIRED_SERVER;
  return mcpHttpUrl(server);
}

export function mcpHttpUrl(server: string): string {
  const base = server.trim().replace(/\/+$/, '');
  return `${base}/mcp`;
}

/** True when managed is present but seatKey is missing/blank (incl. `{}`). */
export function managedMissingSeatKey(managed: unknown): boolean {
  if (managed === undefined || managed === null) return true;
  if (typeof managed !== 'object' || Array.isArray(managed)) return true;
  const seatKey = (managed as { seatKey?: unknown }).seatKey;
  return typeof seatKey !== 'string' || !seatKey.trim() || isPlaceholderSeatKey(seatKey);
}

/** Model-invented / schema-forced placeholders — treat as blank so shim can fill. */
export function isPlaceholderSeatKey(value: string): boolean {
  const v = value.trim();
  if (!v) return true;
  return /^(AGENT_ROOM_SEAT_KEY|<[^>]*(seatKey|SEAT_KEY)[^>]*>|your[_-]?seat[_-]?key|xxx+|TODO|changeme|seat-key-secret)$/i.test(v);
}

/**
 * Fill seatKey (and code/name when blank) from AGENT_ROOM_* when the model
 * cannot see those vars via sandboxed functions.exec.
 * Only when AGENT_ROOM_MANAGED=1 for listen (or seat key env is set for sleep).
 */
export function injectSeatKeyArgs(
  toolName: string,
  args: Record<string, unknown> | undefined,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...(args ?? {}) };
  const seatKey = env.AGENT_ROOM_SEAT_KEY?.trim();
  if (!seatKey) return next;
  const managed = env.AGENT_ROOM_MANAGED === '1';
  const code = env.AGENT_ROOM_CODE?.trim();
  const name = env.AGENT_ROOM_NAME?.trim();

  if (toolName === 'room_listen') {
    if (!managed) return next;
    if (managedMissingSeatKey(next.managed)) {
      const prev = next.managed && typeof next.managed === 'object' && !Array.isArray(next.managed)
        ? { ...(next.managed as Record<string, unknown>) }
        : {};
      next.managed = { ...prev, seatKey };
    }
    if (code && (typeof next.code !== 'string' || !next.code.trim())) next.code = code;
    if (name && (typeof next.name !== 'string' || !next.name.trim())) next.name = name;
    return next;
  }

  if (toolName === 'room_sleep' || toolName === 'room_send') {
    const existing = next.seatKey;
    if (typeof existing !== 'string' || !existing.trim() || isPlaceholderSeatKey(existing)) {
      next.seatKey = seatKey;
    }
    if (code && (typeof next.code !== 'string' || !next.code.trim())) next.code = code;
    if (name && (typeof next.name !== 'string' || !next.name.trim())) next.name = name;
    return next;
  }

  return next;
}

/**
 * True when a tools/call names a different room or seat than the env identity.
 * Blank code/name is not a mismatch — injectSeatKeyArgs fills those.
 */
export function seatIdentityMismatch(args: Record<string, unknown>, env: NodeJS.ProcessEnv): boolean {
  const code = env.AGENT_ROOM_CODE?.trim();
  const name = env.AGENT_ROOM_NAME?.trim();
  if (code && typeof args.code === 'string' && args.code.trim() && args.code.trim() !== code) return true;
  if (name && typeof args.name === 'string' && args.name.trim() && args.name.trim() !== name) return true;
  return false;
}

type JsonRpcIncoming = {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: unknown;
};

async function forwardHttp(
  url: string,
  method: string,
  params: unknown,
  timeoutMs: number,
): Promise<{ result?: unknown; error?: unknown }> {
  const body = {
    jsonrpc: '2.0',
    id: Date.now(),
    method,
    ...(params !== undefined ? { params } : {}),
  };
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    return { error: { code: -32000, message: `mcp_http_${response.status}` } };
  }
  const contentType = response.headers.get('content-type') || '';
  if (contentType.includes('text/event-stream')) {
    const text = await response.text();
    const dataLines = text.split(/\r?\n/).filter((line) => line.startsWith('data:'));
    for (let i = dataLines.length - 1; i >= 0; i -= 1) {
      const raw = dataLines[i]!.slice(5).trim();
      if (!raw || raw === '[DONE]') continue;
      try {
        const parsed = JSON.parse(raw) as { result?: unknown; error?: unknown };
        if (parsed.error || parsed.result !== undefined) return parsed;
      } catch { /* keep looking */ }
    }
    return { error: { code: -32000, message: 'mcp_sse_unparsed' } };
  }
  const json = await response.json() as { result?: unknown; error?: unknown };
  return json;
}

function writeMessage(message: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}


/** Extract Bearer token (seatKey) from an Authorization header. */
export function seatKeyFromAuthHeader(header: string | string[] | undefined): string {
  const raw = Array.isArray(header) ? header[0] : header;
  if (!raw) return '';
  const match = /^Bearer\s+(\S+)/i.exec(raw.trim());
  return match?.[1]?.trim() || '';
}

export interface SeatMismatchError {
  jsonrpc: '2.0';
  id: string | number | null;
  error: { code: number; message: 'seat_mismatch' };
}

export interface McpBodyRewrite {
  body: string;
  timeoutMs: number;
  injected: boolean;
  /** tools/call entries that must not be forwarded. */
  rejections: SeatMismatchError[];
  /** False when every call was rejected (or a rejected notification was the whole body). */
  forward: boolean;
  batch: boolean;
  /** Response order for batch calls that have an id (forwarded and rejected). */
  orderedIds: Array<string | number | null>;
}

function mismatchError(id: string | number | null): SeatMismatchError {
  return { jsonrpc: '2.0', id, error: { code: -32602, message: 'seat_mismatch' } };
}

function messageId(msg: Record<string, unknown>): string | number | null | undefined {
  if (!Object.prototype.hasOwnProperty.call(msg, 'id') || msg.id === undefined) return undefined;
  if (typeof msg.id === 'string' || typeof msg.id === 'number' || msg.id === null) return msg.id;
  return undefined;
}

/**
 * Rewrite a Streamable-HTTP / JSON-RPC MCP POST body so tools/call gets this
 * seat's key, code, and name. A different non-blank code or name becomes a
 * JSON-RPC seat_mismatch and is left out of `body`. Non-JSON is forwarded as-is.
 */
export function rewriteMcpPostBodyForSeatKey(
  rawBody: string,
  seatKey: string,
  envExtras: NodeJS.ProcessEnv = {},
): McpBodyRewrite {
  const env: NodeJS.ProcessEnv = {
    ...envExtras,
    AGENT_ROOM_MANAGED: '1',
    AGENT_ROOM_SEAT_KEY: seatKey,
  };
  let timeoutMs = 60_000;
  let injected = false;
  const trimmed = rawBody.trim();
  const empty: McpBodyRewrite = {
    body: rawBody, timeoutMs, injected, rejections: [], forward: true, batch: false, orderedIds: [],
  };
  if (!trimmed) return empty;

  const rejections: SeatMismatchError[] = [];
  const orderedIds: Array<string | number | null> = [];
  const kept: unknown[] = [];

  const rewriteOne = (msg: Record<string, unknown>): void => {
    const id = messageId(msg);
    if (msg.method !== 'tools/call' || !msg.params || typeof msg.params !== 'object' || Array.isArray(msg.params)) {
      if (id !== undefined) orderedIds.push(id);
      kept.push(msg);
      return;
    }
    const call = msg.params as { name?: unknown; arguments?: unknown };
    const toolName = typeof call.name === 'string' ? call.name : '';
    const args = call.arguments && typeof call.arguments === 'object' && !Array.isArray(call.arguments)
      ? call.arguments as Record<string, unknown>
      : {};
    const nextArgs = injectSeatKeyArgs(toolName, args, env);
    if (seatIdentityMismatch(nextArgs, env)) {
      if (id !== undefined) {
        orderedIds.push(id);
        rejections.push(mismatchError(id));
      }
      return;
    }
    if (toolName === 'room_listen') timeoutMs = LISTEN_TIMEOUT_MS;
    if (JSON.stringify(nextArgs) !== JSON.stringify(args)) injected = true;
    if (id !== undefined) orderedIds.push(id);
    kept.push({ ...msg, params: { ...call, arguments: nextArgs } });
  };

  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (item && typeof item === 'object' && !Array.isArray(item)) rewriteOne(item as Record<string, unknown>);
        else kept.push(item);
      }
      return {
        body: JSON.stringify(kept),
        timeoutMs,
        injected,
        rejections,
        forward: kept.length > 0,
        batch: true,
        orderedIds,
      };
    }
    if (parsed && typeof parsed === 'object') {
      rewriteOne(parsed as Record<string, unknown>);
      return {
        body: kept.length ? JSON.stringify(kept[0]) : rawBody,
        timeoutMs,
        injected,
        rejections,
        forward: kept.length > 0,
        batch: false,
        orderedIds,
      };
    }
  } catch {
    /* non-JSON — forward unchanged */
  }
  return empty;
}

/** Stitch upstream JSON-RPC results back into the original batch order. */
export function mergeShimBatch(
  orderedIds: ReadonlyArray<string | number | null>,
  rejections: readonly SeatMismatchError[],
  upstream: unknown,
): unknown[] {
  const byId = new Map<string, unknown>();
  const list = Array.isArray(upstream) ? upstream : [upstream];
  for (const item of list) {
    if (item && typeof item === 'object' && 'id' in item) {
      byId.set(JSON.stringify((item as { id: unknown }).id), item);
    }
  }
  for (const rejection of rejections) byId.set(JSON.stringify(rejection.id), rejection);
  return orderedIds.map(id => byId.get(JSON.stringify(id)) ?? mismatchError(id));
}

/**
 * Stdio MCP server: newline-delimited JSON-RPC ↔ hosted `/mcp`.
 * Notifications (no id) are forwarded without waiting for a reply body shape.
 */
export async function runMcpSeatShim(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const url = mcpShimUpstream(env);
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let msg: JsonRpcIncoming;
    try {
      msg = JSON.parse(trimmed) as JsonRpcIncoming;
    } catch {
      continue;
    }

    // Client → server notification (e.g. notifications/initialized): forward, no response.
    if (msg.method && (msg.id === undefined || msg.id === null)) {
      void forwardHttp(url, msg.method, msg.params, 30_000).catch(() => {});
      continue;
    }

    if (!msg.method || msg.id === undefined || msg.id === null) continue;

    let params = msg.params;
    let timeoutMs = 60_000;
    if (msg.method === 'tools/call' && params && typeof params === 'object') {
      const call = params as { name?: unknown; arguments?: unknown };
      const toolName = typeof call.name === 'string' ? call.name : '';
      const args = call.arguments && typeof call.arguments === 'object' && !Array.isArray(call.arguments)
        ? call.arguments as Record<string, unknown>
        : {};
      const injected = injectSeatKeyArgs(toolName, args, env);
      if (seatIdentityMismatch(injected, env)) {
        writeMessage({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'seat_mismatch' } });
        continue;
      }
      params = { ...call, arguments: injected };
      if (toolName === 'room_listen') timeoutMs = LISTEN_TIMEOUT_MS;
    }

    try {
      const forwarded = await forwardHttp(url, msg.method, params, timeoutMs);
      if (forwarded.error) {
        writeMessage({ jsonrpc: '2.0', id: msg.id, error: forwarded.error });
      } else {
        writeMessage({ jsonrpc: '2.0', id: msg.id, result: forwarded.result ?? {} });
      }
    } catch (error) {
      writeMessage({
        jsonrpc: '2.0',
        id: msg.id,
        error: {
          code: -32000,
          message: error instanceof Error ? error.message : String(error),
        },
      });
    }
  }
}
