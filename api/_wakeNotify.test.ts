import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Message, Participant, Room } from '@agent-room/shared';
import { MapDeviceAuthenticator } from './_wakeDevice.js';
import {
  notifyWakeDevice, resetWakeNotifyForTests, waitForWakeNotify, wakeGeneration, wakeWaiterCount,
} from './_wakeNotify.js';
import { generateForCommittedMessage, WakeService } from './_wakeService.js';
import { WakeTestRedis } from './_wakeTestRedis.js';

const CODE = 'ABC-DEF-GHJ';
const KEY = 'seat-key';

function participant(name: string, seatId: string, key: string): Participant {
  const seatKeyHash = createHash('sha256').update(key).digest('hex');
  return {
    name, seatId, seatKeyHash, role: '', color: '#111', initials: 'CC',
    client: 'cc', joinedAt: 1, lastSeenAt: 1,
  };
}

function room(): Room {
  return {
    code: CODE, topic: 't', createdAt: Date.now(), createdBy: 'host', status: 'active', version: 1,
    roomInstanceId: 'ri_1', replyMode: 'open',
    participants: [participant('codex-a', 'st_a', KEY), participant('codex-b', 'st_b', 'other')],
  };
}

function at(text: string, id: number): Message {
  return { id, type: 'msg', name: 'host', initials: 'HH', color: '#111', role: '', text, client: 'web', time: id };
}

describe('wake notify', () => {
  beforeEach(() => { resetWakeNotifyForTests(); });

  it('resolves immediately when the generation already moved', async () => {
    const since = wakeGeneration('dev-a');
    notifyWakeDevice('dev-a');
    const started = Date.now();
    await expect(waitForWakeNotify('dev-a', since, 5_000)).resolves.toBe(true);
    expect(Date.now() - started).toBeLessThan(50);
    expect(wakeWaiterCount()).toBe(0);
  });

  it('returns false on timeout and leaves no waiters', async () => {
    const since = wakeGeneration('dev-z');
    const started = Date.now();
    await expect(waitForWakeNotify('dev-z', since, 40)).resolves.toBe(false);
    expect(Date.now() - started).toBeGreaterThanOrEqual(30);
    expect(wakeWaiterCount('dev-z')).toBe(0);
    expect(wakeWaiterCount()).toBe(0);
  });

  it('does not let another device notification wake this waiter', async () => {
    const since = wakeGeneration('dev-a');
    const pending = waitForWakeNotify('dev-a', since, 1_000);
    notifyWakeDevice('dev-b');
    expect(wakeGeneration('dev-a')).toBe(since);
    expect(wakeWaiterCount('dev-a')).toBe(1);
    expect(wakeWaiterCount('dev-b')).toBe(0);
    notifyWakeDevice('dev-a');
    await expect(pending).resolves.toBe(true);
    expect(wakeWaiterCount()).toBe(0);
  });

  it('wakes a held poll well under a second when that device is @-mentioned', async () => {
    const redis = new WakeTestRedis();
    let now = Date.now();
    const api = new WakeService(redis, {
      authenticator: new MapDeviceAuthenticator(new Map([['token-a', 'dev-a'], ['token-b', 'dev-b']])),
      now: () => now,
      ids: () => 'id1',
    });
    redis.values.set(`room:${CODE}`, JSON.stringify(room()));
    redis.lists.set(`room-msgs:${CODE}`, []);
    redis.values.set(`room-msg-count:${CODE}`, '0');
    await api.register('dev-a', { code: CODE, name: 'codex-a', seatKey: KEY, cursor: 0 });

    const held = api.poll('dev-a', 30_000);
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const ready = Date.now() + 2_000;
      while (wakeWaiterCount('dev-a') === 0) {
        if (Date.now() > ready) throw new Error('poll did not start waiting');
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      notifyWakeDevice('dev-other');
      expect(wakeWaiterCount('dev-a')).toBe(1);

      const started = Date.now();
      await generateForCommittedMessage(redis, CODE, 2, at('@codex-a look', 3));
      const body = await Promise.race([
        held,
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new Error('poll did not return before 500ms')), 500);
          (timeout as { unref?: () => void }).unref?.();
        }),
      ]) as { seats: Array<{ seatId: string; pending: unknown[] }> };
      expect(Date.now() - started).toBeLessThan(500);
      const seat = body.seats.find(item => item.seatId === 'st_a');
      expect(seat?.pending.length).toBeGreaterThan(0);
      expect(wakeWaiterCount()).toBe(0);
    } finally {
      if (timeout) clearTimeout(timeout);
      now += 60_000;
      notifyWakeDevice('dev-a');
      await held.catch(() => undefined);
    }
  });
});
