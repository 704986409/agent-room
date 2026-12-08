import { createServer } from 'node:http';
import WebSocket from 'ws';
import type { AddressInfo } from 'node:net';
import { chmod, mkdtemp, readFile, stat, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { CodexCliAdapter, createAgyAdapter, createClaudeAdapter, createCursorAdapter, type LauncherAdapter, type ProcessSpawner, type VersionProbe } from './src/adapter.js';
import { adapterIdForMcp, installAdapterCli, officialInstallScript, resolveNpmInvocation } from './src/cliinstall.js';
import { startControlServer, type RunningControl } from './src/control.js';
import { MemoryCredentialStore, type CommandRunner } from './src/credstore.js';
import { MemoryRunLock, WakeDaemon } from './src/daemon.js';
import { DaemonLog } from './src/log.js';
import { pairedServerUrl } from './src/mcpconfig.js';
import { deviceCredentialKey } from './src/pairing.js';
import {
  forNodeArgv,
  hookLauncherBat,
  installMcp,
  mcpStatus,
  rewriteCursorStopHook,
  rewriteHookCommandsInToml,
  windowsHookInvocation,
} from './src/mcpconfig.js';
import { SecretRegistry } from './src/redact.js';
import { SeatKeyring } from './src/seatKeys.js';
import { ptyAvailable, spawnPtySession } from './src/pty.js';
import { clearAuthCache, getCachedAuth, setCachedAuth } from './src/cliAuth.js';
import { clearLiveModels, getLiveModels } from './src/modelsList.js';
import { clearDetectCache } from './src/detectCache.js';

function tomlAssigned(toml: string, key: string): string {
  const line = toml.split('\n').find(entry => entry.startsWith(`${key} = `));
  if (!line) return '';
  const raw = line.slice(key.length + 3).trim();
  if (raw.startsWith("'") && raw.endsWith("'")) return raw.slice(1, -1);
  if (raw.startsWith('"') && raw.endsWith('"')) {
    return raw.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
  return raw;
}

function quietSpawner(): ProcessSpawner {
  return { spawn() { throw new Error('spawned'); } };
}

describe('local control server', () => {
  beforeEach(() => {
    clearDetectCache();
    clearAuthCache();
    // Host path blocks on loggedIn===false; tests seed logged-in so probes
    // against a missing real CLI do not fail HostLocal.
    for (const id of ['codex', 'cursor-agent', 'agy', 'claude']) {
      setCachedAuth(id, { loggedIn: true, detail: 'test' });
    }
  });

  it('requires the token, rejects a foreign Origin, and exposes status and pair', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wake-control-'));
    const statePath = join(directory, 'daemon.json');
    const secrets = new SecretRegistry();
    const log = new DaemonLog(secrets);
    const credentials = new MemoryCredentialStore();
    let tokenHolder = '';
    const paired: { server: string; code: string }[] = [];
    const adapters = new Map([['codex', new CodexCliAdapter(quietSpawner(), {
      probe: async () => ({ installed: true, version: 'codex-cli 0.162', path: '/bin/codex' }),
    })]]);
    const daemon = new WakeDaemon({
      api: {
        async register() { return { roomInstanceId: 'ri', seatId: 'st', scanFrom: 0 }; },
        async poll() { return { seats: [] }; },
        async claim() { return { wakeRunId: 'wr', claims: [] }; },
        async renew() { return {}; },
        async progress() { return {}; },
      },
      adapters,
      state: { seats: [] },
      lock: new MemoryRunLock(),
      inspect: () => ({ alive: false, cmdline: '' }),
    });
    const control = await startControlServer({
      daemon,
      credentials,
      statePath,
      stateDir: directory,
      server: 'http://127.0.0.1:9',
      adapters,
      secrets,
      log,
      home: directory,
      run: async () => { throw new Error('unexpected command'); },
      getToken: async () => tokenHolder,
      setToken: value => { tokenHolder = value; },
      whoami: async () => ({ username: '杰', userId: 'u1' }),
      pairComplete: async (server, code) => {
        paired.push({ server, code });
        return { deviceId: 'dev_9', deviceCredential: 'control-secret-value' };
      },
    });
    try {
      const missing = await fetch(`http://127.0.0.1:${control.port}/api/status`);
      expect(missing.status).toBe(401);
      const foreign = await fetch(`http://127.0.0.1:${control.port}/api/status`, {
        headers: { origin: 'https://evil.example', 'x-agent-room-control': control.token },
      });
      expect(foreign.status).toBe(403);
      const status = await fetch(`http://127.0.0.1:${control.port}/api/status`, {
        headers: { 'x-agent-room-control': control.token },
      });
      expect(status.status).toBe(200);
      const body = await status.json() as { paired: boolean; auth: string; seats: unknown[]; adapters: { id: string; version?: string; models: string[] }[] };
      expect(body).toMatchObject({
        paired: false,
        auth: 'unpaired',
        server: 'http://127.0.0.1:9',
        seats: [],
      });
      expect(body.adapters[0]).toMatchObject({ id: 'codex', version: 'codex-cli 0.162', models: ['default', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-sol'] });
      expect(JSON.stringify(body)).not.toContain('control-secret-value');

      const page = await fetch(`http://127.0.0.1:${control.port}/`);
      expect(page.status).toBe(200);
      const html = await page.text();
      expect(html).toContain('绑定本机');
      expect(html).toContain('托管座位');
      expect(html).toContain('MCP 一键配置');
      expect(html).toContain('data-adapter-install');
      expect(html).toContain('需先安装 CLI');

      const pair = await fetch(`http://127.0.0.1:${control.port}/api/pair`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-agent-room-control': control.token, origin: `http://127.0.0.1:${control.port}` },
        body: JSON.stringify({ pairingCode: 'CODE-1' }),
      });
      expect(pair.status).toBe(200);
      const pairBody = await pair.text();
      expect(pairBody).not.toContain('control-secret-value');
      expect(JSON.parse(pairBody)).toEqual({ ok: true, deviceId: 'dev_9' });
      expect(paired).toEqual([{ server: 'http://127.0.0.1:9', code: 'CODE-1' }]);
      expect(tokenHolder).toBe('control-secret-value');

      secrets.add('control-secret-value');
      log.write('token control-secret-value leaked');
      const logs = await fetch(`http://127.0.0.1:${control.port}/api/logs`, {
        headers: { 'x-agent-room-control': control.token },
      });
      const logBody = await logs.text();
      expect(logBody).toContain('[redacted]');
      expect(logBody).not.toContain('control-secret-value');
      expect((await stat(join(directory, 'control.json'))).mode & 0o777).toBe(0o600);
      expect(html).toContain('高级/手动输入');
      expect(html).toContain('id="room-pick"');
    } finally {
      await control.close();
    }
  });

  it('creates a managed seat from the paired room origin and lists recent rooms', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wake-desktop-'));
    const secrets = new SecretRegistry();
    const adapters = adapterMap(async () => ({ installed: true }), ['codex']);
    const daemon = new WakeDaemon({
      api: {
        async register() { return { roomInstanceId: 'ri', seatId: 'st', scanFrom: 0 }; },
        async poll() { return { seats: [] }; },
        async claim() { return { wakeRunId: 'wr', claims: [] }; },
        async renew() { return {}; },
        async progress() { return {}; },
      },
      adapters,
      state: {
        seats: [{
          seatId: 'st_old', code: 'OLD-ROOM', name: 'writer', adapterId: 'codex', cwd: directory,
          status: 'running', startedAt: '2026-10-01T00:00:00.000Z',
        }],
      },
      lock: new MemoryRunLock(),
      inspect: () => ({ alive: false, cmdline: '' }),
    });
    const started: { code: string; inviteCode: string; adapterId: string; model: string; name: string }[] = [];
    daemon.startAgent = async input => {
      started.push(input);
      return {
        seatId: 'st_host', code: input.code, name: input.name, adapterId: input.adapterId,
        model: input.model, cwd: input.cwd, status: 'running',
      };
    };
    const control = await startControlServer({
      daemon,
      credentials: new MemoryCredentialStore(),
      statePath: join(directory, 'daemon.json'),
      stateDir: directory,
      server: 'https://room.example',
      adapters,
      secrets,
      log: new DaemonLog(secrets),
      home: directory,
      run: async () => { throw new Error('unexpected command'); },
      getToken: async () => '',
      setToken: () => undefined,
    });
    const roomOrigin = 'https://room.example';
    try {
      const preflight = await fetch(`http://127.0.0.1:${control.port}/api/desktop/host`, {
        method: 'OPTIONS',
        headers: {
          origin: roomOrigin,
          'access-control-request-method': 'POST',
          'access-control-request-private-network': 'true',
        },
      });
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get('access-control-allow-origin')).toBe(roomOrigin);
      expect(preflight.headers.get('access-control-allow-private-network')).toBe('true');

      const anonymous = await fetch(`http://127.0.0.1:${control.port}/api/desktop/host`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: roomOrigin, 'x-agent-room-desktop': '1' },
        body: JSON.stringify({}),
      });
      expect(anonymous.status).toBe(400);

      const foreign = await fetch(`http://127.0.0.1:${control.port}/api/desktop/host`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'https://evil.example', 'x-agent-room-desktop': '1' },
        body: JSON.stringify({ code: 'ABC-DEF', inviteCode: 'AI-1' }),
      });
      expect(foreign.status).toBe(403);

      const hosted = await fetch(`http://127.0.0.1:${control.port}/api/desktop/host`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: roomOrigin, 'x-agent-room-desktop': '1' },
        body: JSON.stringify({ code: 'ABC-DEF', inviteCode: 'AI-1', name: '开发工程师' }),
      });
      expect(hosted.status).toBe(200);
      expect(hosted.headers.get('access-control-allow-origin')).toBe(roomOrigin);
      expect(started).toEqual([expect.objectContaining({
        code: 'ABC-DEF', inviteCode: 'AI-1', name: '开发工程师', adapterId: 'codex', model: 'default',
      })]);

      const status = await fetch(`http://127.0.0.1:${control.port}/api/status`, {
        headers: { origin: roomOrigin, 'x-agent-room-desktop': '1' },
      });
      expect(status.status).toBe(200);
      expect(status.headers.get('access-control-allow-origin')).toBe(roomOrigin);
      const statusBody = await status.json() as { adapters: { id: string; installed: boolean; models: string[] }[] };
      expect(statusBody.adapters.some(adapter => adapter.id === 'codex' && adapter.installed && adapter.models.length > 0)).toBe(true);
      const statusForeign = await fetch(`http://127.0.0.1:${control.port}/api/status`, {
        headers: { origin: 'https://evil.example', 'x-agent-room-desktop': '1' },
      });
      expect(statusForeign.status).toBe(403);

      const rooms = await fetch(`http://127.0.0.1:${control.port}/api/desktop/rooms`, {
        headers: { 'x-agent-room-control': control.token },
      });
      expect(rooms.status).toBe(200);
      const listed = await rooms.json() as { rooms: { code: string; inviteCode?: string; names: string[] }[] };
      expect(listed.rooms).toEqual(expect.arrayContaining([
        expect.objectContaining({ code: 'ABC-DEF', inviteCode: 'AI-1', names: ['开发工程师'] }),
        expect.objectContaining({ code: 'OLD-ROOM', names: ['writer'] }),
      ]));
      expect(listed.rooms.find(room => room.code === 'OLD-ROOM')?.inviteCode).toBeUndefined();
    } finally {
      await control.close();
    }
  });

  it('talks to the default server when the device record is missing, and stops seats by name', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wake-control-unpaired-'));
    const secrets = new SecretRegistry();
    const adapters = adapterMap(async () => ({ installed: true }), ['codex']);
    const daemon = new WakeDaemon({
      api: {
        async register() { return { roomInstanceId: 'ri', seatId: 'st', scanFrom: 0 }; },
        async poll() { return { seats: [] }; },
        async claim() { return { wakeRunId: 'wr', claims: [] }; },
        async renew() { return {}; },
        async progress() { return {}; },
        async unregister() { return { ok: true }; },
      },
      adapters,
      state: {
        seats: [
          { seatId: 'st_keep', code: 'OTHER', name: '开发工程师', adapterId: 'codex', cwd: directory, status: 'idle' },
          { seatId: 'st_drop', code: 'NJZ-EUM-9ZU', name: '开发工程师', adapterId: 'codex', cwd: directory, status: 'idle' },
          { seatId: 'st_drop2', code: 'NJZ-EUM-9ZU', name: '开发工程师', adapterId: 'codex', cwd: directory, status: 'idle' },
        ],
      },
      lock: new MemoryRunLock(),
      inspect: () => ({ alive: false, cmdline: '' }),
      server: pairedServerUrl({}),
      leaveRoom: async () => undefined,
    });
    const started: { server: string }[] = [];
    daemon.startAgent = async input => {
      started.push({ server: input.server });
      if (input.name === 'hang') throw new Error('join_timeout');
      return {
        seatId: 'st_new', code: input.code, name: input.name, adapterId: input.adapterId,
        model: input.model, cwd: input.cwd, status: 'running',
      };
    };
    const roomOrigin = new URL(pairedServerUrl({})).origin;
    const control = await startControlServer({
      daemon,
      credentials: new MemoryCredentialStore(),
      statePath: join(directory, 'daemon.json'),
      stateDir: directory,
      adapters,
      secrets,
      log: new DaemonLog(secrets),
      home: directory,
      run: async () => { throw new Error('unexpected command'); },
      getToken: async () => '',
      setToken: () => undefined,
    });
    try {
      const status = await fetch(`http://127.0.0.1:${control.port}/api/status`, {
        headers: { origin: roomOrigin, 'x-agent-room-desktop': '1' },
      });
      expect(status.status).toBe(200);
      const statusBody = await status.json() as { paired: boolean; auth: string; server: string };
      expect(statusBody.paired).toBe(false);
      expect(statusBody.auth).toBe('unpaired');
      expect(statusBody.server).toBe(pairedServerUrl({}));

      const hosted = await fetch(`http://127.0.0.1:${control.port}/api/desktop/host`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: roomOrigin, 'x-agent-room-desktop': '1' },
        body: JSON.stringify({ code: 'NJZ-EUM-9ZU', inviteCode: 'AI-1', name: '开发工程师' }),
      });
      expect(hosted.status).toBe(200);
      expect(started[0]?.server).toBe(pairedServerUrl({}));

      const failed = await fetch(`http://127.0.0.1:${control.port}/api/desktop/host`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: roomOrigin, 'x-agent-room-desktop': '1' },
        body: JSON.stringify({ code: 'NJZ-EUM-9ZU', inviteCode: 'AI-1', name: 'hang' }),
      });
      expect(failed.status).toBe(400);
      const failure = await failed.json() as { error: string; hint: string };
      expect(failure.error).toBe('join_timeout');
      expect(failure.hint).toContain('超时');

      const stopped = await fetch(`http://127.0.0.1:${control.port}/api/desktop/seats/stop`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: roomOrigin, 'x-agent-room-desktop': '1' },
        body: JSON.stringify({ code: 'NJZ-EUM-9ZU', name: '开发工程师' }),
      });
      expect(stopped.status).toBe(200);
      const body = await stopped.json() as { stopped: string[] };
      expect(body.stopped.sort()).toEqual(['st_drop', 'st_drop2']);
      expect(daemon.seats.map(seat => seat.seatId)).toEqual(['st_keep']);
    } finally {
      await control.close();
    }
  });

  it('blocks HostLocal when the chosen CLI is not logged in', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wake-control-auth-'));
    const secrets = new SecretRegistry();
    clearAuthCache();
    setCachedAuth('codex', { loggedIn: false, detail: 'not logged in' });
    const adapters = adapterMap(async () => ({ installed: true }), ['codex']);
    const daemon = new WakeDaemon({
      api: {
        async register() { return { roomInstanceId: 'ri', seatId: 'st', scanFrom: 0 }; },
        async poll() { return { seats: [] }; },
        async claim() { return { wakeRunId: 'wr', claims: [] }; },
        async renew() { return {}; },
        async progress() { return {}; },
      },
      adapters,
      state: { seats: [] },
      lock: new MemoryRunLock(),
      inspect: () => ({ alive: false, cmdline: '' }),
      server: pairedServerUrl({}),
    });
    let started = 0;
    daemon.startAgent = async () => {
      started += 1;
      throw new Error('should not start');
    };
    const roomOrigin = new URL(pairedServerUrl({})).origin;
    const control = await startControlServer({
      daemon,
      credentials: new MemoryCredentialStore(),
      statePath: join(directory, 'daemon.json'),
      stateDir: directory,
      adapters,
      secrets,
      log: new DaemonLog(secrets),
      home: directory,
      run: async () => { throw new Error('unexpected command'); },
      getToken: async () => '',
      setToken: () => undefined,
    });
    try {
      const hosted = await fetch(`http://127.0.0.1:${control.port}/api/desktop/host`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: roomOrigin, 'x-agent-room-desktop': '1' },
        body: JSON.stringify({ code: 'NJZ-EUM-9ZU', inviteCode: 'AI-1', name: '测试工程师' }),
      });
      expect(hosted.status).toBe(400);
      const body = await hosted.json() as { error: string; hint: string };
      expect(body.error).toBe('cli_not_logged_in');
      expect(body.hint).toContain('codex login');
      expect(started).toBe(0);
    } finally {
      await control.close();
    }
  });

  it('hosts agy when model fetch is unknown and resume has no match', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wake-control-agy-auth-'));
    const script = join(directory, 'agy');
    await writeFile(script, '#!/bin/sh\necho temporary failure\nexit 1\n');
    await chmod(script, 0o755);
    const secrets = new SecretRegistry();
    clearAuthCache();
    clearLiveModels();
    const adapters = adapterMap(async () => ({ installed: true, path: script }), ['agy']);
    const daemon = new WakeDaemon({
      api: {
        async register() { return { roomInstanceId: 'ri', seatId: 'st', scanFrom: 0 }; },
        async poll() { return { seats: [] }; },
        async claim() { return { wakeRunId: 'wr', claims: [] }; },
        async renew() { return {}; },
        async progress() { return {}; },
      },
      adapters,
      state: { seats: [] },
      lock: new MemoryRunLock(),
      inspect: () => ({ alive: false, cmdline: '' }),
      server: pairedServerUrl({}),
    });
    let started = 0;
    daemon.startAgent = async () => {
      started += 1;
      return { seatId: 'st_agy', name: '测试工程师', code: 'NJZ-EUM-9ZU' } as never;
    };
    const roomOrigin = new URL(pairedServerUrl({})).origin;
    const control = await startControlServer({
      daemon,
      credentials: new MemoryCredentialStore(),
      statePath: join(directory, 'daemon.json'),
      stateDir: directory,
      adapters,
      secrets,
      log: new DaemonLog(secrets),
      home: directory,
      env: { HOME: directory, USERPROFILE: directory },
      run: async () => { throw new Error('unexpected command'); },
      getToken: async () => '',
      setToken: () => undefined,
    });
    try {
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline && getCachedAuth('agy')?.detail !== 'agy models unavailable') {
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      expect(getCachedAuth('agy')).toMatchObject({ loggedIn: null, detail: 'agy models unavailable' });
      expect(getLiveModels('agy')).toBeUndefined();
      const hosted = await fetch(`http://127.0.0.1:${control.port}/api/desktop/host`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: roomOrigin, 'x-agent-room-desktop': '1' },
        body: JSON.stringify({
          code: 'NJZ-EUM-9ZU',
          inviteCode: 'AI-1',
          name: '测试工程师',
          adapterId: 'agy',
          model: 'gemini-3.8-flash-high',
        }),
      });
      expect(hosted.status).toBe(200);
      const body = await hosted.json() as { ok?: boolean; error?: string };
      expect(body.ok).toBe(true);
      expect(body.error).toBeUndefined();
      expect(started).toBe(1);
    } finally {
      await control.close();
      clearLiveModels();
    }
  });

  it('rebuilds device when the credential store still has the server token', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wake-control-restore-'));
    const secrets = new SecretRegistry();
    const server = 'https://room.example';
    const credentials = new MemoryCredentialStore();
    await credentials.set(deviceCredentialKey(server), 'device-token');
    const adapters = adapterMap(async () => ({ installed: false }), ['codex']);
    const daemon = new WakeDaemon({
      api: {
        async register() { return { roomInstanceId: 'ri', seatId: 'st', scanFrom: 0 }; },
        async poll() { return { seats: [] }; },
        async claim() { return { wakeRunId: 'wr', claims: [] }; },
        async renew() { return {}; },
        async progress() { return {}; },
      },
      adapters,
      state: { seats: [] },
      lock: new MemoryRunLock(),
      inspect: () => ({ alive: false, cmdline: '' }),
    });
    let held = '';
    const control = await startControlServer({
      daemon,
      credentials,
      statePath: join(directory, 'daemon.json'),
      stateDir: directory,
      server,
      adapters,
      secrets,
      log: new DaemonLog(secrets),
      getToken: async () => held,
      setToken: value => { held = value; },
      whoami: async () => ({ deviceId: 'dev_restored', username: 'jie' }),
    });
    try {
      expect(daemon.state.device).toMatchObject({ server, deviceId: 'dev_restored' });
      expect(held).toBe('device-token');
      const saved = JSON.parse(await readFile(join(directory, 'daemon.json'), 'utf8')) as { device: { deviceId: string } };
      expect(saved.device.deviceId).toBe('dev_restored');
    } finally {
      await control.close();
    }
  });
});

