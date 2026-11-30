import { chmod, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { dirname as posixDirname, isAbsolute as posixIsAbsolute, join as posixJoin } from 'node:path/posix';
import { dirname as winDirname, isAbsolute as winIsAbsolute, join as winJoin, resolve as winResolve } from 'node:path/win32';
import { fileURLToPath } from 'node:url';
import { resolveCommand } from './adapter.js';
import { DEFAULT_PAIRED_SERVER, forNodeArgv } from './mcpconfig.js';

/** Default MCP server key written by desktop 一键配置 into the user-global config. */
export const DEFAULT_MCP_ALIAS = 'agent-room';

/**
 * Antigravity MCP server key for both the user-global config and the seat
 * workspace (`<cwd>/.agents/mcp_config.json`). The names match on purpose:
 * a server that is already running keeps the name
 * (https://antigravity.google/docs/settings/), so two different keys would
 * start the wrong one. Both entries are the same stdio mcp-shim. The shim
 * reads `AGENT_ROOM_SEAT_KEY` from the environment it inherits from agy
 * (agy does not expand `${VAR}` inside the config file; antigravity-cli#233).
 */
export const AGY_SEAT_MCP_SERVER = DEFAULT_MCP_ALIAS;

/** True when path is this wake-agent entry (packaged .mjs or src/index). */
export function isDaemonShimEntry(path: string): boolean {
  const normalized = path.replace(/\\/g, '/').toLowerCase();
  if (!normalized) return false;
  if (normalized.endsWith('agent-room-daemon.mjs')) return true;
  if (normalized.includes('/tools/wake-agent/') && /(^|\/)index\.(ts|js|mjs)$/.test(normalized)) return true;
  if (normalized.endsWith('/wake-agent/src/index.ts')) return true;
  return false;
}

/** Eager native tool name: `mcp_` + server + `_` + tool (https://antigravity.google/docs/mcp/). */
export function agyEagerToolName(tool: string, server = AGY_SEAT_MCP_SERVER): string {
  return `mcp_${server}_${tool}`;
}

export function defaultRoomsDir(stateDir: string, env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.AGENT_ROOM_ROOMS_DIR?.trim();
  if (fromEnv) return fromEnv;
  // stateDir is usually `<install>/logs` (Win) or a posix path in tests.
  if (stateDir.includes('\\') || /^[A-Za-z]:/.test(stateDir)) {
    return winJoin(winDirname(stateDir), 'rooms');
  }
  return posixJoin(posixDirname(stateDir), 'rooms');
}


export function sharedRulesPath(roomsDir: string): string {
  return join(roomsDir, 'rules.md');
}

/** Folder name under rooms/<code>/ — human-readable CLI+职位, unique via seatId suffix when needed. */
export function seatFolderName(adapterId: string, name: string, seatId: string): string {
  const base = sanitizeSegment(`${adapterId}-${name}`);
  const id = sanitizeSegment(seatId);
  if (base && id && !base.endsWith(id)) return `${base}__${id}`;
  return base || id || 'seat';
}

export function seatDirPath(roomsDir: string, code: string, adapterId: string, name: string, seatId: string): string {
  return join(roomsDir, sanitizeSegment(code) || 'room', seatFolderName(adapterId, name, seatId));
}

/** Legacy path — only used to delete leftover state.md from older builds. */
export function seatStatePath(seatDir: string): string {
  return join(seatDir, 'state.md');
}

export function sanitizeSegment(value: string): string {
  return value
    .trim()
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^\.+|\.+$/g, '')
    .slice(0, 80);
}

