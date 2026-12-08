import { createHash, randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { join as posixJoin, relative as posixRelative, resolve as posixResolve } from 'node:path/posix';
import { join as winJoin, relative as winRelative, resolve as winResolve } from 'node:path/win32';
import { agyMcpAllowRule } from './agyTrust.js';
import { agyTokenPath } from './cliAuth.js';
import type { CommandRunner } from './credstore.js';
import { DEFAULT_MCP_ALIAS, cursorSeatMcpConfig, isLoopbackMcpShimUrl, sanitizeSegment } from './seatFiles.js';

/**
 * Per-seat CLI config home. The template is deterministic so a sha256 compare
 * survives daemon restarts. Auth files are copied beside the template and are
 * not part of the tamper set.
 *
 * Cursor (bundle 2026.12.04-3564be9, read-only):
 * - `CURSOR_CONFIG_DIR` is cli-config.json. Trust markers are NOT there.
 * - Projects/trust use `CURSOR_DATA_DIR` (default `~/.cursor`), file
 *   `<data>/projects/<slug>/.workspace-trusted`. A parent walk of that same
 *   projects dir can still trust a seat if a global marker exists, so seats
 *   also set `CURSOR_DATA_DIR` to the seat cursor dir. Do not set
 *   `XDG_CONFIG_HOME` or `APPDATA`: Cursor auth is outside `CURSOR_CONFIG_DIR`.
 * - User `mcp.json` is hardcoded to `homedir()/.cursor/mcp.json` and is merged
 *   with the project file (same name replaced). Isolating that path would
 *   require `HOME`, which would also move auth. Not done.
 */

export type SeatAuthMode = 'shared' | 'copy' | 'env';

export interface SeatConfigFile {
  relativePath: string;
  content: string;
  mode: number;
}

const FILE_MODE = 0o600;
const DIR_MODE = 0o700;

export function agentApiKeyName(adapterId: string): string {
  return `agent-api-key:${adapterId}`;
}

/** cursor stays shared (auth is not under CURSOR_CONFIG_DIR). agy copies only with isolateHome. */
export function defaultAuthMode(adapterId: string, isolateHome = false): SeatAuthMode {
  if (adapterId === 'codex') return 'copy';
  if (adapterId === 'agy') return isolateHome ? 'copy' : 'shared';
  return 'shared';
}

export function cursorProjectSlug(workspacePath: string): string {
  const slug = workspacePath.replace(/[^a-zA-Z0-9]/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '');
  return slug || 'workspace';
}

function pathApi(platform: NodeJS.Platform, root?: string) {
  if (platform === 'win32' && !(process.platform !== 'win32' && root?.startsWith('/'))) return win32Api;
  return posixApi;
}

const win32Api = { join: winJoin, relative: winRelative, resolve: winResolve };
const posixApi = { join: posixJoin, relative: posixRelative, resolve: posixResolve };

function assertInside(root: string, dir: string, platform: NodeJS.Platform, rootHint?: string): void {
  const api = pathApi(platform, rootHint ?? root);
  const base = api.resolve(root);
  const target = api.resolve(dir);
  const rel = api.relative(base, target);
  if (!rel || rel === '.') return;
  if (rel.startsWith('..') || api === win32Api && (rel.startsWith('..\\') || rel === '..')) {
    throw new Error('seat_config_path');
  }
  if (rel.split(/[\\/]/).includes('..')) throw new Error('seat_config_path');
}

export function seatIdSegment(seatId: string, platform: NodeJS.Platform = process.platform): string {
  const raw = seatId ?? '';
  if (!raw.trim() || raw.includes('\0')) throw new Error('seat_config_path');
  const api = platform === 'win32' ? win32Api : posixApi;
  if (api === win32Api ? /^[A-Za-z]:[\\/]/.test(raw) || raw.startsWith('\\\\') : raw.startsWith('/')) {
    throw new Error('seat_config_path');
  }
  if (raw.split(/[\\/]/).some(part => part === '..')) throw new Error('seat_config_path');
  const id = sanitizeSegment(raw);
  if (!id || id === '.' || id === '..' || id.includes('..') || id.includes('/') || id.includes('\\')) {
    throw new Error('seat_config_path');
  }
  return id;
}

export function defaultSeatConfigRoot(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home = homedir(),
): string {
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA?.trim() || winJoin(home, 'AppData', 'Local');
    return winJoin(local, 'agent-room', 'seats');
  }
  if (platform === 'darwin') {
    return posixJoin(home, 'Library', 'Application Support', 'agent-room', 'seats');
  }
  const state = env.XDG_STATE_HOME?.trim() || posixJoin(home, '.local', 'state');
  return posixJoin(state, 'agent-room', 'seats');
}

