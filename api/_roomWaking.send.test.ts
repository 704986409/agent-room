import { beforeEach, describe, expect, it, vi } from 'vitest';
import { markSeatWaking } from './_roomWaking.js';
import { WakeTestRedis } from './_wakeTestRedis.js';

const appendMessage = vi.fn();
const getRoom = vi.fn();
const listMessages = vi.fn();

vi.mock('./_mcpListen.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./_mcpListen.js')>();
  return {
    ...actual,
    boardInbox: vi.fn(async () => ({})),
    inboxRequiresWork: () => false,
    nextActionForInbox: () => undefined,
    NEXT_LISTEN: () => 'listen again',
  };
});

vi.mock('./_mcpRoomClient.js', () => ({
  appendMessage: (...args: unknown[]) => appendMessage(...args),
  getRoom: (...args: unknown[]) => getRoom(...args),
  listMessages: (...args: unknown[]) => listMessages(...args),
  ALREADY_JOINED_HINT: 'hint',
}));

const { dispatchRoomSend } = await import('./_mcpSendTool.js');

const CODE = 'ABC-DEF-GHJ';

describe('room_send clears the waking marker', () => {
  beforeEach(() => {
    appendMessage.mockReset();
    getRoom.mockReset();
    listMessages.mockReset();
    getRoom.mockResolvedValue({ participants: [{ name: 'codex-a', client: 'cc', seatId: 'st_a', role: '' }] });
    appendMessage.mockResolvedValue({ appended: true });
    listMessages.mockResolvedValue({ messages: [], cursor: 1 });
  });

  it('removes the seat after a successful send and leaves it when the send is rejected', async () => {
    const redis = new WakeTestRedis();
    await markSeatWaking(redis, CODE, { name: 'codex-a', seatId: 'st_a', startedAt: Date.now() });
    const client = { store: redis } as never;
    await dispatchRoomSend(client, { code: CODE, name: 'codex-a', text: 'on it' }, 'full', false);
    expect(redis.hashes.get(`room-waking:${CODE}`)?.has('st_a') ?? false).toBe(false);

    await markSeatWaking(redis, CODE, { name: 'codex-a', seatId: 'st_a', startedAt: Date.now() });
    await dispatchRoomSend(client, { code: CODE, name: 'codex-a', text: '   ' }, 'full', false);
    expect(redis.hashes.get(`room-waking:${CODE}`)?.has('st_a')).toBe(true);
    expect(appendMessage).toHaveBeenCalledTimes(1);
  });
});
