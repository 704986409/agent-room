// room_send must not let a caller post as a hashed seat (or as the host's
// cc seat) without that seat's key. The web UI does not come through here.
// Legacy cc seats that were never given a seatKeyHash keep the old path.

import { afterAll, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import type { Participant, Room } from '@agent-room/shared';
import { MemoryRedis, installFetchRedis } from './_memoryRedis.js';
import { createRemoteRoomClient } from './_mcpRoomClient.js';
import { callTool } from './_mcpTools.js';
import { CORE_TOOLS } from './_mcpToolDefs.js';

const REDIS = 'https://room-send-seat-key.upstash.invalid';
process.env.UPSTASH_REDIS_REST_URL = REDIS;
process.env.UPSTASH_REDIS_REST_TOKEN = 'room-send-seat-key-token';

const store = new MemoryRedis();
const restore = installFetchRedis(REDIS, store);
afterAll(() => restore());

const CODE = 'SK1-AAA-BBB';
const HOST_CODE = 'SK2-AAA-BBB';
const KEY_A = 'seat-key-alpha-0123456789abcdef';
const KEY_B = 'seat-key-beta-0123456789abcdef';
const hash = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');

function seat(over: Partial<Participant> = {}): Participant {
  return {
    name: 'alpha', role: '', color: '#111', initials: 'AL', client: 'cc',
    joinedAt: 1, lastSeenAt: 1, canSpeak: true, ...over,
  };
}

function room(code: string, participants: Participant[]): Room {
  return {
    code, topic: 'seat key', createdAt: Date.now(), createdBy: 'Host',
    status: 'active', version: 1, replyMode: 'open', participants,
  };
}

await store.command(['SET', `room:${CODE}`, JSON.stringify(room(CODE, [
  seat({ name: 'Host', client: 'web', initials: 'HO' }),
  seat({ name: 'alpha', seatId: 'st_a', seatKeyHash: hash(KEY_A) }),
  seat({ name: 'beta', seatId: 'st_b', seatKeyHash: hash(KEY_B), initials: 'BE' }),
  seat({ name: 'gamma', initials: 'GA' }),
]))]);
await store.command(['SET', `room:${HOST_CODE}`, JSON.stringify(room(HOST_CODE, [
  seat({ name: 'Host', initials: 'HO' }),
]))]);

const client = createRemoteRoomClient(undefined);

function textOf(result: { content: Array<{ text?: string }> }): Record<string, unknown> {
  return JSON.parse(result.content[0]!.text!) as Record<string, unknown>;
}

async function listed(code: string): Promise<string[]> {
  const rows = await store.command(['LRANGE', `room-msgs:${code}`, '0', '-1']);
  return Array.isArray(rows) ? rows.map(String) : [];
}

async function clear(code: string): Promise<void> {
  await store.command(['DEL', `room-msgs:${code}`, `room-msg-count:${code}`]);
}

describe('room_send seat key', () => {
  it('documents seatKey on room_send without making it required', () => {
    const tool = CORE_TOOLS.find(item => item.name === 'room_send');
    const schema = tool?.inputSchema as {
      required: string[];
      properties: { seatKey: { description: string } };
    };
    expect(schema.required).toEqual(['code', 'name', 'text']);
    expect(schema.properties.seatKey.description).toBe(
      'Seat key for this seat. HostLocal mcp-shim fills it; never invent; not posted to the room.',
    );
  });

  it('rejects another seat\'s key and a missing key, and posts with the seat\'s own key', async () => {
    await clear(CODE);

    const wrong = textOf(await callTool(client, 'full', 'room_send', {
      code: CODE, name: 'beta', text: 'from the wrong key', seatKey: KEY_A,
    }));
    expect(wrong).toMatchObject({ sent: false, error: 'seat_key_invalid' });
    expect(String(wrong.hint)).not.toContain(KEY_A);
    expect(String(wrong.hint)).not.toContain(KEY_B);
    expect(await listed(CODE)).toEqual([]);

    const missing = textOf(await callTool(client, 'full', 'room_send', {
      code: CODE, name: 'beta', text: 'no key',
    }));
    expect(missing).toMatchObject({ sent: false, error: 'seat_key_required' });
    expect(JSON.stringify(missing)).not.toContain(KEY_B);
    expect(await listed(CODE)).toEqual([]);

    const status = textOf(await callTool(client, 'full', 'room_status', {
      code: CODE, name: 'beta', text: 'still working',
    }));
    expect(status).toMatchObject({ sent: false, error: 'seat_key_required' });
    expect(await listed(CODE)).toEqual([]);

    const posted = textOf(await callTool(client, 'full', 'room_send', {
      code: CODE, name: 'beta', text: 'hello room', seatKey: KEY_B,
    }));
    expect(posted.sent).toBe(true);
    const rows = await listed(CODE);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toContain('hello room');
    expect(rows[0]).not.toContain(KEY_B);
    expect(JSON.stringify(posted)).not.toContain(KEY_B);
  });

  it('does not let MCP room_send post as a web-only name or as the host cc seat without a key', async () => {
    await clear(CODE);
    const web = textOf(await callTool(client, 'full', 'room_send', {
      code: CODE, name: 'Host', text: 'as the host',
    }));
    expect(web).toMatchObject({ sent: false, error: 'not_participant' });
    expect(await listed(CODE)).toEqual([]);

    const hostSeat = textOf(await callTool(client, 'full', 'room_send', {
      code: HOST_CODE, name: 'Host', text: 'impersonate',
    }));
    expect(hostSeat).toMatchObject({ sent: false, error: 'seat_key_required' });
    expect(String(hostSeat.hint)).not.toContain(KEY_A);
    expect(await listed(HOST_CODE)).toEqual([]);
  });

  it('still posts for a legacy cc seat that has no seatKeyHash', async () => {
    await clear(CODE);
    const legacy = textOf(await callTool(client, 'full', 'room_send', {
      code: CODE, name: 'gamma', text: 'legacy seat',
    }));
    expect(legacy.sent).toBe(true);
    const rows = await listed(CODE);
    expect(rows.some(row => row.includes('legacy seat'))).toBe(true);
  });
});