export function seatConfigDir(input: {
  seatId: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** Replaces the platform seats root. Tests pass a temp directory. */
  root?: string;
  home?: string;
}): string {
  const platform = input.platform ?? process.platform;
  const id = seatIdSegment(input.seatId, platform);
  const root = input.root?.trim()
    || defaultSeatConfigRoot(input.env ?? process.env, platform, input.home);
  const api = pathApi(platform, input.root?.trim() || root);
  const dir = api.join(root, id);
  assertInside(root, dir, platform, input.root?.trim() || root);
  return dir;
}

function safeAlias(alias?: string): string {
  const raw = (alias ?? '').trim();
  return /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(raw) ? raw : DEFAULT_MCP_ALIAS;
}

function json(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function tomlBasic(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function cursorAllow(alias: string, allowlist?: readonly string[]): string[] {
  const allow: string[] = [];
  for (const item of [`Mcp(${alias}:*)`, ...(allowlist ?? [])]) {
    const value = item.trim();
    if (!value || allow.includes(value)) continue;
    if (/unrestricted|--force|--yolo|dangerously/i.test(value)) continue;
    allow.push(value);
  }
  return allow;
}

/** Same marker the CLI checks for existence. Timestamp omitted so the bytes stay stable. */
function cursorTrustMarker(seatDir: string): string {
  return json({ workspacePath: seatDir, trustMethod: 'cli-flag' });
}

function codexConfig(seatDir: string, shimUrl: string, alias: string): string {
  const lines = ['suppress_unstable_features_warning = true', ''];
  if (isLoopbackMcpShimUrl(shimUrl)) {
    lines.push(
      `[mcp_servers.${alias}]`,
      `url = ${tomlBasic(shimUrl)}`,
      'bearer_token_env_var = "AGENT_ROOM_SEAT_KEY"',
      'default_tools_approval_mode = "approve"',
      '',
    );
  }
  if (seatDir && !/[\r\n\0]/.test(seatDir)) {
    lines.push(`[projects.${tomlBasic(seatDir)}]`, 'trust_level = "trusted"', '');
  }
  return `${lines.join('\n')}`;
}

function agySettings(seatDir: string, alias: string): string {
  return json({
    trustedWorkspaces: seatDir ? [seatDir] : [],
    permissions: { allow: [agyMcpAllowRule(alias)] },
  });
}

export function renderSeatConfig(input: {
  adapterId: string;
  seatDir: string;
  shimUrl: string;
  mcpAlias?: string;
  allowlist?: readonly string[];
}): SeatConfigFile[] {
  const alias = safeAlias(input.mcpAlias);
  const seatDir = input.seatDir ?? '';
  const shimUrl = (input.shimUrl ?? '').trim().replace(/\/+$/, '');
  if (input.adapterId === 'cursor-agent') {
    const files: SeatConfigFile[] = [
      {
        relativePath: 'cursor/cli-config.json',
        content: json({
          permissions: { allow: cursorAllow(alias, input.allowlist), deny: [] },
          sandbox: { mode: 'enabled', readBoundary: 'workspace' },
        }),
        mode: FILE_MODE,
      },
    ];
    if (shimUrl && isLoopbackMcpShimUrl(shimUrl)) {
      files.push({
        relativePath: 'cursor/mcp.json',
        content: cursorSeatMcpConfig(shimUrl, alias),
        mode: FILE_MODE,
      });
    }
    if (seatDir) {
      files.push({
        relativePath: `cursor/projects/${cursorProjectSlug(seatDir)}/.workspace-trusted`,
        content: cursorTrustMarker(seatDir),
        mode: FILE_MODE,
      });
    }
    return files;
  }
  if (input.adapterId === 'codex') {
    return [{
      relativePath: 'codex/config.toml',
      content: codexConfig(seatDir, shimUrl, alias),
      mode: FILE_MODE,
    }];
  }
  if (input.adapterId === 'agy') {
    return [{
      relativePath: 'agy/settings.json',
      content: agySettings(seatDir, alias),
      mode: FILE_MODE,
    }];
  }
  return [];
}

function sha256(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function joinInside(root: string, relativePath: string, platform: NodeJS.Platform): string {
  const parts = relativePath.split('/').filter(Boolean);
  if (parts.some(part => part === '.' || part === '..')) throw new Error('seat_config_path');
  const api = pathApi(platform, root);
  return api.join(root, ...parts);
}

async function ensureDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: DIR_MODE });
  try { await chmod(dir, DIR_MODE); } catch { /* Windows ignores POSIX modes. */ }
}

