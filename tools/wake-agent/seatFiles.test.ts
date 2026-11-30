import { mkdtemp, readFile, access, writeFile, mkdir, utimes, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  cursorSeatCliConfig,
  cursorSeatMcpConfig,
  defaultRoomsDir,
  deleteSeatStateFiles,
  ensureSharedRules,
  isLoopbackMcpShimUrl,
  resolveMcpShimUrl,
  seatDirPath,
  seatFolderName,
  seatStatePath,
  sharedRulesPath,
  writeSeatFiles,
} from './src/seatFiles.js';

describe('seatFiles layout', () => {
  it('derives rooms next to stateDir (…/logs → …/rooms)', () => {
    expect(defaultRoomsDir('D:\\Agent Room\\logs')).toMatch(/rooms$/);
    expect(defaultRoomsDir('/var/agent-room/logs', {})).toBe('/var/agent-room/rooms');
    expect(defaultRoomsDir('/x/logs', { AGENT_ROOM_ROOMS_DIR: '/custom/rooms' })).toBe('/custom/rooms');
  });

  it('builds stable seat folders and writes shared rules + AGENTS (no state.md)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ar-rooms-'));
    const roomsDir = join(root, 'rooms');
    const leftover = join(
      seatDirPath(roomsDir, 'ABC-DEF-GHJ', 'codex', '开发工程师', 'st_a'),
      'state.md',
    );
    // Pretend an older build left state.md behind.
    await mkdir(join(leftover, '..'), { recursive: true });
    await writeFile(leftover, 'legacy seatKey: should-be-deleted\n', 'utf8');

    const written = await writeSeatFiles({
      roomsDir,
      code: 'ABC-DEF-GHJ',
      name: '开发工程师',
      seatId: 'st_a',
      adapterId: 'codex',
      seatKey: 'seat-key-secret',
    });
    expect(written.rulesPath).toBe(sharedRulesPath(roomsDir));
    expect(written.seatDir).toBe(seatDirPath(roomsDir, 'ABC-DEF-GHJ', 'codex', '开发工程师', 'st_a'));
    expect(seatFolderName('codex', '开发工程师', 'st_a')).toContain('codex');
    expect(seatFolderName('codex', '开发工程师', 'st_a')).toContain('st_a');
    expect(seatStatePath(written.seatDir)).toBe(join(written.seatDir, 'state.md'));

    const rules = await readFile(written.rulesPath, 'utf8');
    expect(rules).toContain('不能当 room_sleep 的 cursor');
    expect(rules).toContain('先 room_send 短确认');
    expect(rules).toContain('≤15字');
    expect(rules).toContain('收到，我看一下');
    expect(rules).toContain('每条@各一次');
    expect(rules).toContain('省略 timeoutMs 做 hold');
    expect(rules).toContain('禁止 timeoutMs:0 连打');
    expect(rules).toContain('禁止追历史后立刻 sleep');
    expect(rules).toContain('禁止 Quiet 后再 listen');
    expect(rules).toContain('读/写 state.md');
    expect(rules).toContain('主动发「已上线」');
    expect(rules).toContain('room_join');
    expect(rules).toContain('mcp_agent-room_room_listen');
    expect(rules).toContain('mcp_agent-room_room_send');
    expect(rules).toContain('mcp_agent-room_room_sleep');
    expect(rules).not.toContain('agent-room-seat');
    expect(rules).not.toContain('不要调用全局');
    expect(rules).toContain('call_mcp_tool(ServerName=agent-room)');
    expect(rules).toContain('agy 不要裸名');
    expect(rules).not.toContain('Get-Location');
    expect(rules).not.toContain('(Get-Location).Path');
    expect(rules).toContain('GEMINI.md');
    expect(rules).not.toContain('stdio mcp-shim');
    expect(rules).not.toContain('禁止编造 seatKey');
    expect(rules).not.toContain('seat-key-secret');
    expect(rules).not.toContain('座位状态文件');

    await expect(access(seatStatePath(written.seatDir))).rejects.toMatchObject({ code: 'ENOENT' });

    const agents = await readFile(join(written.seatDir, 'AGENTS.md'), 'utf8');
    expect(agents.startsWith('# Agent Room 托管规则')).toBe(true);
    expect(agents.indexOf('# Agent Room 托管规则')).toBeLessThan(agents.indexOf('## 本座位'));
    expect(agents).toContain('不能当 room_sleep 的 cursor');
    expect(agents).toContain('mcp-shim');
    expect(agents).toContain('房间码：`ABC-DEF-GHJ`');
    expect(agents).toContain('职位：`开发工程师`');
    expect(agents).toContain('MCP 别名：`agent-room`');
    expect(agents).toContain('seatKey 由本机 mcp-shim 补全，不要编造，不要用 shell 读。');
    expect(agents).toContain('读/写 state.md');
    expect(agents).not.toContain('共用规则原件');
    expect(agents).not.toContain('收到「执行唤醒监听');
    expect(agents).not.toContain(written.rulesPath);
    expect(agents).not.toContain('座位状态：同目录');
    expect(agents).not.toContain('seat-key-secret');

    const stamped = new Date('2020-01-01T00:00:00Z');
    await utimes(written.rulesPath, stamped, stamped);
    const again = await ensureSharedRules(roomsDir);
    expect(again).toBe(written.rulesPath);
    expect((await stat(written.rulesPath)).mtimeMs).toBe(stamped.getTime());

    await deleteSeatStateFiles({
      roomsDir,
      code: 'ABC-DEF-GHJ',
      name: '开发工程师',
      seatId: 'st_a',
      adapterId: 'codex',
      seatDir: written.seatDir,
    });
    await expect(readFile(join(written.seatDir, 'AGENTS.md'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    // Shared rules kept
    expect(await readFile(written.rulesPath, 'utf8')).toContain('不能当 room_sleep 的 cursor');
  });

  it('rewrites a leftover long rules file once, then leaves the short copy in place', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ar-rules-'));
    const roomsDir = join(root, 'rooms');
    await mkdir(roomsDir, { recursive: true });
    const path = sharedRulesPath(roomsDir);
    await writeFile(path, [
      '# old',
      'Get-Location',
      '(Get-Location).Path',
      '启动后立刻 `room_listen`',
      'stdio mcp-shim',
      '禁止编造 seatKey',
      '禁止把唤醒句里的起始动作游标当作 room_sleep 的 cursor',
    ].join('\n'), 'utf8');
    await ensureSharedRules(roomsDir);
    const next = await readFile(path, 'utf8');
    expect(next).toContain('不能当 room_sleep 的 cursor');
    expect(next).toContain('先 room_send 短确认');
    expect(next).toContain('省略 timeoutMs 做 hold');
    expect(next).toContain('mcp_agent-room_room_listen');
    expect(next).toContain('禁止 timeoutMs:0 连打');
    expect(next).not.toContain('Get-Location');
    const stamped = new Date('2020-01-01T00:00:00Z');
    await utimes(path, stamped, stamped);
    await ensureSharedRules(roomsDir);
    expect((await stat(path)).mtimeMs).toBe(stamped.getTime());
  });

  it('writes Cursor seat .cursor/mcp.json to loopback mcp-shim and cleans it on delete', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ar-rooms-cursor-'));
    const roomsDir = join(root, 'rooms');
    expect(isLoopbackMcpShimUrl('http://127.0.0.1:17421/mcp-shim')).toBe(true);
    expect(isLoopbackMcpShimUrl('https://www.agent-room.com/mcp')).toBe(false);
    expect(resolveMcpShimUrl({ AGENT_ROOM_CONTROL_PORT: '18000' })).toBe('http://127.0.0.1:18000/mcp-shim');

    const written = await writeSeatFiles({
      roomsDir,
      code: 'ABC-DEF-GHJ',
      name: '测试工程师',
      seatId: 'st_c',
      adapterId: 'cursor-agent',
      seatKey: 'seat-key-secret',
      mcpShimUrl: 'http://127.0.0.1:17421/mcp-shim',
    });
    const mcpPath = join(written.seatDir, '.cursor', 'mcp.json');
    const mcp = await readFile(mcpPath, 'utf8');
    expect(mcp).toBe(cursorSeatMcpConfig('http://127.0.0.1:17421/mcp-shim'));
    expect(mcp).toContain('"type": "http"');
    expect(mcp).toContain('http://127.0.0.1:17421/mcp-shim');
    expect(mcp).toContain('${env:AGENT_ROOM_SEAT_KEY}');
    expect(mcp).not.toContain('www.agent-room.com');
    expect(mcp).not.toContain('seat-key-secret');
    const cli = JSON.parse(await readFile(join(written.seatDir, '.cursor', 'cli.json'), 'utf8')) as {
      approvalMode?: string;
      permissions: { allow: string[]; deny: unknown };
    };
    expect(cli).toEqual(JSON.parse(cursorSeatCliConfig()));
    expect(cli.approvalMode).toBeUndefined();
    expect(cli.permissions.allow).toEqual(['Mcp(agent-room:*)']);
    expect(cli.permissions.deny).toEqual([]);
    expect(JSON.stringify(cli)).not.toContain('unrestricted');

    // Codex seats do not get a project mcp.json (they use -c overrides).
    const codex = await writeSeatFiles({
      roomsDir,
      code: 'ABC-DEF-GHJ',
      name: '开发工程师',
      seatId: 'st_x',
      adapterId: 'codex',
      seatKey: 'seat-key-secret',
      mcpShimUrl: 'http://127.0.0.1:17421/mcp-shim',
    });
    await expect(access(join(codex.seatDir, '.cursor', 'mcp.json'))).rejects.toMatchObject({ code: 'ENOENT' });

    await deleteSeatStateFiles({
      roomsDir,
      code: 'ABC-DEF-GHJ',
      name: '测试工程师',
      seatId: 'st_c',
      adapterId: 'cursor-agent',
      seatDir: written.seatDir,
    });
    await expect(access(mcpPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
