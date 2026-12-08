import { mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { join as winJoin } from 'node:path/win32';
import { describe, expect, it } from 'vitest';
import { agyTokenPath } from './src/cliAuth.js';
import type { CommandRunner } from './src/credstore.js';
import { SecretRegistry } from './src/redact.js';
import {
  applySeatConfig,
  cursorProjectSlug,
  defaultAuthMode,
  renderSeatConfig,
  seatConfigDir,
} from './src/seatConfig.js';

const SHIM = 'http://127.0.0.1:17421/mcp-shim';
const SEAT = '/rooms/ABC/codex-a';
const KEY = 'sk-seat-key-should-not-appear';

describe('seatConfigDir', () => {
  it('builds a platform path and honors an override root', () => {
    expect(seatConfigDir({
      seatId: 'st_a',
      platform: 'linux',
      env: { XDG_STATE_HOME: '/xdg/state' },
      home: '/home/ada',
    })).toBe('/xdg/state/agent-room/seats/st_a');
    expect(seatConfigDir({
      seatId: 'st_a',
      platform: 'linux',
      env: {},
      home: '/home/ada',
    })).toBe('/home/ada/.local/state/agent-room/seats/st_a');
    expect(seatConfigDir({
      seatId: 'st_a',
      platform: 'darwin',
      env: {},
      home: '/Users/ada',
    })).toBe('/Users/ada/Library/Application Support/agent-room/seats/st_a');
    expect(seatConfigDir({
      seatId: 'st_a',
      platform: 'win32',
      env: { LOCALAPPDATA: 'C:\\Users\\Ada\\AppData\\Local' },
      home: 'C:\\Users\\Ada',
    })).toBe(winJoin('C:\\Users\\Ada\\AppData\\Local', 'agent-room', 'seats', 'st_a'));
    expect(seatConfigDir({
      seatId: 'st_a',
      platform: 'win32',
      env: {},
      home: 'C:\\Users\\Ada',
    })).toBe(winJoin('C:\\Users\\Ada', 'AppData', 'Local', 'agent-room', 'seats', 'st_a'));
    expect(seatConfigDir({ seatId: 'st_a', platform: 'linux', root: '/tmp/seats' })).toBe('/tmp/seats/st_a');
  });

  it('rejects path traversal', () => {
    for (const seatId of ['', '..', '../etc', 'foo/../../etc', '/etc/passwd', '..\\seat']) {
      expect(() => seatConfigDir({ seatId, platform: 'linux', root: '/tmp/seats' })).toThrow('seat_config_path');
    }
    expect(() => seatConfigDir({ seatId: 'C:\\Windows', platform: 'win32', root: 'C:\\seats' })).toThrow('seat_config_path');
    expect(() => seatConfigDir({ seatId: '..\\seat', platform: 'win32', root: 'C:\\seats' })).toThrow('seat_config_path');
  });
});

describe('renderSeatConfig', () => {
  it('trusts only the seat workdir and the room MCP entry, with no seat key and no unrestricted approval', () => {
    const cursor = renderSeatConfig({ adapterId: 'cursor-agent', seatDir: SEAT, shimUrl: SHIM, allowlist: ['Shell(ls)'] });
    const text = cursor.map(file => file.content).join('\n');
    expect(text).not.toContain(KEY);
    expect(text).not.toMatch(/unrestricted|--force|--yolo|dangerously|never-approve/);
    const cli = JSON.parse(cursor.find(file => file.relativePath.endsWith('cli-config.json'))!.content) as {
      permissions: { allow: string[]; deny: string[] };
      approvalMode?: string;
      sandbox: { mode: string; readBoundary: string };
    };
    expect(cli.permissions.allow).toEqual(['Mcp(agent-room:*)', 'Shell(ls)']);
    expect(cli.permissions.deny).toEqual([]);
    expect(cli.approvalMode).toBeUndefined();
    expect(cli.sandbox).toEqual({ mode: 'enabled', readBoundary: 'workspace' });
    const mcp = JSON.parse(cursor.find(file => file.relativePath.endsWith('mcp.json'))!.content) as {
      mcpServers: Record<string, { url: string; headers: { Authorization: string } }>;
    };
    expect(Object.keys(mcp.mcpServers)).toEqual(['agent-room']);
    expect(mcp.mcpServers['agent-room']!.url).toBe(SHIM);
    expect(mcp.mcpServers['agent-room']!.headers.Authorization).toBe('Bearer ${env:AGENT_ROOM_SEAT_KEY}');
    const trust = cursor.find(file => file.relativePath.endsWith('.workspace-trusted'))!;
    expect(trust.relativePath).toBe(`cursor/projects/${cursorProjectSlug(SEAT)}/.workspace-trusted`);
    expect(JSON.parse(trust.content)).toEqual({ workspacePath: SEAT, trustMethod: 'cli-flag' });

    const codex = renderSeatConfig({ adapterId: 'codex', seatDir: SEAT, shimUrl: SHIM }).map(file => file.content).join('\n');
    expect(codex).toContain('[mcp_servers.agent-room]');
    expect(codex).toContain('bearer_token_env_var = "AGENT_ROOM_SEAT_KEY"');
    expect(codex).toContain('default_tools_approval_mode = "approve"');
    expect(codex).toContain(`[projects."${SEAT}"]`);
    expect(codex).toContain('trust_level = "trusted"');
    expect(codex).not.toContain('[[hooks.');
    expect(codex).not.toMatch(/danger-full-access|never-approve|approval_policy|unrestricted|--force/);
    expect(codex).not.toContain(KEY);

    const agy = JSON.parse(renderSeatConfig({ adapterId: 'agy', seatDir: SEAT, shimUrl: SHIM })[0]!.content) as {
      trustedWorkspaces: string[];
      permissions: { allow: string[] };
    };
    expect(agy.trustedWorkspaces).toEqual([SEAT]);
    expect(agy.permissions.allow).toEqual(['mcp(agent-room/*)']);
    expect(JSON.stringify(agy)).not.toMatch(/command\(\*\)|unsandboxed\(\*\)|mcp\(\*\)|unrestricted|--force/);
  });
});

describe('applySeatConfig', () => {
  it('restores a tampered template file, leaves other files, and stays quiet when untouched', async () => {
    const root = await mkdtemp(join(tmpdir(), 'seat-cfg-'));
    const first = await applySeatConfig({
      seatId: 'st_a', adapterId: 'codex', seatDir: SEAT, shimUrl: SHIM, root, authMode: 'shared',
    });
    expect(first.tampered).toEqual([]);
    const config = join(root, 'st_a', 'codex', 'config.toml');
    expect((await stat(config)).mode & 0o777).toBe(0o600);
    const cache = join(root, 'st_a', 'codex', 'sessions', 'keep.txt');
    await mkdir(join(root, 'st_a', 'codex', 'sessions'), { recursive: true });
    await writeFile(cache, 'leave-me');
    await writeFile(config, 'approval_policy = "never"\n');
    const second = await applySeatConfig({
      seatId: 'st_a', adapterId: 'codex', seatDir: SEAT, shimUrl: SHIM, root, authMode: 'shared',
    });
    expect(second.tampered).toEqual(['codex/config.toml']);
    expect(await readFile(config, 'utf8')).toContain('bearer_token_env_var = "AGENT_ROOM_SEAT_KEY"');
    expect(await readFile(config, 'utf8')).not.toContain('never');
    expect(await readFile(cache, 'utf8')).toBe('leave-me');
    const third = await applySeatConfig({
      seatId: 'st_a', adapterId: 'codex', seatDir: SEAT, shimUrl: SHIM, root, authMode: 'shared',
    });
    expect(third.tampered).toEqual([]);
  });

  it('runs the exact icacls argv on win32 and does not fail the apply when icacls fails', async () => {
    const root = await mkdtemp(join(tmpdir(), 'seat-acl-'));
    const calls: { command: string; args: readonly string[] }[] = [];
    const run: CommandRunner = async (command, args) => {
      calls.push({ command, args });
      return { code: 1, stdout: '', stderr: 'denied' };
    };
    const logs: string[] = [];
    const dir = seatConfigDir({ seatId: 'st_a', platform: 'win32', root });
    await applySeatConfig({
      seatId: 'st_a',
      adapterId: 'codex',
      seatDir: SEAT,
      shimUrl: SHIM,
      platform: 'win32',
      root,
      authMode: 'shared',
      env: { USERDOMAIN: 'CONTOSO', USERNAME: 'Ada' },
      run,
      log: line => logs.push(line),
    });
    expect(calls).toEqual([{
      command: 'icacls',
      args: [dir, '/inheritance:r', '/grant:r', 'CONTOSO\\Ada:(OI)(CI)F', '*S-1-5-18:(OI)(CI)F'],
    }]);
    expect(logs.join('\n')).toContain('acl failed');
  });

  it('copies only the auth file, re-copies when the source changes, and ignores a missing source', async () => {
    const root = await mkdtemp(join(tmpdir(), 'seat-auth-'));
    const userHome = await mkdtemp(join(tmpdir(), 'seat-user-'));
    const source = join(userHome, '.codex', 'auth.json');
    await mkdir(join(userHome, '.codex'), { recursive: true });
    await writeFile(source, '{"token":"one"}\n');
    const logs: string[] = [];
    await applySeatConfig({
      seatId: 'st_a', adapterId: 'codex', seatDir: SEAT, shimUrl: SHIM, root, userHome, authMode: 'copy', log: line => logs.push(line),
    });
    const dest = join(root, 'st_a', 'codex', 'auth.json');
    expect(await readFile(dest, 'utf8')).toBe('{"token":"one"}\n');
    expect((await stat(dest)).mode & 0o777).toBe(0o600);
    expect(logs).not.toContain('auth_source_missing');
    await applySeatConfig({
      seatId: 'st_a', adapterId: 'codex', seatDir: SEAT, shimUrl: SHIM, root, userHome, authMode: 'copy',
    });
    expect(await readFile(dest, 'utf8')).toBe('{"token":"one"}\n');
    await writeFile(source, '{"token":"two"}\n');
    await applySeatConfig({
      seatId: 'st_a', adapterId: 'codex', seatDir: SEAT, shimUrl: SHIM, root, userHome, authMode: 'copy',
    });
    expect(await readFile(dest, 'utf8')).toBe('{"token":"two"}\n');

    const missingLogs: string[] = [];
    await expect(applySeatConfig({
      seatId: 'st_b', adapterId: 'codex', seatDir: SEAT, shimUrl: SHIM, root, userHome: join(userHome, 'nope'), authMode: 'copy',
      log: line => missingLogs.push(line),
    })).resolves.toMatchObject({ tampered: [] });
    expect(missingLogs).toContain('auth_source_missing');
  });

  it('sets API key env vars in env mode and registers them for redaction', async () => {
    const root = await mkdtemp(join(tmpdir(), 'seat-env-'));
    const secrets = new SecretRegistry();
    const key = 'sk-live-codex-secret';
    const applied = await applySeatConfig({
      seatId: 'st_a', adapterId: 'codex', seatDir: SEAT, shimUrl: SHIM, root, authMode: 'env', apiKey: key, secrets,
    });
    expect(applied.env.CODEX_API_KEY).toBe(key);
    expect(applied.env.OPENAI_API_KEY).toBe(key);
    expect(secrets.redact(`use ${key}`)).not.toContain(key);
    const cursor = await applySeatConfig({
      seatId: 'st_a', adapterId: 'cursor-agent', seatDir: SEAT, shimUrl: SHIM, root, authMode: 'env', apiKey: key, secrets,
    });
    expect(cursor.env.CURSOR_API_KEY).toBe(key);
    expect(cursor.env.CURSOR_CONFIG_DIR).toBe(join(root, 'st_a', 'cursor'));
    expect(cursor.env.CURSOR_DATA_DIR).toBe(cursor.env.CURSOR_CONFIG_DIR);
    const agy = await applySeatConfig({
      seatId: 'st_a', adapterId: 'agy', seatDir: SEAT, shimUrl: SHIM, root, authMode: 'env', apiKey: key, secrets,
    });
    expect(agy.env.GEMINI_API_KEY).toBe(key);
    expect(agy.env.HOME).toBeUndefined();
  });

  it('copies the agy token only when isolateHome is on', async () => {
    const root = await mkdtemp(join(tmpdir(), 'seat-agy-'));
    const userHome = await mkdtemp(join(tmpdir(), 'seat-agy-user-'));
    const token = agyTokenPath(userHome);
    await mkdir(join(userHome, '.gemini', 'antigravity-cli'), { recursive: true });
    await writeFile(token, 'oauth-token');
    expect(defaultAuthMode('agy', false)).toBe('shared');
    expect(defaultAuthMode('agy', true)).toBe('copy');
    expect(defaultAuthMode('cursor-agent', false)).toBe('shared');
    expect(defaultAuthMode('codex', false)).toBe('copy');
    const shared = await applySeatConfig({
      seatId: 'st_a', adapterId: 'agy', seatDir: SEAT, shimUrl: SHIM, root, userHome, isolateHome: false,
    });
    expect(shared.env.HOME).toBeUndefined();
    expect(shared.env.AGENT_ROOM_AGY_SETTINGS).toBe(join(root, 'st_a', 'agy', 'settings.json'));
    const isolated = await applySeatConfig({
      seatId: 'st_b', adapterId: 'agy', seatDir: SEAT, shimUrl: SHIM, root, userHome, isolateHome: true, platform: 'win32',
      env: { USERDOMAIN: 'CONTOSO', USERNAME: 'Ada' },
      run: async () => ({ code: 0, stdout: '', stderr: '' }),
    });
    expect(isolated.env.HOME).toBe(join(root, 'st_b', 'agy-home'));
    expect(isolated.env.USERPROFILE).toBe(isolated.env.HOME);
    expect(isolated.env.APPDATA).toBe(isolated.env.HOME);
    expect(isolated.env.LOCALAPPDATA).toBe(isolated.env.HOME);
    expect(await readFile(agyTokenPath(isolated.env.HOME!), 'utf8')).toBe('oauth-token');
    expect((await stat(agyTokenPath(isolated.env.HOME!))).mode & 0o777).toBe(0o600);
  });
});
