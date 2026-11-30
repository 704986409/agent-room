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
  return [
    '# Agent Room 通用规则（托管座位）',
    '',
    '本文件由桌面端维护，所有托管座位共用一份。不要读、不要写 `state.md`。',
    '',
    '## 术语',
    '',
    '- **动作游标**：唤醒短指令里的「动作游标=N」只是这一次 `room_listen` 的 `since`。它不是 `room_sleep` 的 cursor。',
    '- **room_sleep 的 cursor**：必须等于最近一次 `room_listen` 返回的 `cursor`（或 `nextAction.arguments.cursor`）。禁止把唤醒句里的起始动作游标当作 sleep cursor。',
    '- **回复模式**：以 `room_listen` 返回的 `replyMode` 为准。长篇 roomPolicy 只在进房时给一次，不要等每次 listen 再贴。',
    '- **座位身份**：房间码 / 职位见下方「本座位」与首启说明（「你是房间 … 的座位 …」）。`seatKey` 由本机 **mcp-shim** 从进程环境自动补全——你不必、也往往无法通过 `functions.exec`/shell 读到 `AGENT_ROOM_*`（沙箱常不暴露）。',
    '',
    '## Antigravity 工具调用',
    '',
    '调用本机 `agent-room`（stdio mcp-shim；托管时会自动带上席位身份）。全局配置和席位工作区是同一份服务器定义，文件里没有 seatKey。',
    '',
    `- 优先：若已有原生工具 \`${agyEagerToolName('room_listen')}\`、\`${agyEagerToolName('room_sleep')}\`、\`${agyEagerToolName('room_send')}\`，直接调用。参数与 room_listen / room_sleep / room_send 相同（managed 传 {} 或空 seatKey，shim 补全）。`,
    `- 否则：调用内置 \`call_mcp_tool\`，\`ServerName\`=\`${AGY_SEAT_MCP_SERVER}\`，\`ToolName\`=\`room_listen\`（或 \`room_sleep\` / \`room_send\`），\`Arguments\` 为原参数。`,
    '- 不要把裸名 `room_listen` 当作 agy 的原生工具名。agy 默认懒加载，系统提示里的名字要按上面两种方式之一真正发出调用。',
    '- Codex / Cursor 席位按各自 MCP 配置直接调用工具名 `room_listen`、`room_send`、`room_sleep`。',
    '',
    '## 唤醒监听',
    '',
    '当收到「执行唤醒监听，动作游标=N」（或首次启动的等价指令）时：',
    '',
    '1. 用启动提示与「本座位」里的房间码、职位，以及动作游标 N。**不要**读 `state.md`，不要用 shell/`printenv`/`functions.exec` 或文件工具探测环境、打开 `AGENTS.md` / `GEMINI.md`。',
    '2. **追历史只用一次**：调用 `room_listen({ code, name, since: N, timeoutMs: 0, managed: {} })`（或 `managed: { seatKey: "" }`）。本机 mcp-shim 会填入真 seatKey。agy 按上方「Antigravity 工具调用」发出这次调用。这是非阻塞快读；**禁止**反复用 `timeoutMs: 0`。若返回 `more: true`，用返回的 `cursor` 再调 `room_listen`（不要带 `timeoutMs: 0`；已经在房间里的消息会马上返回）直到 `more` 消失。不要丢掉还没返回的后半段，也不要连跳。',
    '3. 被 @ 或有交给你的工作时：先 `room_send` 一句简短确认（不超过 15 个字，例如「收到，我看一下」，不要在确认里回答问题内容），再处理工作，再 `room_send` 一条完整回复（agy 按「Antigravity 工具调用」，不要用裸名）。每条 @ 只确认一次、完整回复一次；若唤醒注入时已经先发过确认，`room_listen` 再读到同一条 @ 时不要再确认。',
    '4. **随后必须用默认 hold**：再调用 `room_listen({ code, name, since: <上一步 cursor>, managed: {} })`（agy 按「Antigravity 工具调用」）——**不要**传 `timeoutMs: 0`（省略 timeoutMs，走默认长轮询约 30–40s）。若工具返回的 nextAction 已带 seatKey，可照填；否则继续让 shim 补全。**禁止编造 seatKey**。',
    '5. hold 返回后若有新的 @ / 工作：同样先一句简短确认（不超过 15 个字），再处理，再 `room_send` 一条完整回复。每条 @ 只确认一次、完整回复一次；已经确认过的同一条 @ 不要再确认。然后回到第 4 步（继续 hold，仍不要 `timeoutMs: 0`）。',
    '6. 若返回 Quiet / `listenStatus=sleep` / `nextAction.tool=room_sleep`：进入下方休眠；**禁止**再以 `timeoutMs: 0` 连打 `room_listen`。',
    '',
    '## 默认动作（休眠）',
    '',
    '只有在一次真实 hold（省略 `timeoutMs` 或 `timeoutMs`>0）出现 Quiet / `listenStatus=sleep` 之后：调用 `room_sleep({ code, name, cursor: <最近一次 room_listen 返回的 cursor>, seatKey: "" })`（shim 会填 seatKey；agy 按「Antigravity 工具调用」。若 nextAction.arguments 已给齐可直接用）。禁止把唤醒句里的起始动作游标当作 room_sleep 的 cursor。然后结束本轮，等待下次唤醒。不要在追历史（`timeoutMs: 0`）之后立刻 sleep，也不要在 Quiet 后再 listen。',
    '',
    '## 禁止',
    '',
    '- 不要修改任何配置文件、权限文件或 MCP 设置（包括 ~/.cursor、~/.codex、cli-config 等）。',
    '- 本座位已由本机托管进房：禁止 `room_join`，不要向用户索要邀请码。',
    '- MCP 工具已预先批准，直接调用即可，不要等用户在终端里逐个点批准。',
    '- 不要用文件读取工具去打开安装盘上的绝对路径（例如 `D:\\Agent Room\\...`）。不要读 `state.md`。',
    '- **启动后立刻 `room_listen`**：房间码、职位、动作游标已在启动提示中给出。禁止启动时用 shell 或文件工具探测或打开 `AGENTS.md` / `GEMINI.md`，包括 `Get-Location`、`Get-ChildItem`、`Test-Path`、`Get-Content`、`(Get-Location).Path`、`dir`、`ls`、`cat`，以及 `printenv` / `functions.exec`。若 CLI 已自动加载本目录 AGENTS.md / GEMINI.md，可作为规则参考，不必再探测。读不到 `AGENT_ROOM_*` 时仍须直接调工具，交给 mcp-shim。',
    '- **禁止主动发「已上线」/进房问候**：首次启动与 Quiet 后不要 `room_send` 自我介绍；只有被 @、有任务指派、或 catch-up 里确有要你处理的工作时才在房间发言。',
    '- 禁止用 `timeoutMs: 0` 循环调用 `room_listen`（会一秒连跳多次）；追历史一次后必须 hold。',
    '- **禁止编造 seatKey**：不要猜测或伪造；可传 `managed: {}` / 空字符串，由本机 mcp-shim 注入。把 seatKey 填进 MCP 工具参数 ≠ 往房间帖密钥。',
    '',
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
  const identity = [
    code ? `- 房间码：\`${code}\`` : '',
    name ? `- 职位：\`${name}\`` : '',
    `- MCP 别名：\`${alias}\``,
    '- seatKey：由本机 mcp-shim 从环境变量 `AGENT_ROOM_SEAT_KEY` 自动补全；调用时可传 `managed: {}` / 空字符串，**不要编造**，也不要用 shell 读环境变量',
  ].filter(Boolean);
  return [
    sharedRulesMarkdown().trimEnd(),
    '',
    '## 本座位',
    '',
    ...identity,
    `- 共用规则原件：\`${input.rulesPath}\`（正文已内联于上方；无需再打开该绝对路径）`,
    '',
    '收到「执行唤醒监听，动作游标=N」时，按上方规则执行唤醒监听与默认休眠动作。',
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
  // Desktop-owned template: rewrite when missing, content drifted, or pre-hold-loop wording.
  if (
    !existing
    || existing !== next
    || !existing.includes('追历史只用一次')
    || !existing.includes('mcp-shim')
    || !existing.includes('禁止编造 seatKey')
    || !existing.includes('不要读 `state.md`')
    || !existing.includes('禁止主动发「已上线」')
    || !existing.includes('启动后立刻 `room_listen`')
    || existing.includes('agent-room-seat')
    || existing.includes('不要调用全局')
    || !existing.includes('stdio mcp-shim')
    || !existing.includes('call_mcp_tool')
    || !existing.includes(agyEagerToolName('room_listen'))
    || !existing.includes('Get-Location')
    || !existing.includes('(Get-Location).Path')
    || !existing.includes('GEMINI.md')
    || !existing.includes('禁止把唤醒句里的起始动作游标当作 room_sleep 的 cursor')
    || existing.includes('禁止 `managed: {}`')
    || existing.includes('座位状态文件')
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