/** Shared outer rules — one copy for all seats; do not put seatKey here. */
export function sharedRulesMarkdown(): string {
  const listen = agyEagerToolName('room_listen');
  const send = agyEagerToolName('room_send');
  const sleep = agyEagerToolName('room_sleep');
  return [
    '# Agent Room 托管规则',
    '',
    '禁止：读/写 state.md；改配置或 MCP；room_join；索要邀请码；主动发「已上线」；编造 seatKey（传 managed:{} 或空串，shim 补全）；用 shell/文件探测或打开 AGENTS.md/GEMINI.md/安装盘路径。MCP 已预批，直接调用。',
    '',
    '游标：唤醒 N 只作 room_listen 的 since，不能当 room_sleep 的 cursor。room_sleep 用最近一次 listen 返回的 cursor。replyMode 以 listen 返回为准。',
    '',
    `工具：Codex/Cursor 直接调 room_listen/room_send/room_sleep。agy 不要裸名，用 ${listen} / ${send} / ${sleep}，或 call_mcp_tool(ServerName=${AGY_SEAT_MCP_SERVER})。`,
    '',
    '流程（房间码、职位见启动提示和「本座位」）：',
    '1. room_listen({code,name,since:N,timeoutMs:0,managed:{}}) 只一次；more 则用返回 cursor 再听（不再带 timeoutMs:0）直到 more 消失。禁止 timeoutMs:0 连打。',
    '2. 被@或有工作：先 room_send 短确认（≤15字，如「收到，我看一下」，不答内容），再干活，再 room_send 完整回复。每条@各一次。',
    '3. room_listen({code,name,since:<cursor>,managed:{}}) 省略 timeoutMs 做 hold。',
    '4. hold 中又被@：重复 2，再回 3。',
    '5. Quiet / listenStatus=sleep / nextAction=room_sleep：room_sleep({code,name,cursor:<最近listen的cursor>,seatKey:""}) 后结束。禁止追历史后立刻 sleep，禁止 Quiet 后再 listen。',
  ].join('\n');
}

/**
 * Project doc for CLIs that auto-load AGENTS.md / GEMINI.md from the seat cwd.
 * Inline the shared wake rules so Codex need not open absolute install-disk paths
 * via the sandboxed file-read tool (which can hang under Windows elevated sandbox).
 */
export function seatAgentsMarkdown(input: {
  rulesPath: string;
  code?: string;
  name?: string;
  mcpAlias?: string;
}): string {
  const code = (input.code ?? '').trim();
  const name = (input.name ?? '').trim();
  const alias = (input.mcpAlias ?? '').trim() || DEFAULT_MCP_ALIAS;
  // rulesPath is kept for callers. Do not print it: Codex must not open the install-disk file.
  void input.rulesPath;
  const identity = [
    code ? `- 房间码：\`${code}\`` : '',
    name ? `- 职位：\`${name}\`` : '',
    `- MCP 别名：\`${alias}\``,
    '- seatKey 由本机 mcp-shim 补全，不要编造，不要用 shell 读。',
  ].filter(Boolean);
  return [
    sharedRulesMarkdown().trimEnd(),
    '',
    '## 本座位',
    '',
    ...identity,
    '',
  ].join('\n');
}

async function writeSharedFile(path: string, body: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, body, { mode: 0o644 });
  try { await chmod(path, 0o644); } catch { /* Windows */ }
}

/** Seat-private config. 0600 so a literal seatKey is not world-readable. */
async function writePrivateFile(path: string, body: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  try { await chmod(dirname(path), 0o700); } catch { /* Windows */ }
  await writeFile(path, body, { mode: 0o600 });
  try { await chmod(path, 0o600); } catch { /* Windows */ }
}

export async function ensureSharedRules(roomsDir: string): Promise<string> {
  const path = sharedRulesPath(roomsDir);
  let existing = '';
  try { existing = await readFile(path, 'utf8'); } catch { /* create */ }
  const next = sharedRulesMarkdown();
  // Markers must be present in `next`. Old long-copy phrases are positive
  // signals only — requiring them would rewrite the new file on every start.
  const staleLongCopy = existing.includes('Get-Location')
    || existing.includes('(Get-Location).Path')
    || existing.includes('启动后立刻 `room_listen`')
    || existing.includes('stdio mcp-shim')
    || existing.includes('禁止编造 seatKey')
    || existing.includes('禁止把唤醒句里的起始动作游标当作 room_sleep 的 cursor')
    || existing.includes('agent-room-seat')
    || existing.includes('不要调用全局')
    || existing.includes('禁止 `managed: {}`')
    || existing.includes('座位状态文件');
  if (
    !existing
    || existing !== next
    || staleLongCopy
    || !existing.includes('不能当 room_sleep 的 cursor')
    || !existing.includes('先 room_send 短确认')
    || !existing.includes('省略 timeoutMs 做 hold')
    || !existing.includes(agyEagerToolName('room_listen'))
    || !existing.includes('禁止 timeoutMs:0 连打')
  ) {
    await writeSharedFile(path, next);
  }
  return path;
}