describe('mcp config', () => {
  it('detects local config files and lists agy without installing anything', async () => {
    const home = await mkdtemp(join(tmpdir(), 'wake-mcp-'));
    await mkdir(join(home, '.codex'), { recursive: true });
    await mkdir(join(home, '.cursor'), { recursive: true });
    await writeFile(join(home, '.codex/config.toml'), '[mcp_servers.agent-room]\ncommand = "agent-room-mcp"\n');
    await writeFile(join(home, '.cursor/mcp.json'), JSON.stringify({ mcpServers: { 'agent-room': { command: 'agent-room-mcp' } } }));
    await writeFile(join(home, '.claude.json'), JSON.stringify({ mcpServers: {} }));
    const calls: string[][] = [];
    const tools = await mcpStatus({
      home,
      run: async (command, args) => {
        calls.push([command, ...args]);
        return { code: 0, stdout: 'agent-room  connected\n', stderr: '' };
      },
    });
    expect(calls).toEqual([['agy', 'mcp', 'list']]);
    expect(tools.find(tool => tool.id === 'codex')?.configured).toBe(true);
    expect(tools.find(tool => tool.id === 'cursor-agent')?.configured).toBe(true);
    expect(tools.find(tool => tool.id === 'agy')?.configured).toBe(true);
    expect(tools.find(tool => tool.id === 'claude')?.configured).toBe(false);
  });

  it('backs up the target config and restores it when init fails', async () => {
    const home = await mkdtemp(join(tmpdir(), 'wake-mcp-init-'));
    const file = join(home, '.codex/config.toml');
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, 'original\n');
    const missing = await installMcp('codex', {
      home,
      env: {},
      commandExists: () => false,
      run: async () => { throw new Error('ran'); },
    });
    expect(missing).toEqual({
      error: 'agent_room_mcp_not_installed',
      hint: '未找到安装包内的 MCP 运行时。请重新安装 Agent Room 桌面端。',
    });
    const failed = await installMcp('codex', {
      home,
      env: {},
      commandExists: () => true,
      now: 123,
      run: async (command, args) => {
        expect([command, ...args]).toEqual(['agent-room-mcp', 'init', 'codex']);
        await writeFile(file, 'broken\n');
        return { code: 1, stdout: '', stderr: 'nope' };
      },
    });
    expect(failed).toMatchObject({ error: 'mcp_init_failed' });
    expect(await readFile(file, 'utf8')).toBe('original\n');
    expect(await readFile(`${file}.bak-123`, 'utf8')).toBe('original\n');
  });

  it('runs bundled node + mcp entry without a global agent-room-mcp', async () => {
    const home = await mkdtemp(join(tmpdir(), 'wake-mcp-bundled-'));
    const nodePath = join(home, 'node');
    const mcpEntry = join(home, 'mcp', 'dist', 'index.js');
    await mkdir(dirname(mcpEntry), { recursive: true });
    await writeFile(nodePath, '');
    await writeFile(mcpEntry, '');
    const calls: { command: string; args: string[]; env?: NodeJS.ProcessEnv }[] = [];
    const result = await installMcp('cursor-agent', {
      home,
      nodePath,
      mcpEntry,
      server: 'http://127.0.0.1:9',
      commandExists: () => { throw new Error('global lookup'); },
      run: async (command, args, _input, _timeout, env) => {
        calls.push({ command, args: [...args], env });
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    expect(result).toEqual({ ok: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.command).toBe(nodePath);
    expect(calls[0]?.args).toEqual([mcpEntry, 'init', 'cursor']);
    expect(calls[0]?.args.join(' ')).not.toContain('agent-room-mcp');
    expect(calls[0]?.env?.AGENT_ROOM_MCP_COMMAND).toBe(nodePath);
    expect(JSON.parse(calls[0]?.env?.AGENT_ROOM_MCP_ARGS ?? 'null')).toEqual([mcpEntry]);
    expect(calls[0]?.env?.HOME).toBe(home);
    expect(calls[0]?.env?.AGENT_ROOM_BASE_URL).toBe('http://127.0.0.1:9');
  });

  it('strips Win32 verbatim prefixes before they reach Node', () => {
    expect(forNodeArgv('\\\\?\\D:\\Agent Room\\node.exe')).toBe('D:\\Agent Room\\node.exe');
    expect(forNodeArgv('\\\\?\\UNC\\server\\share\\node.exe')).toBe('\\\\server\\share\\node.exe');
    expect(forNodeArgv('/usr/bin/node')).toBe('/usr/bin/node');
  });

  it('writes a space-free Windows stop-hook launcher and migrates old call commands', async () => {
    const nodePath = 'D:\\Agent Room\\resources\\node\\node.exe';
    const mcpEntry = 'D:\\Agent Room\\resources\\mcp\\dist\\index.js';
    const bat = hookLauncherBat(nodePath, mcpEntry, 'https://ai-room.pupgo.top');
    expect(bat).toContain(`"${nodePath}"`);
    expect(bat).toContain(`"${mcpEntry}" hook`);
    expect(bat).not.toContain('call ');
    expect(bat).not.toContain('.\\.agent-room');
    expect(bat).not.toContain('%~dp0');
    const spaced = windowsHookInvocation('D:\\Agent Room\\resources\\mcp\\hook.cmd');
    expect(spaced).toBe('call "D:\\Agent Room\\resources\\mcp\\hook.cmd"');
    const bare = windowsHookInvocation('C:\\ProgramData\\AgentRoom\\hook.cmd');
    expect(bare).toBe('C:\\ProgramData\\AgentRoom\\hook.cmd');
    expect(bare.includes(' ')).toBe(false);
    expect(bare.includes('call')).toBe(false);
    expect(bare.startsWith('"')).toBe(false);

    const home = await mkdtemp(join(tmpdir(), 'wake-mcp-space-'));
    const programData = join(home, 'ProgramData');
    const install = join(home, 'Agent Room', 'resources');
    const nodeFile = join(install, 'node', 'node.exe');
    const entry = join(install, 'mcp', 'dist', 'index.js');
    await mkdir(dirname(nodeFile), { recursive: true });
    await mkdir(dirname(entry), { recursive: true });
    await writeFile(nodeFile, '');
    await writeFile(entry, '');
    const tomlPath = join(home, '.codex', 'config.toml');
    const hooksPath = join(home, '.cursor', 'hooks.json');
    await mkdir(dirname(tomlPath), { recursive: true });
    await mkdir(dirname(hooksPath), { recursive: true });
    const oldCall = 'call "D:\\Agent Room\\resources\\mcp\\hook.cmd"';
    await writeFile(tomlPath, [
      'command = \'call "D:\\Agent Room\\resources\\mcp\\hook.cmd"\'',
      'command_windows = \'call "D:\\Agent Room\\resources\\mcp\\hook.cmd"\'',
      '',
    ].join('\n'));
    await writeFile(hooksPath, JSON.stringify({
      version: 1,
      hooks: { stop: [{ command: oldCall, loop_limit: null }] },
    }));
    const result = await installMcp('codex', {
      home,
      nodePath: nodeFile,
      mcpEntry: entry,
      platform: 'win32',
      server: 'https://ai-room.pupgo.top',
      env: { ProgramData: programData },
      commandExists: () => { throw new Error('global lookup'); },
      run: async () => ({ code: 0, stdout: '', stderr: '' }),
    });
    expect(result).toMatchObject({ ok: true });
    const launcher = join(programData, 'AgentRoom', 'hook.cmd');
    const body = await readFile(launcher, 'utf8');
    expect(body).toContain(`"${nodeFile}"`);
    expect(body).toContain(`"${entry}" hook`);
    expect(body).toContain('AGENT_ROOM_BASE_URL=https://ai-room.pupgo.top');
    expect(body).not.toContain('.\\.agent-room');
    const rewritten = await readFile(tomlPath, 'utf8');
    expect(rewritten).not.toContain('call ');
    expect(rewritten).not.toContain('Agent Room');
    expect(rewritten).toContain('hook.cmd');
    expect(rewritten).not.toMatch(/^\s*command(?:_windows)?\s*=\s*['"]call /m);
    const commandValue = tomlAssigned(rewritten, 'command');
    const windowsValue = tomlAssigned(rewritten, 'command_windows');
    for (const value of [commandValue, windowsValue]) {
      expect(value.includes(' ')).toBe(false);
      expect(value.startsWith('"')).toBe(false);
      expect(value.includes('call')).toBe(false);
      expect(value.endsWith('hook.cmd')).toBe(true);
    }
    const hooks = JSON.parse(await readFile(hooksPath, 'utf8')) as { hooks: { stop: Array<{ command: string }> } };
    const cursorCommand = hooks.hooks.stop[0]!.command;
    expect(cursorCommand.includes(' ')).toBe(false);
    expect(cursorCommand.includes('call')).toBe(false);
    expect(cursorCommand.startsWith('"')).toBe(false);
    expect(cursorCommand.endsWith('hook.cmd') || cursorCommand.endsWith('hook.cmd'.replace(/\\/g, '/'))).toBe(true);
    expect(rewriteHookCommandsInToml('command = "other"\n', 'C:\\ProgramData\\AgentRoom\\hook.cmd')).toBe('command = "other"\n');
    expect(rewriteCursorStopHook('{"hooks":{"stop":[{"command":"echo"}]}}', bare))
      .toBe('{"hooks":{"stop":[{"command":"echo"}]}}');
  });

  it('falls back to call when every space-free hook directory is unusable', async () => {
    const home = await mkdtemp(join(tmpdir(), 'wake-mcp-fallback-'));
    const install = join(home, 'Agent Room', 'resources');
    const nodeFile = join(install, 'node', 'node.exe');
    const entry = join(install, 'mcp', 'dist', 'index.js');
    await mkdir(dirname(nodeFile), { recursive: true });
    await mkdir(dirname(entry), { recursive: true });
    await writeFile(nodeFile, '');
    await writeFile(entry, '');
    const tomlPath = join(home, '.codex', 'config.toml');
    await mkdir(dirname(tomlPath), { recursive: true });
    await writeFile(tomlPath, 'command = "npx -y agent-room-mcp hook"\n');
    const warnings: string[] = [];
    const prev = console.warn;
    console.warn = (message?: unknown) => { warnings.push(String(message ?? '')); };
    try {
      const result = await installMcp('codex', {
        home,
        nodePath: nodeFile,
        mcpEntry: entry,
        platform: 'win32',
        server: 'https://ai-room.pupgo.top',
        env: { ProgramData: 'D:\\Program Data', LOCALAPPDATA: 'D:\\Local Data', TEMP: 'D:\\Temp Dir' },
        commandExists: () => { throw new Error('global lookup'); },
        run: async () => ({ code: 0, stdout: '', stderr: '' }),
      });
      expect(result).toMatchObject({ ok: true });
    } finally {
      console.warn = prev;
    }
    expect(warnings.join('\n')).toContain('no space-free directory');
    const rewritten = await readFile(tomlPath, 'utf8');
    expect(rewritten).toContain('call ');
    expect(rewritten).toContain('hook.cmd');
  });
});

function adapterMap(probe: VersionProbe, ids: string[]): Map<string, LauncherAdapter> {
  const spawner = quietSpawner();
  const options = { probe };
  const factories: Record<string, () => LauncherAdapter> = {
    codex: () => new CodexCliAdapter(spawner, options),
    'cursor-agent': () => createCursorAdapter(spawner, options),
    agy: () => createAgyAdapter(spawner, options),
    claude: () => createClaudeAdapter(spawner, options),
  };
  return new Map(ids.map(id => [id, factories[id]!()]));
}

async function bootControl(input: {
  adapters: Map<string, LauncherAdapter>;
  run: CommandRunner;
  home?: string;
  env?: NodeJS.ProcessEnv;
  mcpEntry?: string;
  nodePath?: string;
  /** Existing install tests opt in. New tests pass false to assert the default. */
  enableInstallRoutes?: boolean;
  enableDebugRoutes?: boolean;
  /** Omit the options so startControlServer reads the env flags once. */
  readRouteEnv?: boolean;
}): Promise<{ control: RunningControl; directory: string; log: DaemonLog }> {
  const directory = input.home ?? await mkdtemp(join(tmpdir(), 'wake-control-'));
  const secrets = new SecretRegistry();
  const log = new DaemonLog(secrets);
  const daemon = new WakeDaemon({
    api: {
      async register() { return { roomInstanceId: 'ri', seatId: 'st', scanFrom: 0 }; },
      async poll() { return { seats: [] }; },
      async claim() { return { wakeRunId: 'wr', claims: [] }; },
      async renew() { return {}; },
      async progress() { return {}; },
    },
    adapters: input.adapters,
    state: { seats: [] },
    lock: new MemoryRunLock(),
    inspect: () => ({ alive: false, cmdline: '' }),
  });
  const control = await startControlServer({
    daemon,
    credentials: new MemoryCredentialStore(),
    statePath: join(directory, 'daemon.json'),
    stateDir: directory,
    server: 'http://127.0.0.1:9',
    adapters: input.adapters,
    secrets,
    log,
    home: directory,
    run: input.run,
    env: input.env,
    mcpEntry: input.mcpEntry,
    nodePath: input.nodePath,
    ...(input.readRouteEnv ? {} : {
      enableInstallRoutes: input.enableInstallRoutes ?? true,
      enableDebugRoutes: input.enableDebugRoutes ?? false,
    }),
    getToken: async () => '',
    setToken: () => undefined,
  });
  return { control, directory, log };
}

function post(control: RunningControl, path: string, body: unknown): Promise<Response> {
  return fetch(`http://127.0.0.1:${control.port}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-agent-room-control': control.token,
      origin: `http://127.0.0.1:${control.port}`,
    },
    body: JSON.stringify(body),
  });
}

describe('debug and install routes', () => {
  it('returns 404 route_disabled until the startup option enables them', async () => {
    let ran = false;
    const { control, log } = await bootControl({
      enableInstallRoutes: false,
      adapters: adapterMap(async () => ({ installed: true, version: 'codex 1', path: '/bin/codex' }), ['codex']),
      run: async () => { ran = true; return { code: 0, stdout: '', stderr: '' }; },
    });
    try {
      for (const path of ['/api/mcp/install', '/api/adapters/install', '/api/debug/pty-spawn', '/api/debug/other']) {
        const response = await post(control, path, { target: 'codex', id: 'codex' });
        expect(response.status).toBe(404);
        expect(await response.json()).toEqual({ error: 'route_disabled' });
      }
      expect(ran).toBe(false);
      const quiet = await log.tail(20);
      expect(quiet.some(line => line.includes('WARNING'))).toBe(false);

      const page = await fetch(`http://127.0.0.1:${control.port}/`);
      expect(await page.text()).toContain('安装功能已默认关闭，设置 AGENT_ROOM_ENABLE_INSTALL_ROUTES=1 后重启守护进程');
      const install = await fetch(`http://127.0.0.1:${control.port}/install`);
      expect(await install.text()).toContain('AGENT_ROOM_ENABLE_INSTALL_ROUTES=1');
    } finally {
      await control.close();
    }
  });

  it('logs once when debug routes are enabled and still serves install when that option is on', async () => {
    const home = await mkdtemp(join(tmpdir(), 'wake-route-on-'));
    const nodePath = join(home, 'node');
    const mcpEntry = join(home, 'mcp.js');
    await writeFile(nodePath, '');
    await writeFile(mcpEntry, '');
    const { control, log } = await bootControl({
      home,
      enableInstallRoutes: true,
      enableDebugRoutes: true,
      adapters: adapterMap(async () => ({ installed: true, version: 'codex 1', path: '/bin/codex' }), ['codex']),
      mcpEntry,
      nodePath,
      run: async () => ({ code: 0, stdout: '', stderr: '' }),
    });
    try {
      const lines = await log.tail(30);
      expect(lines.filter(line => line === 'WARNING debug routes enabled')).toEqual(['WARNING debug routes enabled']);
      expect(lines.filter(line => line === 'WARNING install routes enabled')).toEqual(['WARNING install routes enabled']);
      const installed = await post(control, '/api/mcp/install', { target: 'codex' });
      expect(installed.status).toBe(200);
      const status = await fetch(`http://127.0.0.1:${control.port}/api/status`, {
        headers: { 'x-agent-room-control': control.token },
      });
      const body = await status.json() as { installRoutesEnabled?: boolean };
      expect(body.installRoutesEnabled).toBe(true);
    } finally {
      await control.close();
    }
  });

  it('reads AGENT_ROOM_ENABLE_INSTALL_ROUTES once at startup', async () => {
    const prev = process.env.AGENT_ROOM_ENABLE_INSTALL_ROUTES;
    process.env.AGENT_ROOM_ENABLE_INSTALL_ROUTES = '1';
    const { control } = await bootControl({
      readRouteEnv: true,
      adapters: adapterMap(async () => ({ installed: false }), ['codex']),
      run: async () => ({ code: 0, stdout: '', stderr: '' }),
    });
    delete process.env.AGENT_ROOM_ENABLE_INSTALL_ROUTES;
    try {
      const open = await post(control, '/api/adapters/install', { id: 'gemini' });
      expect(open.status).toBe(400);
      expect(await open.json()).toMatchObject({ error: 'unknown_adapter' });
    } finally {
      if (prev === undefined) delete process.env.AGENT_ROOM_ENABLE_INSTALL_ROUTES;
      else process.env.AGENT_ROOM_ENABLE_INSTALL_ROUTES = prev;
      await control.close();
    }
  });
});

describe('cli install gate', () => {
  it('refuses MCP install when the matching CLI is not installed and does not run init', async () => {
    let ran = false;
    const { control } = await bootControl({
      adapters: adapterMap(async () => ({ installed: false }), ['codex']),
      run: async () => { ran = true; return { code: 0, stdout: '', stderr: '' }; },
    });
    try {
      const response = await post(control, '/api/mcp/install', { target: 'codex' });
      expect(response.status).toBe(400);
      const body = await response.json() as { error: string; hint: string };
      expect(body.error).toBe('cli_not_installed');
      expect(body.hint).toContain('请先在上方「本机 Agent」安装 codex CLI');
      expect(ran).toBe(false);
    } finally {
      await control.close();
    }
  });

  it('installs MCP after the matching CLI is detected', async () => {
    const home = await mkdtemp(join(tmpdir(), 'wake-mcp-gate-'));
    const nodePath = join(home, 'node');
    const mcpEntry = join(home, 'mcp.js');
    await writeFile(nodePath, '');
    await writeFile(mcpEntry, '');
    const calls: string[][] = [];
    const { control } = await bootControl({
      home,
      adapters: adapterMap(async () => ({ installed: true, version: 'codex 1', path: '/bin/codex' }), ['codex']),
      mcpEntry,
      nodePath,
      run: async (command, args) => {
        calls.push([command, ...args]);
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    try {
      const response = await post(control, '/api/mcp/install', { target: 'codex' });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true });
      expect(calls).toEqual([[nodePath, mcpEntry, 'init', 'codex']]);
    } finally {
      await control.close();
    }
  });

  it('installs a known CLI, logs the recipe, and reports the new detect result', async () => {
    let installed = false;
    const calls: string[][] = [];
    const adapters = adapterMap(async () => (
      installed
        ? { installed: true, version: 'cursor-agent 1', path: '/home/me/.local/bin/agent' }
        : { installed: false }
    ), ['cursor-agent']);
    const { control } = await bootControl({
      adapters,
      run: async (command, args) => {
        calls.push([command, ...args]);
        installed = true;
        return { code: 0, stdout: 'install-stdout', stderr: '' };
      },
    });
    try {
      const response = await post(control, '/api/adapters/install', { id: 'cursor-agent' });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        ok: true,
        installed: true,
        version: 'cursor-agent 1',
        path: '/home/me/.local/bin/agent',
      });
      expect(calls).toEqual([['bash', '-lc', 'set -o pipefail; curl https://cursor.com/install -fsS | bash']]);
      const logs = await fetch(`http://127.0.0.1:${control.port}/api/logs`, {
        headers: { 'x-agent-room-control': control.token },
      });
      const text = await logs.text();
      expect(text).toContain('curl https://cursor.com/install -fsS | bash');
      expect(text).toContain('install-stdout');
    } finally {
      await control.close();
    }
  });

  it('installs codex with npm i -g @openai/codex', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wake-npm-'));
    const npm = join(directory, 'npm');
    await writeFile(npm, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    await chmod(npm, 0o755);
    let installed = false;
    const calls: string[][] = [];
    const { control } = await bootControl({
      adapters: adapterMap(async () => (
        installed ? { installed: true, version: 'codex 1', path: '/bin/codex' } : { installed: false }
      ), ['codex']),
      env: { PATH: directory },
      run: async (command, args) => {
        calls.push([command, ...args]);
        installed = true;
        return { code: 0, stdout: 'added', stderr: '' };
      },
    });
    try {
      const response = await post(control, '/api/adapters/install', { id: 'codex' });
      expect(response.status).toBe(200);
      expect(calls).toEqual([[npm, 'i', '-g', '@openai/codex']]);
      expect(await response.json()).toMatchObject({ ok: true, installed: true, version: 'codex 1' });
    } finally {
      await control.close();
    }
  });

  it('rejects an unknown adapter id', async () => {
    let ran = false;
    const { control } = await bootControl({
      adapters: adapterMap(async () => ({ installed: false }), ['codex']),
      run: async () => { ran = true; return { code: 0, stdout: '', stderr: '' }; },
    });
    try {
      const response = await post(control, '/api/adapters/install', { id: 'gemini' });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: 'unknown_adapter' });
      expect(ran).toBe(false);
    } finally {
      await control.close();
    }
  });

  it('returns the install command when the agy script fails', async () => {
    const { control } = await bootControl({
      adapters: adapterMap(async () => ({ installed: false }), ['agy']),
      run: async () => ({ code: 1, stdout: '', stderr: 'network blocked' }),
    });
    try {
      const response = await post(control, '/api/adapters/install', { id: 'agy' });
      expect(response.status).toBe(400);
      const body = await response.json() as { error: string; hint: string; ok?: boolean };
      expect(body.error).toBe('cli_install_failed');
      expect(body.ok).toBeUndefined();
      expect(body.hint).toContain('network blocked');
      expect(body.hint).toContain('curl -fsSL https://antigravity.google/cli/install.sh | bash');
    } finally {
      await control.close();
    }
  });

  it('reports a failed version probe instead of claiming the CLI installed', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wake-probe-'));
    const npm = join(directory, 'npm');
    await writeFile(npm, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    await chmod(npm, 0o755);
    const { control } = await bootControl({
      adapters: adapterMap(async () => ({ installed: false, path: 'C:\\nvm4w\\nodejs\\codex', detail: 'probe-broke' }), ['codex']),
      env: { PATH: directory },
      run: async (_command, args) => ({ code: 0, stdout: args.includes('prefix') ? '' : 'added', stderr: '' }),
    });
    try {
      const response = await post(control, '/api/adapters/install', { id: 'codex' });
      expect(response.status).toBe(400);
      const body = await response.json() as { error: string; hint: string };
      expect(body.error).toBe('cli_probe_failed');
      expect(body.hint).toContain('probe-broke');
      expect(body.hint).toContain('C:\\nvm4w\\nodejs\\codex');
      expect(body.hint).toContain('重启 Agent Room');
    } finally {
      await control.close();
    }
  });

  it('falls back to npm for claude when the official script fails', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wake-claude-'));
    const npm = join(directory, 'npm');
    await writeFile(npm, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    await chmod(npm, 0o755);
    const calls: string[][] = [];
    let installed = false;
    const { control } = await bootControl({
      adapters: adapterMap(async () => (
        installed ? { installed: true, version: 'claude 1', path: '/bin/claude' } : { installed: false }
      ), ['claude']),
      env: { PATH: directory },
      run: async (command, args) => {
        calls.push([command, ...args]);
        if (command === 'bash') return { code: 1, stdout: '', stderr: 'script failed' };
        installed = true;
        return { code: 0, stdout: 'npm ok', stderr: '' };
      },
    });
    try {
      const response = await post(control, '/api/adapters/install', { id: 'claude' });
      expect(response.status).toBe(200);
      expect(calls[0]).toEqual(['bash', '-lc', 'set -o pipefail; curl -fsSL https://claude.ai/install.sh | bash']);
      expect(calls[1]).toEqual([npm, 'i', '-g', '@anthropic-ai/claude-code']);
      expect(await response.json()).toMatchObject({ ok: true, installed: true });
    } finally {
      await control.close();
    }
  });

  it('documents official install scripts and maps MCP ids onto adapters', () => {
    expect(adapterIdForMcp('codex')).toBe('codex');
    expect(adapterIdForMcp('cursor-agent')).toBe('cursor-agent');
    expect(adapterIdForMcp('agy')).toBe('agy');
    expect(adapterIdForMcp('claude')).toBe('claude');
    expect(adapterIdForMcp('cursor')).toBeUndefined();
    expect(officialInstallScript('cursor-agent', 'linux')).toBe('curl https://cursor.com/install -fsS | bash');
    expect(officialInstallScript('cursor-agent', 'darwin')).toBe('curl https://cursor.com/install -fsS | bash');
    expect(officialInstallScript('cursor-agent', 'win32')).toBe("irm 'https://cursor.com/install?win32=true' | iex");
    expect(officialInstallScript('claude', 'win32')).toBe('irm https://claude.ai/install.ps1 | iex');
    expect(officialInstallScript('agy', 'win32')).toBe('irm https://antigravity.google/cli/install.ps1 | iex');
    expect(officialInstallScript('codex', 'linux')).toBeUndefined();
  });

  it('uses powershell for the Windows cursor-agent recipe', async () => {
    const calls: string[][] = [];
    const result = await installAdapterCli('cursor-agent', {
      platform: 'win32',
      adapters: adapterMap(async () => ({ installed: true, version: 'agent 2', path: 'C:\\agent.cmd' }), ['cursor-agent']),
      run: async (command, args) => {
        calls.push([command, ...args]);
        return { code: 0, stdout: '', stderr: '' };
      },
      log: { write() {} },
    });
    expect(result).toEqual({ ok: true, installed: true, version: 'agent 2', path: 'C:\\agent.cmd' });
    expect(calls).toEqual([[
      'powershell.exe',
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      "$ErrorActionPreference='Stop'; irm 'https://cursor.com/install?win32=true' | iex",
    ]]);
  });

  it('resolves npm-cli.js next to a bundled node when npm is not on PATH', async () => {
    const home = await mkdtemp(join(tmpdir(), 'wake-npm-cli-'));
    const nodePath = join(home, 'node');
    const cli = join(home, 'node_modules', 'npm', 'bin', 'npm-cli.js');
    await mkdir(dirname(cli), { recursive: true });
    await writeFile(nodePath, '');
    await writeFile(cli, '');
    const found = await resolveNpmInvocation({ env: { PATH: '' }, nodePath, platform: 'linux' });
    expect(found).toEqual({ command: nodePath, prefix: [cli] });
  });

  it('prefers node + npm-cli.js over PATH npm.cmd on Windows', async () => {
    const home = await mkdtemp(join(tmpdir(), 'wake-npm-win-'));
    const bundled = join(home, 'Agent Room', 'node.exe');
    const nvm = join(home, 'nvm');
    const node = join(nvm, 'node.exe');
    const cli = join(nvm, 'node_modules', 'npm', 'bin', 'npm-cli.js');
    const npmCmd = join(nvm, 'npm.cmd');
    await mkdir(dirname(bundled), { recursive: true });
    await mkdir(dirname(cli), { recursive: true });
    await writeFile(bundled, '');
    await writeFile(node, '');
    await writeFile(cli, '');
    await writeFile(npmCmd, '@echo off\r\n');
    await chmod(node, 0o755);
    await chmod(npmCmd, 0o755);
    const found = await resolveNpmInvocation({
      env: { PATH: nvm },
      nodePath: bundled,
      platform: 'win32',
    });
    expect(found).toEqual({ command: node, prefix: [cli] });
  });

  it('uses npm-cli.js next to nodePath before a PATH shim on Windows', async () => {
    const home = await mkdtemp(join(tmpdir(), 'wake-npm-nodepath-'));
    const nodePath = join(home, 'runtime', 'node.exe');
    const cli = join(home, 'runtime', 'node_modules', 'npm', 'bin', 'npm-cli.js');
    const bin = join(home, 'bin');
    const npmCmd = join(bin, 'npm.cmd');
    await mkdir(dirname(cli), { recursive: true });
    await mkdir(bin, { recursive: true });
    await writeFile(nodePath, '');
    await writeFile(cli, '');
    await writeFile(npmCmd, '@echo off\r\n');
    await chmod(npmCmd, 0o755);
    const found = await resolveNpmInvocation({
      env: { PATH: bin },
      nodePath,
      platform: 'win32',
    });
    expect(found).toEqual({ command: nodePath, prefix: [cli] });
  });

  it('falls back to npm.cmd on Windows when npm-cli.js is missing', async () => {
    const home = await mkdtemp(join(tmpdir(), 'wake-npm-cmd-'));
    const nodePath = join(home, 'node.exe');
    const bin = join(home, 'bin');
    const npmCmd = join(bin, 'npm.cmd');
    await mkdir(bin, { recursive: true });
    await writeFile(nodePath, '');
    await writeFile(npmCmd, '@echo off\r\n');
    await chmod(npmCmd, 0o755);
    const found = await resolveNpmInvocation({
      env: { PATH: bin },
      nodePath,
      platform: 'win32',
    });
    expect(found).toEqual({ command: npmCmd, prefix: [] });
  });

  it('keeps PATH npm ahead of npm-cli.js off Windows', async () => {
    const home = await mkdtemp(join(tmpdir(), 'wake-npm-posix-'));
    const nodePath = join(home, 'node');
    const cli = join(home, 'node_modules', 'npm', 'bin', 'npm-cli.js');
    const bin = join(home, 'bin');
    const npm = join(bin, 'npm');
    await mkdir(dirname(cli), { recursive: true });
    await mkdir(bin, { recursive: true });
    await writeFile(nodePath, '');
    await writeFile(cli, '');
    await writeFile(npm, '#!/bin/sh\nexit 0\n');
    await chmod(npm, 0o755);
    const found = await resolveNpmInvocation({
      env: { PATH: bin },
      nodePath,
      platform: 'linux',
    });
    expect(found).toEqual({ command: npm, prefix: [] });
  });
});