export function windowsAclArgv(dir: string, env: NodeJS.ProcessEnv): string[] | undefined {
  const domain = env.USERDOMAIN?.trim();
  const user = env.USERNAME?.trim();
  if (!domain || !user) return undefined;
  return [
    dir,
    '/inheritance:r',
    '/grant:r',
    `${domain}\\${user}:(OI)(CI)F`,
    '*S-1-5-18:(OI)(CI)F',
  ];
}

async function restrictWindows(dir: string, env: NodeJS.ProcessEnv, run: CommandRunner, log: (line: string) => void): Promise<void> {
  const args = windowsAclArgv(dir, env);
  if (!args) {
    log('[seat-config] acl skipped: user identity missing');
    return;
  }
  try {
    const result = await run('icacls', args);
    if (result.code !== 0) log(`[seat-config] acl failed code=${result.code}`);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    log(`[seat-config] acl failed reason=${reason}`);
  }
}

function cursorEnv(configDir: string, platform: NodeJS.Platform): Record<string, string> {
  const cursor = pathApi(platform, configDir).join(configDir, 'cursor');
  return { CURSOR_CONFIG_DIR: cursor, CURSOR_DATA_DIR: cursor };
}

function codexEnv(configDir: string, platform: NodeJS.Platform): Record<string, string> {
  return { CODEX_HOME: pathApi(platform, configDir).join(configDir, 'codex') };
}

function agyHomeDir(configDir: string, platform: NodeJS.Platform): string {
  return pathApi(platform, configDir).join(configDir, 'agy-home');
}

function agySettingsPath(configDir: string, platform: NodeJS.Platform): string {
  return joinInside(configDir, 'agy/settings.json', platform);
}

export interface ApplySeatConfigInput {
  seatId: string;
  adapterId: string;
  seatDir: string;
  shimUrl: string;
  mcpAlias?: string;
  allowlist?: readonly string[];
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  root?: string;
  home?: string;
  /** Real user home for auth copy. Omitted → do not read a home (tests). */
  userHome?: string;
  authMode?: SeatAuthMode;
  isolateHome?: boolean;
  apiKey?: string;
  run?: CommandRunner;
  log?: (line: string) => void;
  secrets?: { add(value: string | undefined): void };
}

export interface ApplySeatConfigResult {
  configDir: string;
  tampered: string[];
  env: Record<string, string>;
  agySettingsPath?: string;
}

function parentDir(file: string): string {
  const slash = Math.max(file.lastIndexOf('/'), file.lastIndexOf('\\'));
  return slash > 0 ? file.slice(0, slash) : file;
}

function homeJoin(home: string, ...parts: string[]): string {
  if (home.includes('\\') || /^[A-Za-z]:/.test(home)) return winJoin(home, ...parts);
  return posixJoin(home, ...parts);
}

async function copyAuthFile(source: string, dest: string, log: (line: string) => void): Promise<void> {
  let sourceBytes: Buffer;
  try {
    sourceBytes = await readFile(source);
  } catch {
    log('auth_source_missing');
    return;
  }
  const next = sha256(sourceBytes);
  let current = '';
  try { current = sha256(await readFile(dest)); } catch { current = ''; }
  if (current === next) return;
  await ensureDir(parentDir(dest));
  await writeFile(dest, sourceBytes, { mode: FILE_MODE });
  try { await chmod(dest, FILE_MODE); } catch { /* Windows */ }
}

