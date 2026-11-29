import { chmod, mkdir, mkdtemp, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  agyAntigravitySettingsPath,
  agyGeminiMcpConfigPath,
  agyGeminiPluginMcpConfigPath,
  agyMcpAllowRule,
  agyWorkspacePathsEquivalent,
  ensureAgyMcpAllow,
  ensureAgyStdioMcp,
  ensureAgyTrustedWorkspace,
  preservedAgyBaseUrl,
} from './src/agyTrust.js';

const SEAT = 'C:\\Users\\Administrator\\AppData\\Local\\Agent Room\\rooms\\ABC\\agy-dev__st_1';
const OTHER = 'D:\\keep\\project';

async function readJson(home: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(agyAntigravitySettingsPath(home), 'utf8')) as Record<string, unknown>;
}

describe('agy trustedWorkspaces', () => {
  it('treats Windows paths as the same entry and keeps the spawn string', () => {
    expect(agyWorkspacePathsEquivalent(SEAT, 'c:/users/administrator/appdata/local/agent room/rooms/ABC/agy-dev__st_1/', 'win32')).toBe(true);
    expect(agyWorkspacePathsEquivalent(SEAT, `${SEAT}\\`, 'win32')).toBe(true);
    expect(agyWorkspacePathsEquivalent(SEAT, OTHER, 'win32')).toBe(false);
    expect(agyWorkspacePathsEquivalent('/Work/Seat', '/work/seat', 'linux')).toBe(false);
  });

  it('creates settings.json, then stays idempotent and keeps other keys and entries', async () => {
    const home = await mkdtemp(join(tmpdir(), 'agy-trust-'));
    const logs: string[] = [];
    const env = { HOME: home, USERPROFILE: home };
    await ensureAgyTrustedWorkspace({
      seatDir: SEAT,
      env,
      platform: 'win32',
      log: line => logs.push(line),
    });
    const created = await readJson(home);
    expect(created).toEqual({ trustedWorkspaces: [SEAT] });
    expect((await stat(agyAntigravitySettingsPath(home))).mode & 0o777).toBe(0o600);
    expect(await readdir(join(home, '.gemini', 'antigravity-cli'))).toEqual(['settings.json']);
    expect(logs.join('\n')).toContain(`trusted workspace written seatDir=${SEAT}`);
    expect(logs.join('\n')).not.toContain('trustedWorkspaces');

    const before = await readFile(agyAntigravitySettingsPath(home), 'utf8');
    logs.length = 0;
    await ensureAgyTrustedWorkspace({
      seatDir: 'c:/users/administrator/appdata/local/agent room/rooms/abc/agy-dev__st_1/',
      env,
      platform: 'win32',
      log: line => logs.push(line),
    });
    expect(await readFile(agyAntigravitySettingsPath(home), 'utf8')).toBe(before);
    expect(logs).toEqual([]);

    await writeFile(agyAntigravitySettingsPath(home), JSON.stringify({
      theme: 'dark',
      trustedWorkspaces: [OTHER, 'c:/users/administrator/appdata/local/agent room/rooms/ABC/agy-dev__st_1', 7],
      extra: { ok: true },
    }), 'utf8');
    await ensureAgyTrustedWorkspace({ seatDir: SEAT, env, platform: 'win32' });
    expect(await readJson(home)).toEqual({
      theme: 'dark',
      trustedWorkspaces: [OTHER, 'c:/users/administrator/appdata/local/agent room/rooms/ABC/agy-dev__st_1', 7],
      extra: { ok: true },
    });

    const nextSeat = `${SEAT}-next`;
    await ensureAgyTrustedWorkspace({ seatDir: nextSeat, env, platform: 'win32' });
    expect(await readJson(home)).toEqual({
      theme: 'dark',
      trustedWorkspaces: [OTHER, 'c:/users/administrator/appdata/local/agent room/rooms/ABC/agy-dev__st_1', 7, nextSeat],
      extra: { ok: true },
    });
    expect(await readdir(join(home, '.gemini', 'antigravity-cli'))).toEqual(['settings.json']);

    const parallelHome = await mkdtemp(join(tmpdir(), 'agy-trust-parallel-'));
    await Promise.all([
      ensureAgyTrustedWorkspace({ seatDir: SEAT, env: { HOME: parallelHome }, platform: 'win32' }),
      ensureAgyTrustedWorkspace({ seatDir: OTHER, env: { HOME: parallelHome }, platform: 'win32' }),
    ]);
    const parallel = await readJson(parallelHome);
    expect(parallel.trustedWorkspaces).toEqual(expect.arrayContaining([SEAT, OTHER]));
    expect(parallel.trustedWorkspaces).toHaveLength(2);
    expect(Object.keys(parallel)).toEqual(['trustedWorkspaces']);
  });

  it('writes each distinct home and does not replace invalid settings', async () => {
    const home = await mkdtemp(join(tmpdir(), 'agy-trust-home-'));
    const other = await mkdtemp(join(tmpdir(), 'agy-trust-profile-'));
    const broken = '{\n  "theme": "dark",\n';
    await mkdir(join(home, '.gemini', 'antigravity-cli'), { recursive: true });
    await writeFile(agyAntigravitySettingsPath(home), broken, 'utf8');
    const arrayHome = other;
    await mkdir(join(arrayHome, '.gemini', 'antigravity-cli'), { recursive: true });
    await writeFile(agyAntigravitySettingsPath(arrayHome), '["not-an-object"]\n', 'utf8');

    const third = await mkdtemp(join(tmpdir(), 'agy-trust-third-'));
    const logs: string[] = [];
    await ensureAgyTrustedWorkspace({
      seatDir: SEAT,
      env: { HOME: home, USERPROFILE: third },
      platform: 'win32',
      log: line => logs.push(line),
    });
    expect(await readFile(agyAntigravitySettingsPath(home), 'utf8')).toBe(broken);
    expect(logs.join('\n')).toContain('not valid JSON');
    expect(logs.join('\n')).not.toContain('theme');
    expect(await readJson(third)).toEqual({ trustedWorkspaces: [SEAT] });

    logs.length = 0;
    await ensureAgyTrustedWorkspace({
      seatDir: SEAT,
      env: { HOME: arrayHome },
      platform: 'win32',
      log: line => logs.push(line),
    });
    expect(await readFile(agyAntigravitySettingsPath(arrayHome), 'utf8')).toBe('["not-an-object"]\n');
    expect(logs.join('\n')).toContain('not a JSON object');

    const weird = await mkdtemp(join(tmpdir(), 'agy-trust-weird-'));
    await mkdir(join(weird, '.gemini', 'antigravity-cli'), { recursive: true });
    const weirdBody = '{"trustedWorkspaces":"nope","theme":"dark"}\n';
    await writeFile(agyAntigravitySettingsPath(weird), weirdBody, 'utf8');
    logs.length = 0;
    await ensureAgyTrustedWorkspace({
      seatDir: SEAT,
      env: { HOME: weird },
      platform: 'win32',
      log: line => logs.push(line),
    });
    expect(await readFile(agyAntigravitySettingsPath(weird), 'utf8')).toBe(weirdBody);
    expect(logs.join('\n')).toContain('not an array');
    expect(logs.join('\n')).not.toContain('nope');
  });

  it('leaves an existing file unchanged when the settings directory cannot be updated', async () => {
    if (process.getuid?.() === 0) return;
    const home = await mkdtemp(join(tmpdir(), 'agy-trust-ro-'));
    const dir = join(home, '.gemini', 'antigravity-cli');
    await mkdir(dir, { recursive: true });
    const file = agyAntigravitySettingsPath(home);
    const body = '{"theme":"dark","trustedWorkspaces":["D:\\\\keep"]}\n';
    await writeFile(file, body, 'utf8');
    await chmod(dir, 0o500);
    try {
      await expect(ensureAgyTrustedWorkspace({
        seatDir: SEAT,
        env: { HOME: home },
        platform: 'win32',
      })).rejects.toThrow();
      expect(await readFile(file, 'utf8')).toBe(body);
      expect((await readdir(dir)).filter(name => name.includes('.tmp'))).toEqual([]);
    } finally {
      await chmod(dir, 0o700);
    }
  });
});

