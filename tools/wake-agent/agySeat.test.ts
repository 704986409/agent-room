import { mkdtemp, readFile, stat, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { deleteSeatStateFiles, resolveAgyShimLaunch, writeSeatFiles } from './src/seatFiles.js';

describe('agy seat MCP config', () => {
  it('writes the shared stdio agent-room entry and drops the legacy plugin', async () => {
    const roomsDir = await mkdtemp(join(tmpdir(), 'agy-'));
    const { seatDir } = await writeSeatFiles({
      roomsDir,
      code: 'ABC-DEF-GHI',
      name: 'Gemini',
      seatId: 's-g',
      adapterId: 'agy',
      seatKey: 'sk_secret',
      mcpAlias: 'agent-room',
      mcpShimUrl: 'http://127.0.0.1:7777/mcp-shim/',
    });
    const path = join(seatDir, '.agents', 'mcp_config.json');
    const cfg = await readFile(path, 'utf8');
    const parsed = JSON.parse(cfg) as {
      mcpServers: Record<string, { command: string; args: string[]; env: { AGENT_ROOM_BASE_URL: string } }>;
    };
    const server = parsed.mcpServers['agent-room']!;
    expect(Object.keys(parsed.mcpServers)).toEqual(['agent-room']);
    expect(isAbsolute(server.command)).toBe(true);
    expect(isAbsolute(server.args[0]!)).toBe(true);
    expect(server.args[1]).toBe('mcp-shim');
    expect(server.env).toEqual({ AGENT_ROOM_BASE_URL: 'https://ai-room.pupgo.top' });
    expect(parsed.mcpServers['agent-room']).toMatchObject({
      timeoutSeconds: 600,
      tools: {
        room_listen: { eager: true },
        room_sleep: { eager: true },
        room_send: { eager: true },
      },
    });
    expect(cfg).not.toContain('agent-room-seat');
    expect(cfg).not.toContain('background');
    expect(cfg).not.toContain('sk_secret');
    expect(cfg).not.toContain('Authorization');
    expect(cfg).not.toContain('serverUrl');
    expect(cfg).not.toContain('${');
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    await expect(readFile(join(seatDir, '.agents/plugins/agent-room-seat/mcp_config.json'))).rejects.toThrow();
    await expect(readFile(join(seatDir, '.agents/plugins/agent-room-seat/plugin.json'))).rejects.toThrow();

    await deleteSeatStateFiles({
      roomsDir,
      code: 'ABC-DEF-GHI',
      name: 'Gemini',
      seatId: 's-g',
      adapterId: 'agy',
      seatDir,
    });
    await expect(readFile(path)).rejects.toThrow();
  });

  it('keeps the server key agent-room when mcpAlias is something else', async () => {
    const roomsDir = await mkdtemp(join(tmpdir(), 'agy-alias-'));
    const { seatDir } = await writeSeatFiles({
      roomsDir,
      code: 'ABC-DEF-GHI',
      name: 'Gemini',
      seatId: 's-g',
      adapterId: 'agy',
      seatKey: 'sk_secret',
      mcpAlias: 'room-main',
      mcpShimUrl: 'http://127.0.0.1:7777/mcp-shim',
      agyBaseUrl: 'https://rooms.example/mcp',
    });
    const parsed = JSON.parse(await readFile(join(seatDir, '.agents', 'mcp_config.json'), 'utf8')) as {
      mcpServers: Record<string, { command: string; env: { AGENT_ROOM_BASE_URL: string } }>;
    };
    expect(Object.keys(parsed.mcpServers)).toEqual(['agent-room']);
    expect(parsed.mcpServers['agent-room']!.env.AGENT_ROOM_BASE_URL).toBe('https://rooms.example');
    expect(parsed.mcpServers['room-main']).toBeUndefined();
    const gemini = await readFile(join(seatDir, 'GEMINI.md'), 'utf8');
    expect(gemini).toContain('MCP 别名：`agent-room`');
    expect(gemini).toContain('mcp_agent-room_room_listen');
    expect(gemini).toContain('call_mcp_tool(ServerName=agent-room)');
    expect(gemini).not.toContain('stdio mcp-shim');
    expect(gemini).not.toContain('MCP 别名：`room-main`');
    expect(gemini).not.toContain('agent-room-seat');
    expect(gemini).not.toContain('sk_secret');
  });

  it('still writes stdio config for a non-loopback shim URL and drops the plugin', async () => {
    const roomsDir = await mkdtemp(join(tmpdir(), 'agy-'));
    const { seatDir } = await writeSeatFiles({
      roomsDir,
      code: 'ABC-DEF-GHI',
      name: 'Gemini',
      seatId: 's-g',
      adapterId: 'agy',
      seatKey: 'k',
      mcpShimUrl: 'http://10.0.0.5:7777/mcp-shim',
    });
    const raw = await readFile(join(seatDir, '.agents', 'mcp_config.json'), 'utf8');
    expect(raw).toContain('"agent-room"');
    expect(raw).toContain('mcp-shim');
    expect(raw).not.toContain('10.0.0.5');
    expect(raw).not.toContain('sk_secret');
    expect(raw).not.toContain('"k"');
    await expect(readFile(join(seatDir, '.agents/plugins/agent-room-seat/mcp_config.json'))).rejects.toThrow();
  });

  it('prefers AGENT_ROOM_NODE and AGENT_ROOM_DAEMON_SCRIPT and does not fall through when they are missing', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agy-launch-'));
    const nodePath = join(root, 'node');
    const scriptPath = join(root, 'daemon.mjs');
    await writeFile(nodePath, '', 'utf8');
    await writeFile(scriptPath, '', 'utf8');
    const picked = await resolveAgyShimLaunch({
      env: { AGENT_ROOM_NODE: nodePath, AGENT_ROOM_DAEMON_SCRIPT: scriptPath, PATH: '' },
      execPath: join(root, 'Agent Room.exe'),
      argv1: join(root, 'other.js'),
    });
    expect(picked).toEqual({ command: nodePath, script: scriptPath });

    const missing = await resolveAgyShimLaunch({
      env: { AGENT_ROOM_NODE: join(root, 'missing-node'), PATH: '' },
      execPath: process.execPath,
      argv1: scriptPath,
    });
    expect(missing).toBeUndefined();

    const exe = join(root, 'Agent Room.exe');
    await writeFile(exe, '', 'utf8');
    const rejected = await resolveAgyShimLaunch({
      env: { PATH: '' },
      execPath: exe,
      argv1: join(root, 'worker.js'),
      moduleUrl: 'file:///tmp/not-a-daemon.js',
    });
    expect(rejected).toBeUndefined();
  });

  it('resolves a desktop layout of node/node.exe next to daemon/agent-room-daemon.mjs', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agy-desk-'));
    const nodePath = join(root, 'node', 'node.exe');
    const scriptPath = join(root, 'daemon', 'agent-room-daemon.mjs');
    await mkdir(join(root, 'node'), { recursive: true });
    await mkdir(join(root, 'daemon'), { recursive: true });
    await writeFile(nodePath, '', 'utf8');
    await writeFile(scriptPath, '', 'utf8');
    const exe = join(root, 'Agent Room.exe');
    await writeFile(exe, '', 'utf8');
    const picked = await resolveAgyShimLaunch({
      env: { PATH: '' },
      execPath: exe,
      argv1: scriptPath,
    });
    expect(picked).toEqual({ command: nodePath, script: scriptPath });
  });
});