describe('agy login refresh', () => {
  it('logs in from one agy models fetch and does not spawn a second time', async () => {
    const home = await mkdtemp(join(tmpdir(), 'wake-agy-refresh-'));
    const script = join(home, 'agy');
    const countPath = join(home, 'agy-models-count');
    await writeFile(script, [
      '#!/bin/sh',
      'dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)',
      'printf \'x\\n\' >> "$dir/agy-models-count"',
      'printf \'%s\\n\' \'Fetching available models...\' \'gemini-3.8-flash-high\tGemini 3.8 Flash (High)\' \'gemini-3.1-pro-high\tGemini 3.1 Pro (High)\'',
      '',
    ].join('\n'));
    await chmod(script, 0o755);
    clearAuthCache();
    clearDetectCache();
    clearLiveModels();
    const { control } = await bootControl({
      home,
      env: { HOME: home, USERPROFILE: home },
      adapters: adapterMap(async () => ({ installed: true, path: script }), ['agy']),
      run: async () => { throw new Error('unexpected command'); },
    });
    const count = async () => {
      try {
        const raw = await readFile(countPath, 'utf8');
        return raw.split('\n').filter(line => line.length > 0).length;
      } catch {
        return 0;
      }
    };
    try {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline && getCachedAuth('agy')?.detail !== 'agy models') {
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      await new Promise(resolve => setTimeout(resolve, 150));
      expect(getCachedAuth('agy')).toMatchObject({ loggedIn: true, detail: 'agy models' });
      expect(await count()).toBe(1);
      expect(getLiveModels('agy')).toEqual(['gemini-3.8-flash-high', 'gemini-3.1-pro-high']);
      const response = await post(control, '/api/desktop/cli-login/refresh', {
        adapterId: 'agy',
        refreshModels: true,
      });
      expect(response.status).toBe(200);
      const body = await response.json() as {
        ok?: boolean;
        loggedIn?: boolean | null;
        detail?: string;
        models?: string[];
      };
      expect(body.ok).toBe(true);
      expect(body.loggedIn).toBe(true);
      expect(body.detail).toBe('agy models');
      expect(body.detail).not.toContain(home);
      expect(body.detail).not.toMatch(/access_token|refresh_token|antigravity-oauth-token/);
      expect(body.models).toEqual(['gemini-3.8-flash-high', 'gemini-3.1-pro-high']);
      expect(getLiveModels('agy')).toEqual(['gemini-3.8-flash-high', 'gemini-3.1-pro-high']);
      expect(await count()).toBe(2);
    } finally {
      await control.close();
      clearLiveModels();
      clearDetectCache();
      clearAuthCache();
    }
  });
});