describe('agy mcp allow', () => {
  it('names only the seat alias and rejects a rule that would widen the allow list', () => {
    expect(agyMcpAllowRule('agent-room')).toBe('mcp(agent-room/*)');
    expect(agyMcpAllowRule('agent-room-seat')).toBe('mcp(agent-room-seat/*)');
    expect(agyMcpAllowRule('room-main')).toBe('mcp(room-main/*)');
    expect(agyMcpAllowRule('mcp(*)')).toBe('mcp(agent-room/*)');
    expect(agyMcpAllowRule('')).toBe('mcp(agent-room/*)');
  });

  it('merges mcp(alias/*) idempotently and keeps command allow, ask, and deny', async () => {
    const home = await mkdtemp(join(tmpdir(), 'agy-allow-'));
    const env = { HOME: home, USERPROFILE: home };
    const commandRule = 'command(Get-Location; Get-ChildItem -Name)';
    await mkdir(join(home, '.gemini', 'antigravity-cli'), { recursive: true });
    await writeFile(agyAntigravitySettingsPath(home), `${JSON.stringify({
      theme: 'dark',
      permissions: {
        allow: [commandRule],
        ask: ['command(git status)'],
        deny: ['command(Remove-Item)'],
      },
      trustedWorkspaces: [OTHER],
    }, null, 2)}\n`, 'utf8');

    await Promise.all([
      ensureAgyTrustedWorkspace({ seatDir: SEAT, env, platform: 'win32' }),
      ensureAgyMcpAllow({ mcpAlias: 'agent-room', env, platform: 'win32' }),
    ]);
    const merged = await readJson(home);
    expect(merged.theme).toBe('dark');
    expect(merged.trustedWorkspaces).toEqual([OTHER, SEAT]);
    expect(merged.permissions).toEqual({
      allow: [commandRule, 'mcp(agent-room/*)'],
      ask: ['command(git status)'],
      deny: ['command(Remove-Item)'],
    });
    const text = JSON.stringify(merged);
    expect(text).not.toContain('command(*)');
    expect(text).not.toContain('unsandboxed(*)');
    expect(text).not.toContain('mcp(*)');
    expect(text).not.toContain('always-proceed');
    expect(text).not.toContain('agentMode');
    expect(text).not.toContain('toolPermission');

    const stable = await readFile(agyAntigravitySettingsPath(home), 'utf8');
    await ensureAgyMcpAllow({ mcpAlias: 'agent-room', env, platform: 'win32' });
    expect(await readFile(agyAntigravitySettingsPath(home), 'utf8')).toBe(stable);
    expect((await readJson(home) as { permissions: { allow: string[] } }).permissions.allow.filter(item => item === 'mcp(agent-room/*)')).toHaveLength(1);

    await ensureAgyMcpAllow({ mcpAlias: 'agent-room-seat', env, platform: 'win32' });
    expect((await readJson(home) as { permissions: { allow: string[] } }).permissions.allow).toEqual([
      commandRule,
      'mcp(agent-room/*)',
      'mcp(agent-room-seat/*)',
    ]);
    expect(JSON.stringify(await readJson(home))).not.toContain('mcp(*)');
  });

  it('creates a narrow allow list and does not replace invalid settings', async () => {
    const home = await mkdtemp(join(tmpdir(), 'agy-allow-new-'));
    const logs: string[] = [];
    await ensureAgyMcpAllow({
      mcpAlias: 'room-main',
      env: { HOME: home },
      platform: 'win32',
      log: line => logs.push(line),
    });
    expect(await readJson(home)).toEqual({ permissions: { allow: ['mcp(room-main/*)'] } });
    expect((await stat(agyAntigravitySettingsPath(home))).mode & 0o777).toBe(0o600);
    expect(logs.join('\n')).toContain('mcp allow written rule=mcp(room-main/*)');
    expect(logs.join('\n')).not.toContain('command(*)');

    const brokenHome = await mkdtemp(join(tmpdir(), 'agy-allow-bad-'));
    const broken = '{ "permissions": ';
    await mkdir(join(brokenHome, '.gemini', 'antigravity-cli'), { recursive: true });
    await writeFile(agyAntigravitySettingsPath(brokenHome), broken, 'utf8');
    const arrayHome = await mkdtemp(join(tmpdir(), 'agy-allow-array-'));
    await mkdir(join(arrayHome, '.gemini', 'antigravity-cli'), { recursive: true });
    await writeFile(agyAntigravitySettingsPath(arrayHome), '["not-an-object"]\n', 'utf8');
    const weirdHome = await mkdtemp(join(tmpdir(), 'agy-allow-weird-'));
    await mkdir(join(weirdHome, '.gemini', 'antigravity-cli'), { recursive: true });
    const weird = '{"permissions":{"allow":"command(Get-Location)"},"theme":"dark"}\n';
    await writeFile(agyAntigravitySettingsPath(weirdHome), weird, 'utf8');
    const nullPerm = await mkdtemp(join(tmpdir(), 'agy-allow-null-'));
    await mkdir(join(nullPerm, '.gemini', 'antigravity-cli'), { recursive: true });
    const nullBody = '{"permissions":null,"theme":"dark"}\n';
    await writeFile(agyAntigravitySettingsPath(nullPerm), nullBody, 'utf8');

    logs.length = 0;
    await ensureAgyMcpAllow({ env: { HOME: brokenHome }, platform: 'win32', log: line => logs.push(line) });
    await ensureAgyMcpAllow({ env: { HOME: arrayHome }, platform: 'win32', log: line => logs.push(line) });
    await ensureAgyMcpAllow({ env: { HOME: weirdHome }, platform: 'win32', log: line => logs.push(line) });
    await ensureAgyMcpAllow({ env: { HOME: nullPerm }, platform: 'win32', log: line => logs.push(line) });
    expect(await readFile(agyAntigravitySettingsPath(brokenHome), 'utf8')).toBe(broken);
    expect(await readFile(agyAntigravitySettingsPath(arrayHome), 'utf8')).toBe('["not-an-object"]\n');
    expect(await readFile(agyAntigravitySettingsPath(weirdHome), 'utf8')).toBe(weird);
    expect(await readFile(agyAntigravitySettingsPath(nullPerm), 'utf8')).toBe(nullBody);
    expect(logs.join('\n')).toContain('not valid JSON');
    expect(logs.join('\n')).toContain('not a JSON object');
    expect(logs.join('\n')).toContain('permissions.allow is not an array');
    expect(logs.join('\n')).toContain('permissions is not an object');
  });
});

