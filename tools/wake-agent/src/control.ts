import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { LauncherAdapter } from './adapter.js';
import type { CredentialStore, CommandRunner } from './credstore.js';
import { seatLogPath, type WakeDaemon } from './daemon.js';
import type { DaemonLog } from './log.js';
import { adapterIdForMcp, cliRequiredHint, installAdapterCli } from './cliinstall.js';
import { installMcp, mcpStatus, pairedServerUrl } from './mcpconfig.js';
import { mcpHttpUrl, mergeShimBatch, rewriteMcpPostBodyForSeatKey, seatKeyFromAuthHeader } from './mcpSeatShim.js';
import { deviceCredentialKey, pairComplete, pairWithLogin, restoreDeviceFromCredential, serverOrigin, unpair, whoami, type PairingDeps } from './pairing.js';
import type { SecretRegistry } from './redact.js';
import { ForbiddenLaunchFlagError } from './launchFlags.js';
import { agentApiKeyName, defaultAuthMode, type SeatAuthMode } from './seatConfig.js';
import { writeState, type DaemonState } from './state.js';
import { readOsClipboardText } from './clipboard.js';
import { agyModelsCapturePending, agyModelsTimeoutFor, getLiveModels, invalidateAgyModelCache, modelsForAdapter, refreshAdapterModels } from './modelsList.js';
import {
  beginDetectRefresh,
  detectCacheAgeMs,
  detectCacheSize,
  getCachedDetect,
  setCachedDetect,
} from './detectCache.js';
import {
  authCacheAgeMs,
  beginAuthRefresh,
  getCachedAuth,
  invalidateAuth,
  loginArgsFor,
  loginHintFor,
  probeCliAuth,
  setCachedAuth,
} from './cliAuth.js';
import { embeddedSeatCommand } from './adapter.js';
import { getLastPtyExit, getPtySession, getSeatState, listPtySessions, listSeatStates, ptyAvailable, spawnPtySession, unregisterPtySession } from './pty.js';
import { setSeatStateLogger } from './cliScreenState.js';
import { shouldDropPtyStdin, stripOscColorSequences } from './oscFilter.js';
import { WebSocketServer, type WebSocket } from 'ws';
import type { Duplex } from 'node:stream';

/** Stable loopback port so the desktop webview can call the daemon without a Tauri rebuild. */
export const DESKTOP_CONTROL_PORT = 17421;

/** How long /api/status may wait for the first detect warm-up. */
const STATUS_DETECT_WAIT_MS = 1_500;
/** Background re-detect interval; status never blocks on a stale refresh. */
const DETECT_STALE_MS = 60_000;
/** Background auth re-probe interval (login state only). */
const AUTH_STALE_MS = 60_000;
/** How long /api/status may wait for the first auth warm-up. */
const STATUS_AUTH_WAIT_MS = 1_500;
/** Cap whoami so a slow/offline server cannot stall HostLocal. */
const STATUS_WHOAMI_TIMEOUT_MS = 2_000;

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => { setTimeout(resolve, ms); });
}

function authTargets(adapters: Iterable<LauncherAdapter>) {
  return [...adapters].map(adapter => ({
    id: adapter.id,
    command: adapter.command,
    detect: getCachedDetect(adapter.id),
  }));
}

function kickAuthRefresh(adapters: Iterable<LauncherAdapter>, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  return beginAuthRefresh(authTargets(adapters), env);
}

const DESKTOP_PATHS = new Set([
  '/api/desktop/ping',
  '/api/desktop/rooms',
  '/api/desktop/host',
  '/api/desktop/cli-login',
  '/api/desktop/cli-login/refresh',
  '/api/desktop/seats/stop',
  '/api/desktop/terminals',
  '/api/desktop/clipboard',
  '/api/status',
]);

export interface RecentRoom {
  code: string;
  names: string[];
  inviteCode?: string;
  at?: string;
}

/** Static pages must never stop the daemon from starting; fall back to a stub page. */
async function loadStaticPage(name: string): Promise<string> {
  try {
    return await readFile(fileURLToPath(new URL(`./${name}`, import.meta.url)), 'utf8');
  } catch (err) {
    console.error(`[agent-room] static page ${name} unavailable (${(err as Error).message}); serving fallback`);
    return `<!doctype html><meta charset="utf-8"><title>Agent Room</title><p>${name} is missing from this install. Please reinstall Agent Room.</p>`;
  }
}
const settingsHtml = await loadStaticPage('settings.html');
const installHtml = await loadStaticPage('install.html');

/** Same-origin xterm builds. Pop-out must not block on a CDN (blank window, close stalls). */
const VENDOR_ASSETS: Record<string, { type: string; files: string[] }> = {
  '/vendor/xterm.js': {
    type: 'text/javascript; charset=utf-8',
    files: ['./vendor/xterm.js', '../../../node_modules/@xterm/xterm/lib/xterm.js'],
  },
  '/vendor/xterm.css': {
    type: 'text/css; charset=utf-8',
    files: ['./vendor/xterm.css', '../../../node_modules/@xterm/xterm/css/xterm.css'],
  },
  '/vendor/xterm-addon-fit.js': {
    type: 'text/javascript; charset=utf-8',
    files: ['./vendor/xterm-addon-fit.js', '../../../node_modules/@xterm/addon-fit/lib/addon-fit.js'],
  },
};

const vendorBodyCache = new Map<string, string>();

function readVendorAsset(urlPath: string): { body: string; type: string } | null {
  const spec = VENDOR_ASSETS[urlPath];
  if (!spec) return null;
  const cached = vendorBodyCache.get(urlPath);
  if (cached !== undefined) return { body: cached, type: spec.type };
  for (const rel of spec.files) {
    const path = fileURLToPath(new URL(rel, import.meta.url));
    if (!existsSync(path)) continue;
    const body = readFileSync(path, 'utf8');
    vendorBodyCache.set(urlPath, body);
    return { body, type: spec.type };
  }
  return null;
}