describe('seat key rotation route', () => {
  it('POST /api/seat-keys/rotate requires the control token and does not return key material', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wake-rotate-'));
    const rekeys: { seatId: string; seatKeyHash: string }[] = [];
    const secrets = new SecretRegistry();
    const daemon = new WakeDaemon({
      api: {
        async register() { return { roomInstanceId: 'ri', seatId: 'st', scanFrom: 0 }; },
        async poll() { return { seats: [] }; },
        async claim() { return { wakeRunId: 'wr', claims: [] }; },
        async renew() { return {}; },
        async progress() { return {}; },
        async rekey(body) { rekeys.push(body); return { rekeyed: true, seatId: body.seatId }; },
      },
      adapters: new Map(),
      state: { seats: [{ seatId: 'st_a', code: 'ABC', name: 'codex-a', adapterId: 'codex', cwd: '/work', status: 'idle' }] },
      lock: new MemoryRunLock(),
      inspect: () => ({ alive: false, cmdline: '' }),
      secrets,
    });
    const before = daemon.seatKeyFor(daemon.seats[0]!);
    const control = await startControlServer({
      daemon,
      credentials: new MemoryCredentialStore(),
      statePath: join(directory, 'daemon.json'),
      stateDir: directory,
      server: 'http://127.0.0.1:9',
      adapters: new Map(),
      secrets,
      log: new DaemonLog(secrets),
      home: directory,
      run: async () => { throw new Error('unexpected command'); },
      getToken: async () => '',
      setToken: () => {},
    });
    try {
      const denied = await fetch(`http://127.0.0.1:${control.port}/api/seat-keys/rotate`, { method: 'POST' });
      expect(denied.status).toBe(401);
      const ok = await fetch(`http://127.0.0.1:${control.port}/api/seat-keys/rotate`, {
        method: 'POST',
        headers: { 'x-agent-room-control': control.token },
      });
      expect(ok.status).toBe(200);
      const body = await ok.json() as { version: number; rekeyed: string[]; stopped: string[] };
      const after = daemon.seatKeyFor(daemon.seats[0]!);
      expect(body).toEqual({ version: 2, rekeyed: ['st_a'], stopped: [] });
      expect(after).not.toBe(before);
      expect(rekeys).toEqual([{ seatId: 'st_a', seatKeyHash: daemon.keyring.fingerprint(after) }]);
      const dumped = JSON.stringify(body);
      expect(dumped).not.toContain(before);
      expect(dumped).not.toContain(after);
      expect(dumped).not.toContain(daemon.keyring.fingerprint(after));
    } finally {
      await control.close();
    }
  });

  it('rejects query credentials, binds /mcp-shim to the verified seat, and takes the control token from a header or websocket subprotocol', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wake-shim-'));
    const hits: string[] = [];
    const upstream = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        hits.push(body);
        let id: unknown = 1;
        try { id = (JSON.parse(body) as { id?: unknown }).id; } catch { /* keep */ }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id, result: { ok: true } }));
      });
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', () => resolve()));
    const upstreamPort = (upstream.address() as AddressInfo).port;
    const seats = [
      { seatId: 'st_a', code: 'ROOM-A', name: 'alpha', adapterId: 'codex', cwd: directory, status: 'idle' as const, roomInstanceId: 'ri' },
      { seatId: 'st_b', code: 'ROOM-A', name: 'beta', adapterId: 'codex', cwd: directory, status: 'idle' as const, roomInstanceId: 'ri' },
    ];
    const secrets = new SecretRegistry();
    const daemon = new WakeDaemon({
      api: {
        async register() { return { roomInstanceId: 'ri', seatId: 'st', scanFrom: 0 }; },
        async poll() { return { seats: [] }; },
        async claim() { return { wakeRunId: 'wr', claims: [] }; },
        async renew() { return {}; },
        async progress() { return {}; },
      },
      adapters: new Map(),
      state: { seats },
      lock: new MemoryRunLock(),
      inspect: () => ({ alive: false, cmdline: '' }),
      secrets,
    });
    const keyA = daemon.seatKeyFor(seats[0]!);
    const keyB = daemon.seatKeyFor(seats[1]!);
    const other = new SeatKeyring().derive({ roomId: 'ri', seatId: 'st_a', agentId: 'codex' });
    const control = await startControlServer({
      daemon,
      credentials: new MemoryCredentialStore(),
      statePath: join(directory, 'daemon.json'),
      stateDir: directory,
      server: `http://127.0.0.1:${upstreamPort}`,
      adapters: new Map(),
      secrets,
      log: new DaemonLog(secrets),
      home: directory,
      run: async () => { throw new Error('unexpected command'); },
      getToken: async () => '',
      setToken: () => {},
    });
    const call = async (key: string, tool: string, args: Record<string, unknown>, query = '') => {
      const response = await fetch(`http://127.0.0.1:${control.port}/mcp-shim${query}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(key ? { authorization: `Bearer ${key}` } : {}),
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: tool, arguments: args } }),
      });
      const text = await response.text();
      return { status: response.status, body: text ? JSON.parse(text) as { error?: { message?: string }; result?: unknown } : null };
    };
    const wsStatus = (path: string, protocols?: string[]) => new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${control.port}${path}`, protocols);
      const timer = setTimeout(() => { ws.terminate(); reject(new Error('ws timeout')); }, 3000);
      let settled = false;
      const finish = (code: number) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(code);
      };
      ws.on('open', () => { ws.close(); finish(101); });
      ws.on('unexpected-response', (_req, res) => { res.resume(); finish(res.statusCode ?? 0); });
      ws.on('error', (error) => { if (!settled) { settled = true; clearTimeout(timer); reject(error); } });
    });
    try {
      const leaked = await call(keyA, 'room_send', { text: 'hi' }, `?sk=${encodeURIComponent(keyA)}`);
      expect(leaked.status).toBe(400);
      expect(leaked.body).toEqual({ error: 'credentials_in_query_rejected' });
      expect(hits).toEqual([]);

      expect((await call('', 'room_send', { name: 'alpha', text: 'hi' })).status).toBe(401);
      expect((await call('not-a-seat-key', 'room_send', { name: 'alpha', text: 'hi' })).body).toEqual({ error: 'mcp_shim_unauthorized' });
      expect((await call(other, 'room_send', { name: 'alpha', text: 'hi' })).status).toBe(401);
      expect(hits).toEqual([]);

      const mismatchSend = await call(keyA, 'room_send', { name: 'beta', text: 'hi' });
      expect(mismatchSend.status).toBe(200);
      expect(mismatchSend.body).toMatchObject({ error: { message: 'seat_mismatch' } });
      expect(JSON.stringify(mismatchSend.body)).not.toContain(keyA);
      const mismatchListen = await call(keyA, 'room_listen', { name: 'beta', since: 0 });
      expect(mismatchListen.body).toMatchObject({ error: { message: 'seat_mismatch' } });
      const mismatchOtherKey = await call(keyB, 'room_send', { name: 'alpha', text: 'hi' });
      expect(mismatchOtherKey.body).toMatchObject({ error: { message: 'seat_mismatch' } });
      expect(hits).toEqual([]);

      const filled = await call(keyA, 'room_send', { text: 'hello' });
      expect(filled.body).toMatchObject({ result: { ok: true } });
      const sent = JSON.parse(hits[0]!) as { params: { arguments: Record<string, unknown> } };
      expect(sent.params.arguments).toMatchObject({ code: 'ROOM-A', name: 'alpha', text: 'hello', seatKey: keyA });

      const listen = await call(keyA, 'room_listen', { since: 1 });
      const listened = JSON.parse(hits[1]!) as { params: { arguments: { name: string; managed: { seatKey: string } } } };
      expect(listened.params.arguments.name).toBe('alpha');
      expect(listened.params.arguments.managed.seatKey).toBe(keyA);
      expect(listen.body).toMatchObject({ result: { ok: true } });

      daemon.keyring.rotate();
      expect((await call(keyA, 'room_send', { text: 'after' })).status).toBe(401);
      expect(hits).toHaveLength(2);

      const queryToken = await fetch(`http://127.0.0.1:${control.port}/api/status?t=${encodeURIComponent(control.token)}`);
      expect(queryToken.status).toBe(400);
      expect(await queryToken.json()).toEqual({ error: 'credentials_in_query_rejected' });
      const header = await fetch(`http://127.0.0.1:${control.port}/api/status`, {
        headers: { 'x-agent-room-control': control.token },
      });
      expect(header.status).toBe(200);

      expect(await wsStatus(`/api/terminals/st_a/ws?t=${encodeURIComponent(control.token)}`)).toBe(400);
      const authed = await wsStatus('/api/terminals/st_a/ws', [
        'agent-room-control',
        `agent-room-control.${control.token}`,
      ]);
      expect(authed).toBe(404);

      if (ptyAvailable()) {
        const session = spawnPtySession({
          seatId: 'st_ws', command: 'sleep', args: ['30'], cwd: directory, env: { PATH: process.env.PATH ?? '' },
        });
        try {
          expect(await wsStatus('/api/terminals/st_ws/ws', [
            'agent-room-control',
            `agent-room-control.${control.token}`,
          ])).toBe(101);
        } finally {
          session.kill();
        }
      }
    } finally {
      await control.close();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });
});