describe('agy stdio mcp config', () => {
  it('upserts only agent-room, keeps other servers, and preserves a public base URL', async () => {
    const home = await mkdtemp(join(tmpdir(), 'agy-mcp-'));
    const profile = await mkdtemp(join(tmpdir(), 'agy-mcp-profile-'));
    const env = { HOME: home, USERPROFILE: profile, PATH: process.env.PATH };
    await mkdir(join(home, '.gemini', 'config'), { recursive: true });
    await writeFile(agyGeminiMcpConfigPath(home), `${JSON.stringify({
      themeHint: 'keep',
      mcpServers: {
        other: { command: 'other-mcp' },
        'agent-room': {
          serverUrl: 'https://rooms.example/mcp',
          headers: { Authorization: 'Bearer sk_secret' },
        },
      },
    }, null, 2)}\n`, 'utf8');
    const pluginDir = join(profile, '.gemini', 'config', 'plugins', 'agent-room');
    await mkdir(pluginDir, { recursive: true });
    const pluginPath = agyGeminiPluginMcpConfigPath(profile);
    await writeFile(pluginPath, `${JSON.stringify({
      mcpServers: {
        'agent-room': { url: 'http://127.0.0.1:9/mcp' },
        extra: { command: 'leave-me' },
      },
    }, null, 2)}\n`, 'utf8');
    const otherPlugin = join(profile, '.gemini', 'config', 'plugins', 'other', 'mcp_config.json');
    await mkdir(join(otherPlugin, '..'), { recursive: true });
    await writeFile(otherPlugin, '{"mcpServers":{"other":true}}\n', 'utf8');

    expect(await preservedAgyBaseUrl(env)).toBe('https://rooms.example');
    const seatDir = join(home, 'seat');
    await ensureAgyStdioMcp({ seatDir, env, platform: 'linux' });
    await ensureAgyStdioMcp({ seatDir, env, platform: 'linux' });

    const globalCfg = JSON.parse(await readFile(agyGeminiMcpConfigPath(home), 'utf8')) as {
      themeHint: string;
      mcpServers: Record<string, { command?: string; args?: string[]; env?: { AGENT_ROOM_BASE_URL?: string }; headers?: unknown }>;
    };
    expect(globalCfg.themeHint).toBe('keep');
    expect(globalCfg.mcpServers.other).toEqual({ command: 'other-mcp' });
    expect(globalCfg.mcpServers['agent-room']!.args?.[1]).toBe('mcp-shim');
    expect(globalCfg.mcpServers['agent-room']!.env).toEqual({ AGENT_ROOM_BASE_URL: 'https://rooms.example' });
    expect(globalCfg.mcpServers['agent-room']!.headers).toBeUndefined();
    expect(JSON.stringify(globalCfg)).not.toContain('sk_secret');
    expect(JSON.stringify(globalCfg)).not.toContain('Bearer');

    const pluginCfg = JSON.parse(await readFile(pluginPath, 'utf8')) as {
      mcpServers: Record<string, { command?: string; env?: { AGENT_ROOM_BASE_URL?: string } }>;
    };
    expect(pluginCfg.mcpServers.extra).toEqual({ command: 'leave-me' });
    expect(pluginCfg.mcpServers['agent-room']!.env?.AGENT_ROOM_BASE_URL).toBe('https://rooms.example');
    expect(await readFile(otherPlugin, 'utf8')).toBe('{"mcpServers":{"other":true}}\n');
    await expect(readFile(agyGeminiPluginMcpConfigPath(home), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });

    const seatRaw = await readFile(join(seatDir, '.agents', 'mcp_config.json'), 'utf8');
    expect(seatRaw).toContain('https://rooms.example');
    expect(seatRaw).not.toContain('sk_secret');
    expect(JSON.stringify(globalCfg)).not.toContain('mcp(*)');
  });

  it('does not replace corrupt mcp_config.json and defaults when the old URL is loopback', async () => {
    const home = await mkdtemp(join(tmpdir(), 'agy-mcp-bad-'));
    const env = { HOME: home, USERPROFILE: '', PATH: process.env.PATH };
    await mkdir(join(home, '.gemini', 'config'), { recursive: true });
    const broken = '{ not json';
    await writeFile(agyGeminiMcpConfigPath(home), broken, 'utf8');
    expect(await preservedAgyBaseUrl(env)).toBe('https://ai-room.pupgo.top');
    const logs: string[] = [];
    await ensureAgyStdioMcp({
      env,
      platform: 'linux',
      log: line => logs.push(line),
    });
    expect(await readFile(agyGeminiMcpConfigPath(home), 'utf8')).toBe(broken);
    expect(logs.join('\n')).toContain('not valid JSON');

    const loopHome = await mkdtemp(join(tmpdir(), 'agy-mcp-loop-'));
    await mkdir(join(loopHome, '.gemini', 'config'), { recursive: true });
    await writeFile(agyGeminiMcpConfigPath(loopHome), `${JSON.stringify({
      mcpServers: { 'agent-room': { serverUrl: 'http://127.0.0.1:17421/mcp-shim' } },
    })}\n`, 'utf8');
    expect(await preservedAgyBaseUrl({ HOME: loopHome, USERPROFILE: '', PATH: '' })).toBe('https://ai-room.pupgo.top');
  });

  it('writes stdio agent-room into a 0-byte global mcp_config.json and leaves a blank plugin file', async () => {
    const home = await mkdtemp(join(tmpdir(), 'agy-mcp-empty-'));
    const env = { HOME: home, USERPROFILE: '', PATH: process.env.PATH };
    await mkdir(join(home, '.gemini', 'config'), { recursive: true });
    const globalPath = agyGeminiMcpConfigPath(home);
    await writeFile(globalPath, '');
    expect((await stat(globalPath)).size).toBe(0);
    const pluginPath = agyGeminiPluginMcpConfigPath(home);
    await mkdir(join(pluginPath, '..'), { recursive: true });
    await writeFile(pluginPath, ' \n\t');

    await ensureAgyStdioMcp({ env, platform: 'linux' });

    const globalCfg = JSON.parse(await readFile(globalPath, 'utf8')) as {
      mcpServers: Record<string, { command?: string; args?: string[]; env?: { AGENT_ROOM_BASE_URL?: string } }>;
    };
    expect(Object.keys(globalCfg)).toEqual(['mcpServers']);
    expect(Object.keys(globalCfg.mcpServers)).toEqual(['agent-room']);
    expect(globalCfg.mcpServers['agent-room']!.args?.[1]).toBe('mcp-shim');
    expect(globalCfg.mcpServers['agent-room']!.env).toEqual({ AGENT_ROOM_BASE_URL: 'https://ai-room.pupgo.top' });
    expect(await readFile(pluginPath, 'utf8')).toBe(' \n\t');

    const blankHome = await mkdtemp(join(tmpdir(), 'agy-mcp-blank-'));
    await mkdir(join(blankHome, '.gemini', 'config'), { recursive: true });
    const blankPath = agyGeminiMcpConfigPath(blankHome);
    await writeFile(blankPath, ' \n');
    await ensureAgyStdioMcp({
      env: { HOME: blankHome, USERPROFILE: '', PATH: process.env.PATH },
      platform: 'linux',
    });
    const blankCfg = JSON.parse(await readFile(blankPath, 'utf8')) as {
      mcpServers: Record<string, { args?: string[] }>;
    };
    expect(blankCfg.mcpServers['agent-room']!.args?.[1]).toBe('mcp-shim');
  });
});