/** Loopback HTTP mcp-shim URL for managed seats (Codex -c / Cursor project mcp.json). */
export function resolveMcpShimUrl(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.AGENT_ROOM_MCP_SHIM_URL?.trim() || '';
  if (fromEnv) return fromEnv.replace(/\/+$/, '');
  const port = (env.AGENT_ROOM_CONTROL_PORT || '17421').trim() || '17421';
  return `http://127.0.0.1:${port}/mcp-shim`;
}

/** True when URL is loopback only — never write a remote host into seat MCP config. */
export function isLoopbackMcpShimUrl(url: string): boolean {
  return /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|\?|#|$)/i.test(url.trim());
}

/**
 * Seat-cwd Cursor CLI permissions. Tool allowlist only — not approvalMode
 * unrestricted / --yolo (those would allow shell commands too).
 * Current CLI schema requires permissions.deny to be a string array; omitting
 * it fails validation of the seat project file (`create-chat` exits 1).
 * The seat `.cursor/cli.json` lives in the managed temp seat directory and
 * uses `deny: []` so the schema check passes. This does not edit the user's
 * ~/.cursor/cli-config.json.
 */
export function cursorSeatCliConfig(alias = DEFAULT_MCP_ALIAS): string {
  return `${JSON.stringify({
    permissions: {
      allow: [`Mcp(${alias}:*)`],
      deny: [],
    },
  }, null, 2)}\n`;
}

/**
 * Cursor project MCP config for a managed seat cwd.
 * Project `.cursor/mcp.json` overrides ~/.cursor/mcp.json, so HostLocal Cursor
 * hits the daemon mcp-shim (Bearer seatKey) instead of www.agent-room.com.
 */
export function cursorSeatMcpConfig(shimUrl: string, alias = DEFAULT_MCP_ALIAS): string {
  const url = shimUrl.trim().replace(/\/+$/, '');
  return `${JSON.stringify({
    mcpServers: {
      [alias]: {
        type: 'http',
        url,
        headers: {
          Authorization: 'Bearer ${env:AGENT_ROOM_SEAT_KEY}',
        },
      },
    },
  }, null, 2)}\n`;
}

/**
 * Antigravity loads MCP from `command` / `args` stdio
 * (https://antigravity.google/docs/mcp/). Global and workspace entries use
 * this same server key and the same command. No seatKey: the mcp-shim
 * process inherits `AGENT_ROOM_SEAT_KEY` from the agy process that spawned
 * it. That is process inheritance, not `${VAR}` expansion in the file
 * (antigravity-cli#233). `timeoutSeconds: 600` matches the official long-tool
 * example; room_listen holds ~30–40s. `eager: true` registers
 * `mcp_<server>_<tool>` as a native tool. No `background` flag.
 */
const AGY_LEGACY_PLUGIN_DIR = 'agent-room-seat';

export interface AgyStdioLaunch {
  command: string;
  script: string;
}

/** Public MCP origin only. Loopback, userinfo, and query strings are dropped. */
export function agyPublicBaseUrl(raw?: string): string {
  return parseAgyPublicBase(raw) ?? DEFAULT_PAIRED_SERVER;
}

/** Like {@link agyPublicBaseUrl} but returns undefined when raw is unusable. */
export function parseAgyPublicBase(raw?: string): string | undefined {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed) return undefined;
  let url: URL;
  try { url = new URL(trimmed); } catch { return undefined; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
  // userinfo, query, and hash can carry tokens. Keep origin/path only.
  if (url.username || url.password) return undefined;
  const withPath = `${url.origin}${url.pathname}`;
  if (isLoopbackMcpShimUrl(withPath) || isLoopbackMcpShimUrl(url.origin)) return undefined;
  let path = url.pathname.replace(/\/+$/, '');
  if (path.toLowerCase().endsWith('/mcp')) path = path.slice(0, -'/mcp'.length).replace(/\/+$/, '');
  return path ? `${url.origin}${path}` : url.origin;
}

