import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, posix, resolve, win32 } from 'node:path';
import { agyHomeDirs } from './cliAuth.js';
import {
  AGY_SEAT_MCP_SERVER,
  agyStdioMcpConfig,
  agyStdioMcpServer,
  baseFromMcpServerEntry,
  resolveAgyShimLaunch,
  writeAgyWorkspaceMcpFile,
  type AgyStdioLaunch,
} from './seatFiles.js';
import { DEFAULT_PAIRED_SERVER } from './mcpconfig.js';

/**
 * Antigravity CLI (agy) stores non-default settings in
 * `~/.gemini/antigravity-cli/settings.json`. `trustedWorkspaces` is a
 * string[] of folders the user chose to trust. This is not Gemini CLI's
 * `~/.gemini/trustedFolders.json`.
 *
 * Only the seat directory about to be spawned is appended. The rooms root
 * is not trusted: parent trust is not documented for this key.
 * Closing a seat does not remove the entry. This file belongs to the user;
 * a leftover path is harmless, and other entries must be left alone.
 */
export function agyAntigravitySettingsPath(home: string): string {
  return join(home, '.gemini', 'antigravity-cli', 'settings.json');
}

/** Compare workspace paths the way we dedupe the list. Win32 ignores case. */
export function agyWorkspaceKey(dir: string, platform: NodeJS.Platform): string {
  let value = dir.trim().replace(/[\\/]+/g, '/');
  if (value.length > 1) value = value.replace(/\/+$/, '');
  if (platform === 'win32') value = value.toLowerCase();
  return value;
}

export function agyWorkspacePathsEquivalent(
  a: string,
  b: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return agyWorkspaceKey(a, platform) === agyWorkspaceKey(b, platform);
}

function absoluteLaunchCwd(seatDir: string, platform: NodeJS.Platform): string {
  const raw = seatDir.trim();
  const pathApi = platform === 'win32' ? win32 : posix;
  // Keep an already-absolute spawn cwd unchanged (do not rewrite slashes).
  if (pathApi.isAbsolute(raw)) return raw;
  if (platform === process.platform) return resolve(raw);
  return raw;
}

function uniqueHomes(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  const seen = new Set<string>();
  const homes: string[] = [];
  for (const home of agyHomeDirs(env)) {
    const key = agyWorkspaceKey(home, platform);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    homes.push(home);
  }
  return homes;
}

const settingsWrites = new Map<string, Promise<void>>();

/** One read-modify-write at a time per settings file, so two seats cannot drop each other's entry. */
function enqueueSettings(file: string, work: () => Promise<void>): Promise<void> {
  const previous = settingsWrites.get(file) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(work);
  const tail = run.then(() => undefined, () => undefined);
  settingsWrites.set(file, tail);
  return run.finally(() => {
    if (settingsWrites.get(file) === tail) settingsWrites.delete(file);
  });
}

async function writeSettingsAtomic(file: string, body: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
  try {
    await writeFile(temp, body, { mode: 0o600 });
    try { await chmod(temp, 0o600); } catch { /* Windows ignores POSIX modes. */ }
    await rename(temp, file);
    try { await chmod(file, 0o600); } catch { /* Windows ignores POSIX modes. */ }
  } finally {
    await rm(temp, { force: true }).catch(() => undefined);
  }
}

/**
 * Idempotently add `seatDir` to trustedWorkspaces before an agy spawn.
 * Invalid JSON is left untouched. Missing files are created with only this key.
 */
export async function ensureAgyTrustedWorkspace(input: {
  seatDir: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  log?: (line: string) => void;
}): Promise<void> {
  const platform = input.platform ?? process.platform;
  const seatDir = absoluteLaunchCwd(input.seatDir ?? '', platform);
  if (!seatDir) return;
  const log = input.log ?? (() => undefined);
  for (const home of uniqueHomes(input.env ?? process.env, platform)) {
    await ensureHome(home, seatDir, platform, log);
  }
}

async function ensureHome(
  home: string,
  seatDir: string,
  platform: NodeJS.Platform,
  log: (line: string) => void,
): Promise<void> {
  const file = agyAntigravitySettingsPath(home);
  return enqueueSettings(file, () => writeHome(file, seatDir, platform, log));
}