export interface ControlServerOptions {
  daemon: WakeDaemon;
  credentials: CredentialStore;
  statePath: string;
  stateDir: string;
  server?: string;
  adapters: ReadonlyMap<string, LauncherAdapter>;
  secrets: SecretRegistry;
  log: DaemonLog;
  home?: string;
  run?: CommandRunner;
  /** Overrides process env for install recipes (tests). */
  env?: NodeJS.ProcessEnv;
  /**
   * Debug routes (`/api/debug/*`). Default off.
   * When omitted, read once from AGENT_ROOM_ENABLE_DEBUG_ROUTES=1 at startup.
   */
  enableDebugRoutes?: boolean;
  /**
   * Install routes (`/api/mcp/install`, `/api/adapters/install`). Default off.
   * When omitted, read once from AGENT_ROOM_ENABLE_INSTALL_ROUTES=1 at startup.
   */
  enableInstallRoutes?: boolean;
  /** Forwarded to installMcp so tests can point at a fake bundle. */
  mcpEntry?: string;
  nodePath?: string;
  port?: number;
  token?: string;
  /** Test hook. Production reads the OS clipboard. */
  readClipboard?: () => Promise<string>;
  /**
   * Bearer seat key → the room code and seat name it may speak as.
   * Production uses the daemon keyring plus the seat table.
   * Tests inject this so they do not need a live child process.
   */
  resolveSeatKey?: (seatKey: string) => { code: string; name: string } | null;
  getToken: () => Promise<string | undefined>;
  setToken: (token: string) => void;
  pairComplete?: typeof pairComplete;
  pairWithLogin?: typeof pairWithLogin;
  unpair?: typeof unpair;
  whoami?: typeof whoami;
}

export interface RunningControl {
  port: number;
  token: string;
  close: () => Promise<void>;
}

function tokenMatches(presented: string, expected: string): boolean {
  const left = Buffer.from(presented);
  const right = Buffer.from(expected);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > 1_000_000) throw new Error('body_too_large');
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function send(
  res: ServerResponse,
  status: number,
  body: unknown,
  type = 'application/json; charset=utf-8',
  extra?: Record<string, string>,
): void {
  const payload = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', ...extra });
  res.end(payload);
}

function corsHeaders(allowOrigin: string | undefined): Record<string, string> {
  if (!allowOrigin) return {};
  return {
    'access-control-allow-origin': allowOrigin,
    vary: 'Origin',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': 'content-type, x-agent-room-control, x-agent-room-desktop',
    'access-control-allow-private-network': 'true',
    'access-control-max-age': '600',
  };
}


/** Map a verified daemon seat key to the room code and display name it may use. */
export function seatIdentityForKey(
  daemon: WakeDaemon,
  seatKey: string,
): { code: string; name: string } | null {
  const id = daemon.keyring.verify(seatKey);
  if (!id) return null;
  const seat = daemon.seats.find(item =>
    item.seatId === id.seatId
    && item.adapterId === id.agentId
    && (item.roomInstanceId?.trim() || item.code) === id.roomId);
  if (!seat?.code.trim() || !seat.name.trim()) return null;
  return { code: seat.code, name: seat.name };
}

function credentialsInQuery(url: URL): boolean {
  return url.searchParams.has('sk') || url.searchParams.has('t');
}

async function proxyMcpShimRequest(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  upstreamServer: string,
  resolveSeat: (seatKey: string) => { code: string; name: string } | null,
  secrets?: { add: (value: string) => void },
): Promise<void> {
  if (credentialsInQuery(url)) {
    send(res, 400, { error: 'credentials_in_query_rejected' });
    return;
  }
  const seatKey = seatKeyFromAuthHeader(req.headers.authorization);
  const seat = seatKey ? resolveSeat(seatKey) : null;
  if (!seatKey || !seat) {
    send(res, 401, { error: 'mcp_shim_unauthorized' });
    return;
  }
  secrets?.add(seatKey);
  const upstream = mcpHttpUrl(upstreamServer);
  const method = (req.method || 'GET').toUpperCase();
  let bodyText = '';
  let timeoutMs = 60_000;
  let rewrite: ReturnType<typeof rewriteMcpPostBodyForSeatKey> | undefined;
  if (method !== 'GET' && method !== 'HEAD') {
    bodyText = await readBody(req);
    if (bodyText) {
      rewrite = rewriteMcpPostBodyForSeatKey(bodyText, seatKey, {
        AGENT_ROOM_CODE: seat.code,
        AGENT_ROOM_NAME: seat.name,
      });
      if (!rewrite.forward) {
        if (!rewrite.rejections.length) {
          send(res, 204, '');
          return;
        }
        send(res, 200, rewrite.batch ? rewrite.rejections : rewrite.rejections[0]);
        return;
      }
      bodyText = rewrite.body;
      timeoutMs = rewrite.timeoutMs;
    }
  }

  const headers: Record<string, string> = {
    accept: req.headers.accept || 'application/json, text/event-stream',
  };
  const contentType = req.headers['content-type'];
  if (typeof contentType === 'string' && contentType) headers['content-type'] = contentType;
  // Forward MCP session headers if present (streamable HTTP).
  for (const name of ['mcp-session-id', 'last-event-id']) {
    const value = req.headers[name];
    if (typeof value === 'string' && value) headers[name] = value;
  }

  let upstreamRes: Response;
  try {
    upstreamRes = await fetch(upstream, {
      method,
      headers,
      body: method === 'GET' || method === 'HEAD' ? undefined : bodyText,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'mcp_shim_upstream_failed';
    send(res, 502, { error: message });
    return;
  }

  if (rewrite && rewrite.rejections.length && rewrite.batch) {
    const text = await upstreamRes.text();
    let parsed: unknown;
    try { parsed = JSON.parse(text) as unknown; }
    catch {
      send(res, 502, { error: 'mcp_shim_upstream_unparsed' });
      return;
    }
    send(res, 200, mergeShimBatch(rewrite.orderedIds, rewrite.rejections, parsed));
    return;
  }

  const outHeaders: Record<string, string> = {
    'cache-control': 'no-store',
  };
  const pass = ['content-type', 'mcp-session-id'];
  for (const name of pass) {
    const value = upstreamRes.headers.get(name);
    if (value) outHeaders[name] = value;
  }
  res.writeHead(upstreamRes.status, outHeaders);
  if (!upstreamRes.body) {
    res.end();
    return;
  }
  const reader = upstreamRes.body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) res.write(Buffer.from(value));
    }
    res.end();
  } catch {
    try { res.end(); } catch { /* ignore */ }
  }
}

function envOn(name: string): boolean {
  return process.env[name] === '1';
}

function isDebugRoute(pathname: string): boolean {
  return pathname === '/api/debug' || pathname.startsWith('/api/debug/');
}

function isInstallRoute(pathname: string): boolean {
  return pathname === '/api/mcp/install' || pathname === '/api/adapters/install';
}

function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const args = value.filter((item): item is string => typeof item === 'string');
  return args.length ? args : undefined;
}