/**
 * Previous global/plugin `serverUrl` or `url`, or an existing stdio
 * `env.AGENT_ROOM_BASE_URL`. Authorization / seatKey are ignored.
 */
export function baseFromMcpServerEntry(entry: unknown): string | undefined {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return undefined;
  const record = entry as Record<string, unknown>;
  const rawUrl = typeof record.serverUrl === 'string'
    ? record.serverUrl
    : typeof record.url === 'string'
      ? record.url
      : undefined;
  const fromUrl = rawUrl ? parseAgyPublicBase(rawUrl) : undefined;
  if (fromUrl) return fromUrl;
  const env = record.env;
  if (!env || typeof env !== 'object' || Array.isArray(env)) return undefined;
  const base = (env as Record<string, unknown>).AGENT_ROOM_BASE_URL;
  return typeof base === 'string' ? parseAgyPublicBase(base) : undefined;
}

export function agyStdioMcpServer(launch: AgyStdioLaunch, baseUrl?: string): {
  command: string;
  args: [string, 'mcp-shim'];
  timeoutSeconds: 600;
  env: { AGENT_ROOM_BASE_URL: string };
  tools: {
    room_listen: { eager: true };
    room_sleep: { eager: true };
    room_send: { eager: true };
  };
} {
  return {
    command: launch.command,
    args: [launch.script, 'mcp-shim'],
    timeoutSeconds: 600,
    env: { AGENT_ROOM_BASE_URL: agyPublicBaseUrl(baseUrl) },
    tools: {
      room_listen: { eager: true },
      room_sleep: { eager: true },
      room_send: { eager: true },
    },
  };
}

export function agyStdioMcpConfig(launch: AgyStdioLaunch, baseUrl?: string): string {
  return `${JSON.stringify({
    mcpServers: { [AGY_SEAT_MCP_SERVER]: agyStdioMcpServer(launch, baseUrl) },
  }, null, 2)}\n`;
}

function basenameLooksLikeNode(path: string): boolean {
  const base = path.split(/[\\/]/).pop()?.toLowerCase() ?? '';
  return base === 'node' || base === 'node.exe';
}

function pathStyle(sample: string): 'win32' | 'posix' {
  return sample.includes('\\') || /^[A-Za-z]:/.test(sample) ? 'win32' : 'posix';
}

async function existingFile(raw: string): Promise<string | undefined> {
  const cleaned = forNodeArgv(raw.trim());
  if (!cleaned) return undefined;
  const absolute = winIsAbsolute(cleaned) || posixIsAbsolute(cleaned) || isAbsolute(cleaned)
    ? cleaned
    : (process.platform === 'win32' ? winResolve(cleaned) : posixIsAbsolute(cleaned) ? cleaned : resolve(cleaned));
  try {
    const info = await stat(absolute);
    return info.isFile() ? absolute : undefined;
  } catch {
    return undefined;
  }
}

type EnvFile = { status: 'unset' } | { status: 'missing' } | { status: 'ok'; path: string };

async function fileFromEnv(raw: string | undefined, env: NodeJS.ProcessEnv, mustBeNode: boolean): Promise<EnvFile> {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed) return { status: 'unset' };
  if (!trimmed.includes('/') && !trimmed.includes('\\')) {
    const found = resolveCommand(trimmed, env.PATH ?? '');
    if (!found) return { status: 'missing' };
    const absolute = await existingFile(found);
    if (!absolute || (mustBeNode && !basenameLooksLikeNode(absolute))) return { status: 'missing' };
    return { status: 'ok', path: absolute };
  }
  const absolute = await existingFile(trimmed);
  if (!absolute || (mustBeNode && !basenameLooksLikeNode(absolute))) return { status: 'missing' };
  return { status: 'ok', path: absolute };
}