async function writeHome(
  file: string,
  seatDir: string,
  platform: NodeJS.Platform,
  log: (line: string) => void,
): Promise<void> {
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      log('[agy] skip trust write: settings.json unreadable');
      return;
    }
    await writeSettingsAtomic(file, `${JSON.stringify({ trustedWorkspaces: [seatDir] }, null, 2)}\n`);
    log(`[agy] trusted workspace written seatDir=${seatDir}`);
    return;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    log('[agy] skip trust write: settings.json is not valid JSON');
    return;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    log('[agy] skip trust write: settings.json is not a JSON object');
    return;
  }
  const current = parsed as Record<string, unknown>;
  if ('trustedWorkspaces' in current && !Array.isArray(current.trustedWorkspaces)) {
    log('[agy] skip trust write: trustedWorkspaces is not an array');
    return;
  }
  const existing = Array.isArray(current.trustedWorkspaces) ? current.trustedWorkspaces : [];
  const already = existing.some(item =>
    typeof item === 'string' && agyWorkspacePathsEquivalent(item, seatDir, platform));
  if (already) return;

  const next: Record<string, unknown> = { ...current, trustedWorkspaces: [...existing, seatDir] };
  await writeSettingsAtomic(file, `${JSON.stringify(next, null, 2)}\n`);
  log(`[agy] trusted workspace written seatDir=${seatDir}`);
}

/**
 * Official allow rule is `mcp(server/*)` (https://antigravity.google/docs/permissions/).
 * Only this seat's MCP alias is added. Never command(*), unsandboxed(*), or mcp(*).
 * Alias characters outside [A-Za-z0-9_-] fall back to `agent-room`.
 */
export function agyMcpAllowRule(alias?: string): string {
  const raw = (alias ?? '').trim();
  const safe = /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(raw) ? raw : AGY_SEAT_MCP_SERVER;
  return `mcp(${safe}/*)`;
}

/**
 * Idempotently merge `mcp(<alias>/*)` into permissions.allow.
 * Uses the same per-file queue as trustedWorkspaces. Invalid JSON, a non-object
 * document, or a non-object permissions / non-array allow is left untouched.
 */
export async function ensureAgyMcpAllow(input: {
  mcpAlias?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  log?: (line: string) => void;
}): Promise<void> {
  const platform = input.platform ?? process.platform;
  const rule = agyMcpAllowRule(input.mcpAlias);
  const log = input.log ?? (() => undefined);
  for (const home of uniqueHomes(input.env ?? process.env, platform)) {
    const file = agyAntigravitySettingsPath(home);
    await enqueueSettings(file, () => writeMcpAllow(file, rule, log));
  }
}

async function writeMcpAllow(file: string, rule: string, log: (line: string) => void): Promise<void> {
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      log('[agy] skip mcp allow: settings.json unreadable');
      return;
    }
    await writeSettingsAtomic(file, `${JSON.stringify({ permissions: { allow: [rule] } }, null, 2)}\n`);
    log(`[agy] mcp allow written rule=${rule}`);
    return;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    log('[agy] skip mcp allow: settings.json is not valid JSON');
    return;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    log('[agy] skip mcp allow: settings.json is not a JSON object');
    return;
  }
  const current = parsed as Record<string, unknown>;
  if ('permissions' in current && (
    !current.permissions
    || typeof current.permissions !== 'object'
    || Array.isArray(current.permissions)
  )) {
    log('[agy] skip mcp allow: permissions is not an object');
    return;
  }
  const permissions = current.permissions && typeof current.permissions === 'object' && !Array.isArray(current.permissions)
    ? { ...(current.permissions as Record<string, unknown>) }
    : {};
  if ('allow' in permissions && !Array.isArray(permissions.allow)) {
    log('[agy] skip mcp allow: permissions.allow is not an array');
    return;
  }
  const allow = Array.isArray(permissions.allow) ? permissions.allow : [];
  if (allow.some(item => item === rule)) return;

  const next: Record<string, unknown> = {
    ...current,
    permissions: { ...permissions, allow: [...allow, rule] },
  };
  await writeSettingsAtomic(file, `${JSON.stringify(next, null, 2)}\n`);
  log(`[agy] mcp allow written rule=${rule}`);
}

export function agyGeminiMcpConfigPath(home: string): string {
  return join(home, '.gemini', 'config', 'mcp_config.json');
}

/** Present on some installs; updated only when the file already exists. */
export function agyGeminiPluginMcpConfigPath(home: string): string {
  return join(home, '.gemini', 'config', 'plugins', 'agent-room', 'mcp_config.json');
}