export async function applySeatConfig(input: ApplySeatConfigInput): Promise<ApplySeatConfigResult> {
  const platform = input.platform ?? process.platform;
  const env = input.env ?? process.env;
  const log = input.log ?? (() => undefined);
  const isolateHome = input.isolateHome === true && input.adapterId === 'agy';
  const authMode = input.authMode ?? defaultAuthMode(input.adapterId, isolateHome);
  const configDir = seatConfigDir({
    seatId: input.seatId,
    env,
    platform,
    root: input.root,
    home: input.home,
  });
  const rendered = renderSeatConfig({
    adapterId: input.adapterId,
    seatDir: input.seatDir,
    shimUrl: input.shimUrl,
    mcpAlias: input.mcpAlias,
    allowlist: input.allowlist,
  });
  await ensureDir(configDir);
  if (platform === 'win32' && input.run) await restrictWindows(configDir, env, input.run, log);
  const tampered: string[] = [];
  for (const file of rendered) {
    const target = joinInside(configDir, file.relativePath, platform);
    await ensureDir(parentDir(target));
    const next = sha256(file.content);
    let existing: Buffer | undefined;
    try { existing = await readFile(target); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') tampered.push(file.relativePath);
      existing = undefined;
    }
    if (existing && sha256(existing) === next) continue;
    if (existing) tampered.push(file.relativePath);
    await writeFile(target, file.content, { mode: file.mode });
    try { await chmod(target, file.mode); } catch { /* Windows */ }
  }

  const patch: Record<string, string> = {};
  if (input.adapterId === 'cursor-agent') Object.assign(patch, cursorEnv(configDir, platform));
  if (input.adapterId === 'codex') Object.assign(patch, codexEnv(configDir, platform));
  let settingsPath: string | undefined;
  if (input.adapterId === 'agy') {
    settingsPath = agySettingsPath(configDir, platform);
    patch.AGENT_ROOM_AGY_SETTINGS = settingsPath;
    if (isolateHome) {
      const home = agyHomeDir(configDir, platform);
      await ensureDir(home);
      patch.HOME = home;
      patch.USERPROFILE = home;
      patch.AGENT_ROOM_AGY_HOME = home;
      if (platform === 'win32') {
        patch.APPDATA = home;
        patch.LOCALAPPDATA = home;
      }
    }
  }

  if (authMode === 'env') {
    const key = input.apiKey?.trim() ?? '';
    if (!key) log('auth_source_missing');
    else {
      input.secrets?.add(key);
      if (input.adapterId === 'codex') {
        patch.CODEX_API_KEY = key;
        patch.OPENAI_API_KEY = key;
      } else if (input.adapterId === 'cursor-agent') patch.CURSOR_API_KEY = key;
      else if (input.adapterId === 'agy') patch.GEMINI_API_KEY = key;
    }
  } else if (authMode === 'copy') {
    await copySeatAuth({ ...input, platform, configDir, isolateHome, log });
  } else if (input.adapterId === 'cursor-agent') {
    // shared: auth stays in the OS auth path. Nothing to copy.
  }

  return { configDir, tampered, env: patch, agySettingsPath: settingsPath };
}

async function copySeatAuth(input: ApplySeatConfigInput & {
  platform: NodeJS.Platform;
  configDir: string;
  isolateHome: boolean;
  log: (line: string) => void;
}): Promise<void> {
  if (input.adapterId === 'cursor-agent') return;
  if (input.adapterId === 'agy' && !input.isolateHome) return;
  const userHome = input.userHome?.trim();
  if (!userHome) {
    input.log('auth_source_missing');
    return;
  }
  if (input.adapterId === 'codex') {
    const dest = pathApi(input.platform, input.configDir).join(input.configDir, 'codex', 'auth.json');
    await ensureDir(parentDir(dest));
    await copyAuthFile(homeJoin(userHome, '.codex', 'auth.json'), dest, input.log);
    return;
  }
  if (input.adapterId === 'agy') {
    const home = agyHomeDir(input.configDir, input.platform);
    await ensureDir(home);
    const dest = agyTokenPath(home);
    await ensureDir(parentDir(dest));
    await copyAuthFile(agyTokenPath(userHome), dest, input.log);
  }
}

/** Vitest writes seat config under tmp so a test cannot touch the real state home. */
export function vitestSeatConfigRoot(): string | undefined {
  if (!process.env.VITEST) return undefined;
  return join(tmpdir(), 'agent-room-vitest-seats', randomBytes(4).toString('hex'));
}