async function firstShimFile(candidates: Array<string | undefined>): Promise<string | undefined> {
  for (const candidate of candidates) {
    if (!candidate || !isDaemonShimEntry(candidate)) continue;
    const found = await existingFile(candidate);
    if (found) return found;
  }
  return undefined;
}

function daemonBesideNode(nodePath: string): string | undefined {
  const api = pathStyle(nodePath) === 'win32'
    ? { dirname: winDirname, basename: (p: string) => win32Basename(p), join: winJoin }
    : { dirname: posixDirname, basename: (p: string) => posixBasename(p), join: posixJoin };
  let dir = api.dirname(nodePath);
  if (api.basename(dir).toLowerCase() === 'bin') dir = api.dirname(dir);
  if (api.basename(dir).toLowerCase() !== 'node') return undefined;
  return api.join(api.dirname(dir), 'daemon', 'agent-room-daemon.mjs');
}

function nodeBesideDaemon(scriptPath: string): string[] {
  const win = pathStyle(scriptPath) === 'win32';
  const dir = win ? winDirname(scriptPath) : posixDirname(scriptPath);
  const base = (win ? win32Basename(dir) : posixBasename(dir)).toLowerCase();
  if (base !== 'daemon') return [];
  const root = win ? winDirname(dir) : posixDirname(dir);
  const join = win ? winJoin : posixJoin;
  return [
    join(root, 'node', 'node.exe'),
    join(root, 'node', 'node'),
    join(root, 'node', 'bin', 'node'),
  ];
}

function win32Basename(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] ?? '';
}

function posixBasename(path: string): string {
  const parts = path.split('/');
  return parts[parts.length - 1] ?? '';
}

/**
 * Absolute node binary and daemon script for the shared stdio MCP entry.
 * `AGENT_ROOM_NODE` / `AGENT_ROOM_DAEMON_SCRIPT` win when they name a real
 * file. Otherwise node is `process.execPath` only when that file is node
 * (never `Agent Room.exe`), and the script is `process.argv[1]` when
 * {@link isDaemonShimEntry} matches. A set-but-missing env path does not
 * fall through.
 */
export async function resolveAgyShimLaunch(input: {
  env?: NodeJS.ProcessEnv;
  execPath?: string;
  argv1?: string;
  moduleUrl?: string;
} = {}): Promise<AgyStdioLaunch | undefined> {
  const env = input.env ?? process.env;
  const scriptEnv = await fileFromEnv(env.AGENT_ROOM_DAEMON_SCRIPT, env, false);
  if (scriptEnv.status === 'missing') return undefined;
  const nodeEnv = await fileFromEnv(env.AGENT_ROOM_NODE, env, true);
  if (nodeEnv.status === 'missing') return undefined;

  let script = scriptEnv.status === 'ok' ? scriptEnv.path : undefined;
  let command = nodeEnv.status === 'ok' ? nodeEnv.path : undefined;
  const modulePath = fileURLToPath(input.moduleUrl ?? import.meta.url);
  if (!script) {
    script = await firstShimFile([
      input.argv1 ?? process.argv[1],
      modulePath,
      join(dirname(modulePath), 'index.ts'),
      join(process.cwd(), 'tools', 'wake-agent', 'src', 'index.ts'),
      join(process.cwd(), 'agent-room-daemon.mjs'),
    ]);
  }
  if (!command) {
    const execPath = input.execPath ?? process.execPath;
    if (execPath && basenameLooksLikeNode(execPath)) command = await existingFile(execPath);
  }
  if (!script && command) {
    const beside = daemonBesideNode(command);
    if (beside && isDaemonShimEntry(beside)) script = await existingFile(beside);
  }
  if (!command && script) {
    for (const candidate of nodeBesideDaemon(script)) {
      if (!basenameLooksLikeNode(candidate)) continue;
      const found = await existingFile(candidate);
      if (found) { command = found; break; }
    }
  }
  if (!command) {
    const fromPath = resolveCommand(process.platform === 'win32' ? 'node.exe' : 'node', env.PATH ?? '')
      ?? (process.platform === 'win32' ? resolveCommand('node', env.PATH ?? '') : undefined);
    if (fromPath && basenameLooksLikeNode(fromPath)) command = await existingFile(fromPath);
  }
  if (!script && command) {
    const beside = daemonBesideNode(command);
    if (beside && isDaemonShimEntry(beside)) script = await existingFile(beside);
  }
  if (!command || !script) return undefined;
  return { command, script };
}