export async function startControlServer(options: ControlServerOptions): Promise<RunningControl> {
  setSeatStateLogger(line => options.log.write(line));
  const enableDebugRoutes = options.enableDebugRoutes ?? envOn('AGENT_ROOM_ENABLE_DEBUG_ROUTES');
  const enableInstallRoutes = options.enableInstallRoutes ?? envOn('AGENT_ROOM_ENABLE_INSTALL_ROUTES');
  if (enableDebugRoutes) options.log.write('WARNING debug routes enabled');
  if (enableInstallRoutes) options.log.write('WARNING install routes enabled');
  const token = options.token ?? randomBytes(24).toString('hex');
  function authProbeEnv(): NodeJS.ProcessEnv {
    return { ...process.env, ...(options.env ?? {}) };
  }
  // Background warm so HostLocal can read cache without a blocking detect round-trip.
  // Skip detect when another boot path (or a prior warm) already filled the cache.
  if (detectCacheSize() === 0) {
    void beginDetectRefresh(options.adapters.values()).then(() => {
      void refreshAdapterModels(options.adapters.values(), undefined, authProbeEnv());
      void kickAuthRefresh(options.adapters.values(), authProbeEnv());
    });
  } else {
    void refreshAdapterModels(options.adapters.values(), undefined, authProbeEnv());
    void kickAuthRefresh(options.adapters.values(), authProbeEnv());
  }
  const pairingDeps = (): PairingDeps => ({
    credentials: options.credentials,
    readState: async () => options.daemon.state,
    writeState: async (state: DaemonState) => {
      options.daemon.state.device = state.device;
      options.daemon.state.seats = state.seats;
      await writeState(options.statePath, options.daemon.state);
    },
  });

  const server = createServer((req, res) => {
    void handle(req, res).catch(error => {
      const message = error instanceof Error ? error.message : 'control_error';
      if (!res.headersSent) send(res, 500, { error: message });
      else res.end();
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('control_bind_failed');
  const port = address.port;
  const origin = `http://127.0.0.1:${port}`;
  const notedRooms: { code: string; inviteCode: string; name: string; at: string }[] = [];

  async function handleMcpShim(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const serverUrl = configuredServer();
    if (!serverUrl) {
      send(res, 400, { error: 'no_server' });
      return;
    }
    const resolveSeat = options.resolveSeatKey ?? ((key: string) => seatIdentityForKey(options.daemon, key));
    await proxyMcpShimRequest(req, res, url, serverUrl, resolveSeat, options.secrets);
  }


  const terminalsWss = new WebSocketServer({
    noServer: true,
    handleProtocols(protocols) {
      return protocols.has('agent-room-control') ? 'agent-room-control' : false;
    },
  });
  server.on('upgrade', (req, socket, head) => {
    void handleUpgrade(req, socket as Duplex, head).catch(() => {
      try { socket.destroy(); } catch { /* ignore */ }
    });
  });

  function headerOne(req: IncomingMessage, name: string): string {
    const value = req.headers[name];
    return (Array.isArray(value) ? value[0] : value) || '';
  }

  /** Browser WebSocket cannot set headers, so `?desktop=1` is the same mark as `x-agent-room-desktop: 1`. */
  function desktopMarkPresent(req: IncomingMessage, url: URL): boolean {
    return headerOne(req, 'x-agent-room-desktop') === '1' || url.searchParams.get('desktop') === '1';
  }

  function describeTerminals(): Array<{ seatId: string; pid: number; cols: number; rows: number; name?: string; code?: string; cliState: ReturnType<typeof getSeatState> }> {
    return listPtySessions().map(row => {
      const seat = options.daemon.seats.find(item => item.seatId === row.seatId);
      const cliState = getSeatState(row.seatId);
      if (!seat) return { ...row, cliState };
      return { ...row, name: seat.name, code: seat.code, cliState };
    });
  }

  function controlTokenFromProtocols(header: string): string {
    const prefix = 'agent-room-control.';
    for (const part of header.split(',')) {
      const protocol = part.trim();
      if (protocol.startsWith(prefix)) return protocol.slice(prefix.length);
    }
    return '';
  }

  async function handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const url = new URL(req.url ?? '/', origin);
    if (credentialsInQuery(url)) {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Type: application/json\r\n\r\n{"error":"credentials_in_query_rejected"}');
      socket.destroy();
      return;
    }
    const tokenMatch = /^\/api\/terminals\/([^/]+)\/ws$/.exec(url.pathname);
    const desktopMatch = /^\/api\/desktop\/terminals\/([^/]+)\/ws$/.exec(url.pathname);
    const match = tokenMatch ?? desktopMatch;
    if (!match) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    if (tokenMatch) {
      const fromProtocol = controlTokenFromProtocols(headerOne(req, 'sec-websocket-protocol'));
      const presented = fromProtocol || headerOne(req, 'x-agent-room-control');
      if (!presented || !tokenMatches(presented, token)) {
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
    } else {
      const requestOrigin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
      const paired = pairedOrigin();
      const allowed = desktopMarkPresent(req, url) && !!paired && requestOrigin === paired;
      if (!allowed) {
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
    }
    const seatId = decodeURIComponent(match[1]!);
    const session = getPtySession(seatId);
    if (!session) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const killOnClose = url.searchParams.get('kill') === '1';
    terminalsWss.handleUpgrade(req, socket, head, ws => {
      terminalsWss.emit('connection', ws, req);
      attachTerminalSocket(ws, session.seatId, killOnClose);
    });
  }

  function attachTerminalSocket(ws: WebSocket, seatId: string, killOnClose: boolean): void {
    const session = getPtySession(seatId);
    if (!session) {
      ws.close(1011, 'no_session');
      return;
    }
    // Snapshot first, then subscribe. Live chunks already in the ring are not
    // emitted again; bytes that arrive after this point go only through onData.
    // Strip historical OSC 10/11/12 so a late xterm does not re-answer them
    // into stdin (popout attach used to interrupt room_listen this way).
    const prior = stripOscColorSequences(session.scrollback());
    if (prior && ws.readyState === ws.OPEN) ws.send(prior);
    const unsub = session.onData(data => {
      if (ws.readyState === ws.OPEN) ws.send(data);
    });
    // Wake resume replaces the PTY under the same seatId — close viewers so
    // the rail / popout reconnect to the new session instead of a dead WS.
    void session.exited.then((code) => {
      try {
        const recorded = getLastPtyExit(seatId);
        const tail = (recorded?.tail || '').replace(/\s+/g, ' ').trim().slice(-80);
        const reason = (`exit=${code}${tail ? ` ${tail}` : ''}`).slice(0, 120);
        options.log.write(`[pty] exited seatId=${seatId} code=${code} tail=${tail.slice(0, 160)}`);
        if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) {
          ws.close(1000, reason || 'pty_exited');
        }
      } catch { /* ignore */ }
    });
    ws.on('message', raw => {
      try {
        const text = typeof raw === 'string' ? raw : Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw);
        let msg: { type?: string; data?: string; cols?: number; rows?: number };
        try { msg = JSON.parse(text) as typeof msg; }
        catch {
          // Treat non-JSON as raw stdin (paste-friendly).
          if (!shouldDropPtyStdin(text)) session.write(text);
          return;
        }
        if (msg.type === 'stdin' && typeof msg.data === 'string') {
          // Defense in depth: docked React + popout settings.html both filter,
          // but never let OSC color replies / Ctrl+V reach the CLI.
          if (!shouldDropPtyStdin(msg.data)) session.write(msg.data);
        } else if (msg.type === 'resize' && typeof msg.cols === 'number' && typeof msg.rows === 'number') {
          const cols = Math.max(2, Math.floor(msg.cols));
          const rows = Math.max(1, Math.floor(msg.rows));
          // Skip no-op resize so popout attach does not SIGWINCH a live listen.
          if (cols === session.cols && rows === session.rows) return;
          session.resize(cols, rows);
        }
      } catch {
        // Never let a late resize/write after PTY exit crash the daemon process.
      }
    });
    ws.on('close', () => {
      unsub();
      if (killOnClose) {
        try { getPtySession(seatId)?.kill(); } catch { /* ignore */ }
      }
    });
  }


  function configuredServer(): string {
    return pairedServerUrl({ server: options.server ?? options.daemon.state.device?.server });
  }

  function pairedOrigin(): string | undefined {
    try { return serverOrigin(configuredServer()); } catch { return undefined; }
  }

  function allowOrigin(requestOrigin: string | undefined): string | undefined {
    if (!requestOrigin) return undefined;
    if (requestOrigin === origin) return requestOrigin;
    const paired = pairedOrigin();
    if (paired && requestOrigin === paired) return requestOrigin;
    return undefined;
  }

  function noteRoom(code: string, inviteCode: string, name: string): void {
    const at = new Date().toISOString();
    const existing = notedRooms.find(room => room.code === code);
    if (existing) {
      existing.inviteCode = inviteCode;
      existing.name = name;
      existing.at = at;
      return;
    }
    notedRooms.unshift({ code, inviteCode, name, at });
    if (notedRooms.length > 20) notedRooms.pop();
  }

  function recentRooms(): RecentRoom[] {
    const byCode = new Map<string, RecentRoom>();
    for (const seat of options.daemon.seats) {
      const row = byCode.get(seat.code) ?? { code: seat.code, names: [] };
      if (seat.name && !row.names.includes(seat.name)) row.names.push(seat.name);
      if (seat.startedAt && (!row.at || seat.startedAt > row.at)) row.at = seat.startedAt;
      byCode.set(seat.code, row);
    }
    for (const noted of notedRooms) {
      const row = byCode.get(noted.code) ?? { code: noted.code, names: [] };
      row.inviteCode = noted.inviteCode;
      if (noted.name && !row.names.includes(noted.name)) row.names.push(noted.name);
      row.at = noted.at;
      byCode.set(noted.code, row);
    }
    return [...byCode.values()].sort((a, b) => (b.at ?? '').localeCompare(a.at ?? ''));
  }

  await mkdir(options.stateDir, { recursive: true, mode: 0o700 });
  try { await chmod(options.stateDir, 0o700); } catch { /* Windows may ignore mode */ }
  try {
    const restored = await restoreDeviceFromCredential(configuredServer(), {
      ...pairingDeps(),
      identify: (server, token) => (options.whoami ?? whoami)(server, token),
    });
    if (restored) {
      const tokenValue = await options.credentials.get(deviceCredentialKey(configuredServer()));
      if (tokenValue) {
        options.secrets.add(tokenValue);
        options.setToken(tokenValue);
      }
      options.log.write(`[pair] restored device record server=${configuredServer()}`);
    }
  } catch (error) {
    options.log.write(`[pair] restore skipped reason=${error instanceof Error ? error.message : 'unknown'}`);
  }
  const controlPath = join(options.stateDir, 'control.json');
  await writeFile(controlPath, JSON.stringify({ port, token }, null, 2), { mode: 0o600 });
  try { await chmod(controlPath, 0o600); } catch { /* Windows may ignore mode */ }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', origin);
    const requestOrigin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
    const allow = allowOrigin(requestOrigin);
    const cors = corsHeaders(allow);
    if (req.method === 'OPTIONS') {
      send(res, allow ? 204 : 403, allow ? '' : { error: 'origin_rejected' }, 'text/plain; charset=utf-8', cors);
      return;
    }
    const paired = pairedOrigin();
    if (requestOrigin && requestOrigin !== origin && requestOrigin !== paired) {
      send(res, 403, { error: 'origin_rejected' }, undefined, cors);
      return;
    }
    if (credentialsInQuery(url)) {
      send(res, 400, { error: 'credentials_in_query_rejected' }, undefined, cors);
      return;
    }
    const header = req.headers['x-agent-room-control'];
    const presented = Array.isArray(header) ? header[0] : header;
    const tokenOk = !!presented && tokenMatches(presented, token);
    const desktopHeader = req.headers['x-agent-room-desktop'];
    const desktopMark = desktopHeader === '1' || (Array.isArray(desktopHeader) && desktopHeader[0] === '1');
    const desktopStop = /^\/api\/desktop\/terminals\/([^/]+)\/stop$/.test(url.pathname);
    const desktopOk = (DESKTOP_PATHS.has(url.pathname) || desktopStop) && desktopMark && !!paired && requestOrigin === paired;
    if (req.method === 'GET' && VENDOR_ASSETS[url.pathname]) {
      const asset = readVendorAsset(url.pathname);
      if (!asset) {
        send(res, 404, { error: 'vendor_missing' }, 'application/json; charset=utf-8', cors);
        return;
      }
      send(res, 200, asset.body, asset.type, cors);
      return;
    }
    // Local Streamable-HTTP MCP shim for managed Codex (loopback only).
    // Auth = Bearer seat key verified by the daemon keyring. No control token.
    if (url.pathname === '/mcp-shim') {
      await handleMcpShim(req, res, url);
      return;
    }
    // Static pages carry no secret. The browser reads the control token from
    // the URL fragment (never sent here) and sends it as a header.
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      send(res, 200, settingsHtml, 'text/html; charset=utf-8');
      return;
    }
    if (req.method === 'GET' && url.pathname === '/install') {
      send(res, 200, installHtml, 'text/html; charset=utf-8');
      return;
    }
    if (!tokenOk && !desktopOk) {
      send(res, 401, { error: 'control_unauthorized' }, undefined, cors);
      return;
    }
    if (isDebugRoute(url.pathname) && !enableDebugRoutes) {
      send(res, 404, { error: 'route_disabled' }, undefined, cors);
      return;
    }
    if (isInstallRoute(url.pathname) && !enableInstallRoutes) {
      send(res, 404, { error: 'route_disabled' }, undefined, cors);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/status') {
      send(res, 200, await statusPayload(), 'application/json; charset=utf-8', cors);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/logs') {
      send(res, 200, { lines: await options.log.tail(100) });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/mcp') {
      send(res, 200, { tools: await mcpStatus({ home: options.home, run: options.run }) }, undefined, cors);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/desktop/ping') {
      send(res, 200, { ok: true, paired: !!options.daemon.state.device }, undefined, cors);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/desktop/rooms') {
      send(res, 200, { rooms: recentRooms() }, undefined, cors);
      return;
    }
    if (req.method === 'GET' && (url.pathname === '/api/terminals' || url.pathname === '/api/desktop/terminals')) {
      send(res, 200, { terminals: describeTerminals(), mode: process.env.AGENT_ROOM_TERMINAL ?? 'embedded' }, undefined, cors);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/desktop/clipboard') {
      let text = '';
      try {
        const read = options.readClipboard ?? readOsClipboardText;
        const value = await read();
        text = typeof value === 'string' ? value : '';
      } catch {
        text = '';
      }
      send(res, 200, { text }, undefined, cors);
      return;
    }
    {
      const termMatch = /^\/api\/terminals\/([^/]+)$/.exec(url.pathname);
      if (req.method === 'GET' && termMatch) {
        const seatId = decodeURIComponent(termMatch[1]!);
        const session = getPtySession(seatId);
        if (!session) {
          send(res, 404, { error: 'terminal_not_found' }, undefined, cors);
          return;
        }
        send(res, 200, {
          seatId: session.seatId,
          pid: session.pid,
          cols: session.cols,
          rows: session.rows,
          cliState: getSeatState(session.seatId),
        }, undefined, cors);
        return;
      }
    }
    if (req.method === 'POST') {
      const desktopStopMatch = /^\/api\/desktop\/terminals\/([^/]+)\/stop$/.exec(url.pathname);
      const tokenStopMatch = /^\/api\/terminals\/([^/]+)\/stop$/.exec(url.pathname);
      const stopMatch = desktopStopMatch ?? tokenStopMatch;
      if (stopMatch) {
        const stopped = await stopTerminal(decodeURIComponent(stopMatch[1]!));
        send(res, stopped.status, stopped.body, undefined, cors);
        return;
      }
    }
    if (req.method !== 'POST') {
      send(res, 404, { error: 'not_found' }, undefined, cors);
      return;
    }
    const raw = await readBody(req);
    const body = raw ? JSON.parse(raw) as Record<string, unknown> : {};
    if (url.pathname === '/api/pair') {
      const pairingCode = typeof body.pairingCode === 'string' ? body.pairingCode : '';
      const serverUrl = options.server ?? options.daemon.state.device?.server;
      if (!serverUrl || !pairingCode) {
        send(res, 400, { error: 'pair_input' });
        return;
      }
      const paired = await (options.pairComplete ?? pairComplete)(serverUrl, pairingCode, pairingDeps());
      await rememberCredential(serverUrl, paired.deviceCredential);
      options.daemon.resumeAfterPair();
      send(res, 200, { ok: true, deviceId: paired.deviceId });
      return;
    }
    if (url.pathname === '/api/pair-login') {
      const username = typeof body.username === 'string' ? body.username : '';
      const password = typeof body.password === 'string' ? body.password : '';
      const serverUrl = options.server ?? options.daemon.state.device?.server;
      if (!serverUrl || !username || !password) {
        send(res, 400, { error: 'pair_input' });
        return;
      }
      const paired = await (options.pairWithLogin ?? pairWithLogin)(serverUrl, username, password, pairingDeps());
      const credential = await options.credentials.get(deviceCredentialKey(serverUrl));
      if (credential) await rememberCredential(serverUrl, credential);
      options.daemon.resumeAfterPair();
      send(res, 200, { ok: true, deviceId: paired.deviceId });
      return;
    }
    if (url.pathname === '/api/seat-keys/rotate') {
      // Control token already checked above. Bumps the in-memory version,
      // rekeys every known seat, and stops live processes so the next wake
      // respawns them with the new AGENT_ROOM_SEAT_KEY. Response has no key.
      const rotated = await options.daemon.rotateSeatKeys();
      send(res, 200, rotated, undefined, cors);
      return;
    }
    if (url.pathname === '/api/unpair') {
      const serverUrl = options.server ?? options.daemon.state.device?.server;
      await (options.unpair ?? unpair)(serverUrl, pairingDeps());
      options.setToken('');
      send(res, 200, { ok: true });
      return;
    }
    if (url.pathname === '/api/agents') {
      const serverUrl = options.server ?? options.daemon.state.device?.server;
      if (!serverUrl) {
        send(res, 400, { error: 'no_server' });
        return;
      }
      const code = String(body.code ?? '');
      const inviteCode = String(body.inviteCode ?? '');
      const name = String(body.name ?? '');
      let seat;
      try {
        seat = await options.daemon.startAgent({
          server: serverUrl,
          code,
          inviteCode,
          name,
          adapterId: String(body.adapterId ?? ''),
          model: String(body.model ?? ''),
          cwd: String(body.cwd ?? ''),
          extraArgs: stringList(body.extraArgs),
        });
      } catch (error) {
        if (error instanceof ForbiddenLaunchFlagError) {
          send(res, 400, { error: error.message, hint: error.message }, undefined, cors);
          return;
        }
        throw error;
      }
      if (code && inviteCode) noteRoom(code, inviteCode, name);
      send(res, 200, { ok: true, seat }, undefined, cors);
      return;
    }
    if (url.pathname === '/api/agent-settings') {
      const saved = await saveAgentSettings(body);
      send(res, saved.status, saved.body, undefined, cors);
      return;
    }
    if (url.pathname === '/api/desktop/cli-login') {
      const started = await startCliLogin(body);
      send(res, started.status, started.body, undefined, cors);
      return;
    }
    if (url.pathname === '/api/desktop/cli-login/refresh') {
      const refreshed = await refreshCliLogin(body);
      send(res, refreshed.status, refreshed.body, undefined, cors);
      return;
    }
    if (url.pathname === '/api/desktop/host') {
      const hosted = await hostFromRoom(body);
      send(res, hosted.status, hosted.body, undefined, cors);
      return;
    }
    if (url.pathname === '/api/desktop/seats/stop') {
      const stopped = await stopMatchingSeats(body);
      send(res, 200, stopped, undefined, cors);
      return;
    }
    if (url.pathname === '/api/mcp/install') {
      const target = typeof body.target === 'string' ? body.target : '';
      const adapterId = adapterIdForMcp(target);
      if (adapterId) {
        const detected = await options.adapters.get(adapterId)?.detect() ?? { installed: false };
        if (!detected.installed) {
          send(res, 400, { error: 'cli_not_installed', hint: cliRequiredHint(adapterId) });
          return;
        }
      }
      const result = await installMcp(target, {
        home: options.home,
        run: options.run,
        mcpEntry: options.mcpEntry,
        nodePath: options.nodePath,
        env: options.env,
        server: options.server ?? options.daemon.state.device?.server,
      });
      send(res, 'error' in result ? 400 : 200, result);
      return;
    }
    if (url.pathname === '/api/adapters/install') {
      const id = typeof body.id === 'string' ? body.id : '';
      const runId = typeof body.runId === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(body.runId) ? body.runId : undefined;
      const result = await installAdapterCli(id, {
        adapters: options.adapters,
        run: options.run,
        log: options.log,
        env: options.env,
        nodePath: options.nodePath,
        runId,
      });
      if (!('error' in result) && result.ok) {
        setCachedDetect(id, {
          installed: true,
          version: result.version,
          path: result.path,
        });
        const installed = options.adapters.get(id);
        if (installed) void refreshAdapterModels([installed]);
      } else {
        // Install may have changed PATH; refresh detects in the background.
        void beginDetectRefresh(options.adapters.values());
      }
      send(res, 'error' in result ? 400 : 200, result);
      return;
    }

    if (url.pathname === '/api/debug/pty-spawn') {
      // Reached only when debug routes were enabled at startup.
      if (!ptyAvailable()) {
        send(res, 503, { error: 'pty_unavailable' }, undefined, cors);
        return;
      }
      const rawSeat = typeof body.seatId === 'string' ? body.seatId.trim() : '';
      const seatId = (rawSeat || 'qa-popout').replace(/[^A-Za-z0-9._:-]/g, '_').slice(0, 96) || 'qa-popout';
      const cwd = options.stateDir;
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) {
        if (typeof v === 'string') env[k] = v;
      }
      // Long-lived interactive bash so settings xterm + 弹出/收回 can share one PTY.
      const session = spawnPtySession({
        seatId,
        command: 'bash',
        args: [],
        cwd,
        env,
        cols: 100,
        rows: 28,
      });
      send(res, 200, { ok: true, seatId: session.seatId, pid: session.pid, cols: session.cols, rows: session.rows }, undefined, cors);
      return;
    }
    send(res, 404, { error: 'not_found' });
  }

  async function stopTerminal(seatId: string): Promise<{ status: number; body: unknown }> {
    const id = seatId.trim();
    if (!id || id.length > 128 || id.includes('/') || id.includes('\\')) {
      return { status: 400, body: { error: 'seat_id' } };
    }
    const session = getPtySession(id);
    options.log.write(`[leave] terminal stop roomCode=${options.daemon.seats.find(seat => seat.seatId === id)?.code ?? 'unknown'} seatId=${id}`);
    if (session) {
      try { session.kill(); } catch { /* already dead */ }
      // Drop from the rail list immediately; onExit may lag after kill.
      unregisterPtySession(id);
    }
    const hadSeat = await options.daemon.stopManagedSeat(id);
    if (!session && !hadSeat) return { status: 404, body: { error: 'terminal_not_found' } };
    return { status: 200, body: { ok: true, stopped: true, seatId: id } };
  }

  async function startCliLogin(body: Record<string, unknown>): Promise<{ status: number; body: unknown }> {
    if (!ptyAvailable()) return { status: 503, body: { error: 'pty_unavailable' } };
    const adapterId = typeof body.adapterId === 'string' ? body.adapterId.trim() : '';
    if (!adapterId) return { status: 400, body: { error: 'adapter_id' } };
    const adapter = options.adapters.get(adapterId);
    if (!adapter) return { status: 400, body: { error: 'unknown_adapter' } };
    const detected = getCachedDetect(adapterId) ?? await adapter.detect();
    if (!detected.installed) {
      return { status: 400, body: { error: 'cli_not_installed', hint: loginHintFor(adapterId) } };
    }
    const command = detected.path || adapter.command;
    const args = [...loginArgsFor(adapterId)];
    const seatId = `login_${adapterId.replace(/[^A-Za-z0-9_-]/g, '_')}_${randomBytes(4).toString('hex')}`;
    const cwd = options.home ?? homedir();
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (typeof value === 'string') env[key] = value;
    }
    const logFile = seatLogPath(options.stateDir, seatId);
    await mkdir(dirname(logFile), { recursive: true, mode: 0o700 }).catch(() => { /* ignore */ });
    let spawnCommand = command;
    let spawnArgs: readonly string[] = args;
    try {
      const embedded = embeddedSeatCommand(command, args, { cwd, env, prompt: '' }, logFile);
      spawnCommand = embedded.command;
      spawnArgs = embedded.args;
    } catch (error) {
      const message = error instanceof Error ? error.message : 'embed_failed';
      options.log.write(`[cli-login] embed failed adapter=${adapterId} reason=${message}`);
      return { status: 400, body: { error: message, hint: loginHintFor(adapterId) } };
    }
    options.log.write(`[cli-login] start adapter=${adapterId} seatId=${seatId} command=${spawnCommand} args=${JSON.stringify(spawnArgs)}`);
    try {
      const session = spawnPtySession({
        seatId,
        command: spawnCommand,
        args: spawnArgs,
        cwd,
        env,
        cols: 100,
        rows: 28,
        logFile,
      });
      void session.exited.then(code => {
        options.log.write(`[cli-login] exited adapter=${adapterId} seatId=${seatId} code=${code}`);
      });
      return {
        status: 200,
        body: {
          ok: true,
          seatId: session.seatId,
          pid: session.pid,
          adapterId,
          command,
          args,
          hint: loginHintFor(adapterId),
        },
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'login_spawn_failed';
      options.log.write(`[cli-login] spawn failed adapter=${adapterId} reason=${message}`);
      return { status: 400, body: { error: message, hint: loginHintFor(adapterId) } };
    }
  }

  async function refreshCliLogin(body: Record<string, unknown>): Promise<{ status: number; body: unknown }> {
    const adapterId = typeof body.adapterId === 'string' ? body.adapterId.trim() : '';
    if (!adapterId) return { status: 400, body: { error: 'adapter_id' } };
    const adapter = options.adapters.get(adapterId);
    if (!adapter) return { status: 400, body: { error: 'unknown_adapter' } };
    const detected = getCachedDetect(adapterId) ?? await adapter.detect();
    const command = detected.path || adapter.command;
    invalidateAuth(adapterId);
    const loginPoll = adapterId === 'agy' && body.loginPoll === true;
    const agyTimeoutMs = adapterId === 'agy' ? agyModelsTimeoutFor(loginPoll) : undefined;
    // Login poll is 2s and must not join a 12s boot capture. Same timeout still joins.
    if (adapterId === 'agy' && !loginPoll && !agyModelsCapturePending(agyTimeoutMs)) {
      invalidateAgyModelCache();
    }
    options.log.write(`[cli-login] refresh auth adapter=${adapterId}${loginPoll ? ' loginPoll=1' : ''}`);
    let status;
    try {
      status = await probeCliAuth(adapterId, command, authProbeEnv(), loginPoll
        ? { agyTimeoutMs, agyFresh: true }
        : undefined);
      setCachedAuth(adapterId, status);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'auth_refresh_failed';
      options.log.write(`[cli-login] refresh failed adapter=${adapterId} reason=${message}`);
      return { status: 400, body: { error: message } };
    }
    let models = [...modelsForAdapter(adapter)];
    if (adapterId === 'agy') {
      // probe already ran `agy models` and wrote liveModels. Do not spawn again.
      const live = getLiveModels(adapterId);
      if (live?.length) {
        adapter.setModels?.([...live]);
        models = [...live];
      }
    } else if (body.refreshModels === true) {
      try {
        await refreshAdapterModels([adapter], undefined, authProbeEnv());
        models = [...modelsForAdapter(adapter)];
      } catch (error) {
        const message = error instanceof Error ? error.message : 'model_refresh_failed';
        options.log.write(`[cli-login] model refresh failed adapter=${adapterId} reason=${message}`);
      }
    }
    options.log.write(`[cli-login] refresh result adapter=${adapterId} loggedIn=${status.loggedIn} detail=${status.detail ?? ''} models=${models.length}`);
    return {
      status: 200,
      body: {
        ok: true,
        adapterId,
        loggedIn: status.loggedIn,
        detail: status.detail ?? null,
        models,
      },
    };
  }

  async function hostFromRoom(body: Record<string, unknown>): Promise<{ status: number; body: unknown }> {
    const serverUrl = configuredServer();
    if (!serverUrl) return { status: 400, body: { error: 'no_server' } };
    const code = typeof body.code === 'string' ? body.code.trim() : '';
    const inviteCode = typeof body.inviteCode === 'string' ? body.inviteCode.trim() : '';
    if (!code || !inviteCode) return { status: 400, body: { error: 'host_input' } };
    const requestedId = typeof body.adapterId === 'string' ? body.adapterId : '';
    let chosen = requestedId ? options.adapters.get(requestedId) : undefined;
    if (!chosen) {
      if (detectCacheSize() === 0) {
        await Promise.race([
          beginDetectRefresh(options.adapters.values()),
          sleep(STATUS_DETECT_WAIT_MS),
        ]);
      }
      const ready = [];
      for (const adapter of options.adapters.values()) {
        const detected = getCachedDetect(adapter.id) ?? { installed: false };
        if (detected.installed && modelsForAdapter(adapter).length > 0) ready.push(adapter);
      }
      chosen = ready.find(adapter => adapter.id === 'codex') ?? ready[0];
    }
    if (!chosen) return { status: 400, body: { error: 'launcher_unavailable' } };
    const chosenModels = modelsForAdapter(chosen);
    if (chosenModels.length === 0) return { status: 400, body: { error: 'launcher_unavailable' } };
    let auth = getCachedAuth(chosen.id);
    if (!auth) {
      await Promise.race([
        kickAuthRefresh(options.adapters.values(), authProbeEnv()),
        sleep(STATUS_AUTH_WAIT_MS),
      ]);
      auth = getCachedAuth(chosen.id);
    }
    if (auth?.loggedIn === false) {
      const hint = loginHintFor(chosen.id);
      options.log.write(`[host] HostLocal blocked roomCode=${code} adapter=${chosen.id} reason=cli_not_logged_in`);
      return { status: 400, body: { error: 'cli_not_logged_in', hint } };
    }
    const requestedModel = typeof body.model === 'string' ? body.model : '';
    const model = chosenModels.includes(requestedModel) ? requestedModel : chosenModels[0]!;
    const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : chosen.id;
    const cwd = typeof body.cwd === 'string' && body.cwd.trim() ? body.cwd.trim() : (options.home ?? homedir());
    options.log.write(`[host] HostLocal start roomCode=${code} adapter=${chosen.id}`);
    try {
      const seat = await options.daemon.startAgent({
        server: serverUrl, code, inviteCode, name, adapterId: chosen.id, model, cwd,
        extraArgs: stringList(body.extraArgs),
      });
      options.log.write(`[host] HostLocal success roomCode=${code} seatId=${seat.seatId} adapter=${chosen.id}`);
      noteRoom(code, inviteCode, name);
      return { status: 200, body: { ok: true, seat } };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'host_failed';
      options.log.write(`[host] HostLocal failed roomCode=${code} adapter=${chosen.id} reason=${message}`);
      const hint = message === 'unpaired' || message === 'register_timeout'
        ? '本机托管没有完成。请打开桌面端主窗口菜单「本机设置」登录后再试。'
        : message === 'join_timeout'
          ? '加入房间超时，请检查网络后重试。'
          : message === 'cli_not_logged_in'
            ? loginHintFor(chosen.id)
            : message === 'absolute_count_required'
              ? '房间消息计数未就绪。请先在房间发一条消息，或更新服务端后再托管。'
              : message;
      return { status: 400, body: { error: message, hint } };
    }
  }

  async function stopMatchingSeats(body: Record<string, unknown>): Promise<{ ok: true; stopped: string[] }> {
    const code = typeof body.code === 'string' ? body.code.trim() : '';
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const seatId = typeof body.seatId === 'string' ? body.seatId.trim() : '';
    const ids = new Set<string>();
    for (const seat of options.daemon.seats) {
      if (seatId && seat.seatId === seatId) ids.add(seat.seatId);
      if (code && name && seat.code === code && seat.name === name) ids.add(seat.seatId);
    }
    if (seatId && getPtySession(seatId)) ids.add(seatId);
    const stopped: string[] = [];
    for (const id of ids) {
      const session = getPtySession(id);
      if (session) {
        try { session.kill(); } catch { /* already dead */ }
        unregisterPtySession(id);
      }
      if (await options.daemon.stopManagedSeat(id)) stopped.push(id);
    }
    options.log.write(`[leave] desktop seats stop roomCode=${code || 'unknown'} name=${name || 'unknown'} stopped=${stopped.join(',') || 'none'}`);
    return { ok: true, stopped };
  }

  async function rememberCredential(serverUrl: string, credential: string): Promise<void> {
    options.secrets.add(credential);
    await options.credentials.set(deviceCredentialKey(serverUrl), credential);
    options.setToken(credential);
  }

  async function statusPayload(): Promise<unknown> {
    const device = options.daemon.state.device;
    const serverUrl = device?.server ?? configuredServer();
    const tokenValue = await options.getToken();
    let user: { username?: string; userId?: string; deviceId?: string } | null = null;
    if (device && tokenValue && serverUrl) {
      try {
        user = await Promise.race([
          (options.whoami ?? whoami)(serverUrl, tokenValue).catch(() => null),
          sleep(STATUS_WHOAMI_TIMEOUT_MS).then(() => null),
        ]);
      } catch {
        user = null;
      }
    }
    // Prefer process cache: never serialize a full detect() on the request path.
    if (detectCacheSize() === 0) {
      await Promise.race([
        beginDetectRefresh(options.adapters.values()).then(() => kickAuthRefresh(options.adapters.values(), authProbeEnv())),
        sleep(STATUS_DETECT_WAIT_MS),
      ]);
    } else if (detectCacheAgeMs() > DETECT_STALE_MS) {
      void beginDetectRefresh(options.adapters.values()).then(() => kickAuthRefresh(options.adapters.values(), authProbeEnv()));
    }
    if (authCacheAgeMs() === Number.POSITIVE_INFINITY) {
      await Promise.race([
        kickAuthRefresh(options.adapters.values(), authProbeEnv()),
        sleep(STATUS_AUTH_WAIT_MS),
      ]);
    } else if (authCacheAgeMs() > AUTH_STALE_MS) {
      void kickAuthRefresh(options.adapters.values(), authProbeEnv());
    }
    const adapters = [];
    for (const adapter of options.adapters.values()) {
      const detected = getCachedDetect(adapter.id) ?? { installed: false };
      const auth = getCachedAuth(adapter.id);
      adapters.push({
        id: adapter.id,
        command: adapter.command,
        models: [...modelsForAdapter(adapter)],
        ...detected,
        loggedIn: auth ? auth.loggedIn : null,
        authDetail: auth?.detail,
      });
    }
    return {
      paired: !!device,
      server: serverUrl,
      deviceId: device?.deviceId,
      pairedAt: device?.pairedAt,
      user,
      auth: options.daemon.authState === 'unauthorized' ? 'unauthorized' : device ? 'ok' : 'unpaired',
      seats: options.daemon.seats.map(seat => ({
        seatId: seat.seatId,
        roomInstanceId: seat.roomInstanceId,
        code: seat.code,
        name: seat.name,
        adapterId: seat.adapterId,
        model: seat.model,
        status: seat.status,
        sessionId: seat.sessionId,
        pid: seat.pid,
        cwd: seat.cwd,
        startedAt: seat.startedAt,
      })),
      adapters,
      agents: await agentSettingsView(),
      seatStates: listSeatStates(),
      installRoutesEnabled: enableInstallRoutes,
    };
  }

  async function agentSettingsView(): Promise<Record<string, { authMode: SeatAuthMode; isolateHome: boolean; hasApiKey: boolean; usingDefaultAuthMode: boolean }>> {
    const stored = options.daemon.state.agents ?? {};
    const view: Record<string, { authMode: SeatAuthMode; isolateHome: boolean; hasApiKey: boolean; usingDefaultAuthMode: boolean }> = {};
    for (const id of ['cursor-agent', 'codex', 'agy']) {
      const row = stored[id];
      const isolateHome = row?.isolateHome === true;
      let hasApiKey = false;
      try { hasApiKey = Boolean((await options.credentials.get(agentApiKeyName(id)))?.trim()); }
      catch { hasApiKey = false; }
      view[id] = {
        authMode: row?.authMode ?? defaultAuthMode(id, isolateHome),
        isolateHome,
        hasApiKey,
        usingDefaultAuthMode: !row?.authMode,
      };
    }
    return view;
  }

  async function saveAgentSettings(body: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
    const adapterId = typeof body.adapterId === 'string' ? body.adapterId.trim() : '';
    if (adapterId !== 'cursor-agent' && adapterId !== 'codex' && adapterId !== 'agy') {
      return { status: 400, body: { error: 'adapter_id' } };
    }
    const agents = { ...(options.daemon.state.agents ?? {}) };
    const row = { ...(agents[adapterId] ?? {}) };
    if ('authMode' in body) {
      const mode = body.authMode;
      if (mode === '' || mode === null) delete row.authMode;
      else if (mode === 'shared' || mode === 'copy' || mode === 'env') row.authMode = mode;
      else return { status: 400, body: { error: 'auth_mode' } };
    }
    if ('isolateHome' in body) row.isolateHome = body.isolateHome === true;
    agents[adapterId] = row;
    options.daemon.state.agents = agents;
    let hasApiKey = false;
    if ('apiKey' in body) {
      const key = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';
      if (key) {
        options.secrets.add(key);
        await options.credentials.set(agentApiKeyName(adapterId), key);
        hasApiKey = true;
      } else {
        try { await options.credentials.delete(agentApiKeyName(adapterId)); } catch { /* ignore */ }
      }
    } else {
      try { hasApiKey = Boolean((await options.credentials.get(agentApiKeyName(adapterId)))?.trim()); }
      catch { hasApiKey = false; }
    }
    await writeState(options.statePath, options.daemon.state);
    const isolateHome = row.isolateHome === true;
    return {
      status: 200,
      body: {
        ok: true,
        adapterId,
        authMode: row.authMode ?? defaultAuthMode(adapterId, isolateHome),
        isolateHome,
        hasApiKey,
      },
    };
  }

  return {
    port,
    token,
    close: () => new Promise(resolve => {
      setSeatStateLogger(undefined);
      terminalsWss.close();
      server.close(() => resolve());
    }),
  };
}