async function baseFromMcpFile(file: string): Promise<string | undefined> {
  let raw: string;
  try { raw = await readFile(file, 'utf8'); } catch { return undefined; }
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return undefined; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const servers = (parsed as { mcpServers?: unknown }).mcpServers;
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return undefined;
  return baseFromMcpServerEntry((servers as Record<string, unknown>)[AGY_SEAT_MCP_SERVER]);
}

/** Non-loopback origin already configured for `agent-room`, else the public default. */
export async function preservedAgyBaseUrl(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  for (const home of agyHomeDirs(env)) {
    for (const file of [agyGeminiMcpConfigPath(home), agyGeminiPluginMcpConfigPath(home)]) {
      const base = await baseFromMcpFile(file);
      if (base) return base;
    }
  }
  return DEFAULT_PAIRED_SERVER;
}

/**
 * Upsert the shared stdio `agent-room` entry into `~/.gemini/config/mcp_config.json`
 * (and the agent-room plugin file when that file already exists). Other servers
 * and unknown keys stay. Invalid JSON is left untouched. An empty or
 * whitespace-only global file is treated as `{}`. An empty plugin file is
 * left untouched. The seat workspace file is rewritten to the same
 * definition and still contains no seatKey.
 */
export async function ensureAgyStdioMcp(input: {
  seatDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  log?: (line: string) => void;
  execPath?: string;
  argv1?: string;
} = {}): Promise<void> {
  const env = input.env ?? process.env;
  const log = input.log ?? (() => undefined);
  const launch: AgyStdioLaunch | undefined = await resolveAgyShimLaunch({
    env,
    execPath: input.execPath,
    argv1: input.argv1,
  });
  if (!launch) {
    log('[agy] skip stdio mcp: node or daemon script not found');
    return;
  }
  const base = await preservedAgyBaseUrl(env);
  const server = agyStdioMcpServer(launch, base);
  const platform = input.platform ?? process.platform;
  for (const home of uniqueHomes(env, platform)) {
    const globalFile = agyGeminiMcpConfigPath(home);
    await enqueueSettings(globalFile, () => upsertAgyMcpServer(globalFile, server, true, log));
    const pluginFile = agyGeminiPluginMcpConfigPath(home);
    await enqueueSettings(pluginFile, () => upsertAgyMcpServer(pluginFile, server, false, log));
  }
  const seatDir = input.seatDir?.trim();
  if (seatDir) await writeAgyWorkspaceMcpFile(seatDir, agyStdioMcpConfig(launch, base));
}

async function upsertAgyMcpServer(
  file: string,
  server: ReturnType<typeof agyStdioMcpServer>,
  create: boolean,
  log: (line: string) => void,
): Promise<void> {
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      log('[agy] skip stdio mcp: mcp_config.json unreadable');
      return;
    }
    if (!create) return;
    await writeSettingsAtomic(file, `${JSON.stringify({ mcpServers: { [AGY_SEAT_MCP_SERVER]: server } }, null, 2)}\n`);
    log('[agy] stdio mcp written');
    return;
  }

  // A 0-byte or whitespace-only global file is an empty document, not corrupt JSON.
  // Plugin files (create=false) stay as they are, including when blank.
  const blank = raw.trim() === '';
  if (blank && !create) return;

  let parsed: unknown;
  if (blank) {
    parsed = {};
  } else {
    try {
      parsed = JSON.parse(raw);
    } catch {
      log('[agy] skip stdio mcp: mcp_config.json is not valid JSON');
      return;
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    log('[agy] skip stdio mcp: mcp_config.json is not a JSON object');
    return;
  }
  const current = parsed as Record<string, unknown>;
  if ('mcpServers' in current && (
    !current.mcpServers
    || typeof current.mcpServers !== 'object'
    || Array.isArray(current.mcpServers)
  )) {
    log('[agy] skip stdio mcp: mcpServers is not an object');
    return;
  }
  const mcpServers = current.mcpServers && typeof current.mcpServers === 'object' && !Array.isArray(current.mcpServers)
    ? { ...(current.mcpServers as Record<string, unknown>) }
    : {};
  if (JSON.stringify(mcpServers[AGY_SEAT_MCP_SERVER]) === JSON.stringify(server)) return;
  mcpServers[AGY_SEAT_MCP_SERVER] = server;
  const next: Record<string, unknown> = { ...current, mcpServers };
  await writeSettingsAtomic(file, `${JSON.stringify(next, null, 2)}\n`);
  log('[agy] stdio mcp written');
}