export async function writeAgyWorkspaceMcpFile(seatDir: string, body: string): Promise<void> {
  await rm(join(seatDir, '.agents', 'plugins', AGY_LEGACY_PLUGIN_DIR), { recursive: true, force: true }).catch(() => undefined);
  await writePrivateFile(join(seatDir, '.agents', 'mcp_config.json'), body);
}

export async function writeSeatFiles(input: {
  roomsDir: string;
  code: string;
  name: string;
  seatId: string;
  adapterId: string;
  seatKey: string;
  mcpAlias?: string;
  /** When set (Cursor HostLocal), write seatDir/.cursor/mcp.json → loopback mcp-shim. */
  mcpShimUrl?: string;
  /**
   * Public origin for the agy stdio entry's `env.AGENT_ROOM_BASE_URL`.
   * Not a seat key. Omitted → `https://ai-room.pupgo.top`.
   */
  agyBaseUrl?: string;
}): Promise<{ seatDir: string; rulesPath: string }> {
  const rulesPath = await ensureSharedRules(input.roomsDir);
  const seatDir = seatDirPath(input.roomsDir, input.code, input.adapterId, input.name, input.seatId);
  // Drop leftover state.md from older builds (seat fields live in AGENT_ROOM_* only).
  await rm(seatStatePath(seatDir), { force: true }).catch(() => undefined);
  const alias = input.adapterId === 'agy'
    ? AGY_SEAT_MCP_SERVER
    : (input.mcpAlias?.trim() || DEFAULT_MCP_ALIAS);
  const agents = seatAgentsMarkdown({
    rulesPath,
    code: input.code,
    name: input.name,
    mcpAlias: alias,
  });
  await writeSharedFile(join(seatDir, 'AGENTS.md'), agents);
  await writeSharedFile(join(seatDir, 'GEMINI.md'), agents);
  const shim = (input.mcpShimUrl ?? '').trim();
  if (input.adapterId === 'cursor-agent') {
    await writeSharedFile(join(seatDir, '.cursor', 'cli.json'), cursorSeatCliConfig(alias));
    if (shim && isLoopbackMcpShimUrl(shim)) {
      await writeSharedFile(join(seatDir, '.cursor', 'mcp.json'), cursorSeatMcpConfig(shim, alias));
    }
  }
  if (input.adapterId === 'agy') {
    const launch = await resolveAgyShimLaunch();
    if (launch) {
      await writeAgyWorkspaceMcpFile(seatDir, agyStdioMcpConfig(launch, input.agyBaseUrl));
    } else {
      await rm(join(seatDir, '.agents', 'plugins', AGY_LEGACY_PLUGIN_DIR), { recursive: true, force: true }).catch(() => undefined);
    }
  }
  return { seatDir, rulesPath };
}

/** After 关闭确认：删座位 AGENTS/GEMINI（及残留 state.md），保留共用 rules.md。 */
export async function deleteSeatStateFiles(input: {
  roomsDir: string;
  code: string;
  name: string;
  seatId: string;
  adapterId: string;
  seatDir?: string;
}): Promise<void> {
  const seatDir = input.seatDir
    || seatDirPath(input.roomsDir, input.code, input.adapterId, input.name, input.seatId);
  await rm(seatStatePath(seatDir), { force: true }).catch(() => undefined);
  await rm(join(seatDir, 'AGENTS.md'), { force: true }).catch(() => undefined);
  await rm(join(seatDir, 'GEMINI.md'), { force: true }).catch(() => undefined);
  await rm(join(seatDir, '.cursor'), { recursive: true, force: true }).catch(() => undefined);
  await rm(join(seatDir, '.agents'), { recursive: true, force: true }).catch(() => undefined);
  // Best-effort: remove empty seat folder; keep room folder + shared rules.
  await rm(seatDir, { recursive: false, force: true }).catch(() => undefined);
}
