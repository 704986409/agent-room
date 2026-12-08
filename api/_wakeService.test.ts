import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { Message, Participant, Room } from '@agent-room/shared';
import { MapDeviceAuthenticator, RedisDeviceAuthenticator, deviceCredentialHash } from './_wakeDevice.js';
import { markRebindRequired, removeManagedSeat, POLL_SNAPSHOT_SCRIPT } from './_wakeBind.js';
import { generateForCommittedMessage, WakeService } from './_wakeService.js';
import { verifySeat } from './_wakeCore.js';
import { WakeTestRedis } from './_wakeTestRedis.js';

const CODE = 'ABC-DEF-GHJ';
const KEY = 'seat-key';
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

function participant(name: string, seatId: string, key: string): Participant {
  return {
    name, seatId, seatKeyHash: hash(key), role: '', color: '#111', initials: 'CC',
    client: 'cc', joinedAt: 1, lastSeenAt: 1,
  };
}

function room(extra: Partial<Room> = {}, people: Participant[] = [participant('codex-a', 'st_a', KEY), participant('codex-b', 'st_b', 'other')]): Room {
  return {
    code: CODE, topic: 't', createdAt: Date.now(), createdBy: 'host', status: 'active', version: 1,
    roomInstanceId: 'ri_1', replyMode: 'open', participants: people, ...extra,
  };
}

function message(text: string, id = 184): Message {
  return { id, type: 'msg', name: 'codex-b', initials: 'CB', color: '#222', role: '', text, client: 'cc', time: id };
}

function seed(redis: WakeTestRedis, value: Room, messages: Message[] = [], total = messages.length) {
  redis.values.set(`room:${CODE}`, JSON.stringify(value));
  redis.lists.set(`room-msgs:${CODE}`, messages.map(item => JSON.stringify(item)));
  redis.values.set(`room-msg-count:${CODE}`, String(total));
}

function service(redis: WakeTestRedis, now = () => Date.now()) {
  let n = 0;
  const auth = new MapDeviceAuthenticator(new Map([['token-a', 'dev-a'], ['token-b', 'dev-b']]));
  return new WakeService(redis, { authenticator: auth, now, ids: () => `id${++n}` });
}

describe('device credentials', () => {
  it('rejects missing, unknown, and revoked credentials', async () => {
    const redis = new WakeTestRedis();
    const auth = new RedisDeviceAuthenticator(redis, Date.now, true);
    expect(await auth.authenticate(undefined)).toBeNull();
    expect(await auth.authenticate('Bearer nope')).toBeNull();
    redis.values.set(`device-cred:${deviceCredentialHash('good')}`, JSON.stringify({ deviceId: 'dev-1' }));
    redis.values.set(`device-cred:${deviceCredentialHash('dead')}`, JSON.stringify({ deviceId: 'dev-1', revoked: true }));
    expect(await auth.authenticate('Bearer good')).toEqual({ deviceId: 'dev-1' });
    expect(await auth.authenticate('Bearer dead')).toBeNull();
  });

  it('rejects a paired credential when the device or user is inactive, and touches lastSeenAt at most once a minute', async () => {
    const redis = new WakeTestRedis();
    let now = 1_000_000;
    const auth = new RedisDeviceAuthenticator(redis, () => now);
    const token = 'ard_paired';
    const deviceId = 'dev_aaaaaaaaaaaaaaaaaaaaaaaa';
    const userId = 'usr_1';
    const hash = deviceCredentialHash(token);
    redis.values.set(`device-cred:${hash}`, JSON.stringify({ deviceId, userId }));
    expect(await auth.authenticate(`Bearer ${token}`)).toBeNull();

    const record = { deviceId, userId, name: 'laptop', platform: 'linux', createdAt: 1, lastSeenAt: now, credHash: hash };
    redis.values.set(`device:${deviceId}`, JSON.stringify(record));
    redis.values.set(`user:${userId}`, JSON.stringify({ id: userId, disabled: false }));
    expect(await auth.authenticate(`Bearer ${token}`)).toEqual({ deviceId });
    expect(JSON.parse(redis.values.get(`device:${deviceId}`)!).lastSeenAt).toBe(now);

    now += 60_000;
    expect(await auth.authenticate(`Bearer ${token}`)).toEqual({ deviceId });
    expect(JSON.parse(redis.values.get(`device:${deviceId}`)!).lastSeenAt).toBe(now);

    redis.values.set(`device:${deviceId}`, JSON.stringify({ ...record, lastSeenAt: now, revokedAt: now }));
    expect(await auth.authenticate(`Bearer ${token}`)).toBeNull();

    redis.values.set(`device:${deviceId}`, JSON.stringify({ ...record, lastSeenAt: now }));
    redis.values.set(`user:${userId}`, JSON.stringify({ id: userId, disabled: true }));
    expect(await auth.authenticate(`Bearer ${token}`)).toBeNull();

    redis.values.set(`user:${userId}`, JSON.stringify({ id: userId, disabled: false }));
    now += 60_000;
    const flaky = {
      async command<T>(command: readonly (string | number)[]): Promise<T> {
        if (String(command[0]).toUpperCase() === 'SET') throw new Error('write failed');
        return redis.command(command);
      },
    };
    const shaky = new RedisDeviceAuthenticator(flaky, () => now);
    expect(await shaky.authenticate(`Bearer ${token}`)).toEqual({ deviceId });
    expect(JSON.parse(redis.values.get(`device:${deviceId}`)!).lastSeenAt).toBe(now - 60_000);
  });
});

describe('POST /api/wake', () => {
  it('heals a missing count on empty rooms, still rejects legacy msgs-without-count, and keeps a legacy seatId once issued', async () => {
    const redis = new WakeTestRedis();
    const api = service(redis);
    const legacy = room({}, [{ ...participant('codex-a', 'st_a', KEY), seatId: undefined }]);
    seed(redis, legacy, [], 0);
    redis.values.delete(`room-msg-count:${CODE}`);
    const healed = await api.handle('Bearer token-a', { action: 'register', code: CODE, name: 'codex-a', seatKey: KEY, cursor: 0 });
    expect(healed.body).toMatchObject({ roomInstanceId: 'ri_1', scanFrom: 0 });
    expect(redis.values.get(`room-msg-count:${CODE}`)).toBe('0');

    // Messages retained without an absolute count remain unsupported.
    const busy = new WakeTestRedis();
    const busyApi = service(busy);
    seed(busy, legacy, [message('orphan', 1)], 1);
    busy.values.delete(`room-msg-count:${CODE}`);
    expect((await busyApi.handle('Bearer token-a', { action: 'register', code: CODE, name: 'codex-a', seatKey: KEY, cursor: 0 })).body)
      .toMatchObject({ error: 'absolute_count_required' });

    seed(redis, legacy, [], 4);
    expect((await api.handle('Bearer token-a', { action: 'register', code: CODE, name: 'codex-a', seatKey: KEY })).body)
      .toMatchObject({ error: 'cursor_required' });
    const registered = await api.handle('Bearer token-a', { action: 'register', code: CODE, name: 'codex-a', seatKey: KEY, cursor: 4 });
    expect(registered.body).toMatchObject({ roomInstanceId: 'ri_1', scanFrom: 4 });
    const seatId = (registered.body as { seatId: string }).seatId;
    expect(seatId).toMatch(/^st_[a-f0-9]{8}$/);
    const again = await api.handle('Bearer token-a', { action: 'register', code: CODE, name: 'codex-a', seatKey: KEY, cursor: 4 });
    expect(again.body).toMatchObject({ seatId });
    expect((await api.handle('Bearer token-a', { action: 'register', code: CODE, name: 'codex-a', seatKey: 'nope', cursor: 4 })).status).toBe(403);
  });

  it('polls registered seats in one snapshot and does not read the Room when nothing is new', async () => {
    const redis = new WakeTestRedis();
    const api = service(redis);
    seed(redis, room(), [], 3);
    await api.handle('Bearer token-a', { action: 'register', code: CODE, name: 'codex-a', seatKey: KEY, cursor: 3 });
    redis.commands.length = 0;
    const polled = await api.handle('Bearer token-a', { action: 'poll' });
    expect(polled.body).toMatchObject({ nextPollMs: 2000, seats: [{ seatId: 'st_a', status: 'active', pending: [] }] });
    expect(redis.commands.filter(command => command[0] === 'EVAL' && command[1] === POLL_SNAPSHOT_SCRIPT)).toHaveLength(1);
    expect(redis.commands.some(command => command[0] === 'GET' && String(command[1]).startsWith('room:'))).toBe(false);
  });

  it('dedupes send-path and scan events, then surfaces a trim gap', async () => {
    const redis = new WakeTestRedis();
    const api = service(redis);
    const kept = [message('noise', 30), message('@codex-a look', 31)];
    seed(redis, room(), kept, 5);
    await api.handle('Bearer token-a', { action: 'register', code: CODE, name: 'codex-a', seatKey: KEY, cursor: 0 });
    await generateForCommittedMessage(redis, CODE, 4, message('@codex-a look', 31));
    const polled = await api.handle('Bearer token-a', { action: 'poll' });
    const seat = (polled.body as { seats: { pending: { eventId: string }[]; failed: { reason?: string; gap?: number[] }[] }[] }).seats[0]!;
    const addressed = seat.pending.filter(event => event.eventId === 'wk:ri_1:4:st_a');
    expect(addressed).toHaveLength(1);
    expect(seat.failed.some(event => event.reason === 'messages_trimmed')).toBe(true);
    expect(redis.lists.get(`room-msgs:${CODE}`)?.some(row => row.includes('未送达：codex-a') && !row.includes('@codex-a'))).toBe(true);
  });

  it('claims one run, returns readFrom, and rejects a second device until rebind', async () => {
    const redis = new WakeTestRedis();
    let now = 10_000;
    const api = service(redis, () => now);
    const msg = message('@codex-a look', 10);
    seed(redis, room(), [msg], 1);
    await api.handle('Bearer token-a', { action: 'register', code: CODE, name: 'codex-a', seatKey: KEY, cursor: 0 });
    await api.handle('Bearer token-a', { action: 'poll' });
    const lines: string[] = [];
    const orig = console.info;
    console.info = (msg?: unknown, ...rest: unknown[]) => {
      lines.push([msg, ...rest].map(String).join(' '));
      orig(msg, ...rest);
    };
    let claimed: Awaited<ReturnType<typeof api.handle>>;
    try {
      claimed = await api.handle('Bearer token-a', { action: 'claim', eventIds: ['wk:ri_1:0:st_a'] });
    } finally {
      console.info = orig;
    }
    const claimBody = claimed.body as { wakeRunId: string; readFrom: number; claims: { claimId: string }[] };
    expect(claimBody.readFrom).toBe(0);
    expect(lines.join('\n')).toMatch(/handoffCursor=none sourceCursorBefore=0 readFrom=0/);
    expect(claimBody.wakeRunId).toMatch(/^id/);
    const claimId = claimBody.claims[0]!.claimId;
    const progress = await api.handle('Bearer token-a', {
      action: 'progress', claims: [{ claimId, status: 'succeeded' }],
    });
    expect(progress.status).toBe(400);
    const started = await api.handle('Bearer token-a', {
      action: 'progress', claims: [{ claimId, status: 'resume_started' }],
    });
    expect(started.body).toMatchObject({ updated: [{ state: 'WAITING_ACK' }] });
    expect(JSON.stringify(started.body)).not.toContain('SUCCEEDED');
    const other = await api.handle('Bearer token-b', { action: 'register', code: CODE, name: 'codex-a', seatKey: KEY, cursor: 0 });
    expect(other.status).toBe(200);
    const released = await api.store.get('wk:ri_1:0:st_a');
    expect(released?.state).toBe('PENDING');
    expect(released?.attempts).toBe(1);
  });

  it('rolls an expired lease back once and then fails', async () => {
    const redis = new WakeTestRedis();
    let now = 20_000;
    const api = service(redis, () => now);
    seed(redis, room(), [message('@codex-a look', 1)], 1);
    await api.register('dev-a', { code: CODE, name: 'codex-a', seatKey: KEY, cursor: 0 });
    await api.poll('dev-a');
    await api.claim('dev-a', { eventIds: ['wk:ri_1:0:st_a'] });
    now += 61_000;
    await api.poll('dev-a');
    expect((await api.store.get('wk:ri_1:0:st_a'))?.state).toBe('PENDING');
    await api.claim('dev-a', { eventIds: ['wk:ri_1:0:st_a'] });
    now += 61_000;
    await api.poll('dev-a');
    expect((await api.store.get('wk:ri_1:0:st_a'))?.state).toBe('FAILED');
  });

  it('cancels on unregister and removal, marks rebind, and revokes a device', async () => {
    const redis = new WakeTestRedis();
    const api = service(redis);
    seed(redis, room(), [message('@codex-a look', 1)], 1);
    await api.register('dev-a', { code: CODE, name: 'codex-a', seatKey: KEY, cursor: 0 });
    await api.poll('dev-a');
    await markRebindRequired(redis, 'st_a');
    expect((await api.poll('dev-a')).seats).toMatchObject([{ seatId: 'st_a', status: 'rebind_required' }]);
    expect((await api.store.get('wk:ri_1:0:st_a'))?.state).toBe('PENDING');
    await api.register('dev-a', { code: CODE, name: 'codex-a', seatKey: KEY, cursor: 0 });
    await api.claim('dev-a', { eventIds: ['wk:ri_1:0:st_a'] });
    await api.revoke('dev-a');
    expect((await api.poll('dev-a')).seats).toMatchObject([{ status: 'revoked' }]);
    expect((await api.store.get('wk:ri_1:0:st_a'))?.state).toBe('PENDING');
    await api.register('dev-a', { code: CODE, name: 'codex-a', seatKey: KEY, cursor: 1 });
    await removeManagedSeat(redis, 'ri_1', 'st_a', 'seat_removed', Date.now());
    expect((await api.poll('dev-a')).seats).toEqual([]);
    expect((await api.store.get('wk:ri_1:0:st_a'))?.state).toBe('CANCELLED');
  });

  it('lets two concurrent claims succeed only once', async () => {
    const redis = new WakeTestRedis();
    const api = service(redis);
    seed(redis, room(), [message('@codex-a look', 1)], 1);
    await api.register('dev-a', { code: CODE, name: 'codex-a', seatKey: KEY, cursor: 0 });
    await api.poll('dev-a');
    const settled = await Promise.allSettled([
      api.claim('dev-a', { eventIds: ['wk:ri_1:0:st_a'] }),
      api.claim('dev-a', { eventIds: ['wk:ri_1:0:st_a'] }),
    ]);
    const claims = settled.flatMap(result => result.status === 'fulfilled' ? result.value.claims : []);
    const thrown = settled.filter(result => result.status === 'rejected');
    const succeeded = claims.filter(claim => claim.claimId);
    const conflicts = claims.filter(claim => claim.error).length + thrown.length;
    expect(succeeded).toHaveLength(1);
    expect(conflicts).toBe(1);
  });

  it('generates a send-path event at the committed absolute index', async () => {
    const redis = new WakeTestRedis();
    seed(redis, room(), [], 0);
    const api = service(redis);
    await api.register('dev-a', { code: CODE, name: 'codex-a', seatKey: KEY, cursor: 0 });
    await generateForCommittedMessage(redis, CODE, 7, message('@codex-a later', 70));
    expect((await api.store.get('wk:ri_1:7:st_a'))?.state).toBe('PENDING');
    await generateForCommittedMessage(redis, CODE, 7, message('@codex-a later', 70));
    expect(await api.store.list({ roomInstanceId: 'ri_1', seatId: 'st_a' })).toHaveLength(1);
  });

  it('isolates a seat event-parse failure so the device poll still returns 200', async () => {
    const redis = new WakeTestRedis();
    const api = service(redis);
    seed(redis, room(), [message('@codex-a look', 1)], 1);
    await api.register('dev-a', { code: CODE, name: 'codex-a', seatKey: KEY, cursor: 0 });
    const deadCode = 'ZZZ-YYY-XXX';
    redis.values.set('wake-bind:st_dead', JSON.stringify({
      deviceId: 'dev-a', roomInstanceId: 'ri_dead', code: deadCode, name: 'ghost',
      seatId: 'st_dead', seatKeyHash: 'x', status: 'active', expiresAt: Date.now() + 60_000,
    }));
    redis.values.set('wake-meta:st_dead', deadCode + '\t' + 'ri_dead');
    // Non-idle via corrupt event: list()/JSON.parse throws for this seat only.
    redis.values.set(`room-msg-count:${deadCode}`, '0');
    redis.values.set('wake-scan:ri_dead:st_dead', '0');
    redis.values.set('wake-evt:bad_evt', '{not-json');
    await redis.command(['SADD', 'wake-seat:ri_dead:st_dead', 'bad_evt']);
    await redis.command(['SADD', 'wake-device:dev-a', 'st_dead']);
    const body = await api.poll('dev-a') as { seats: { seatId: string; pending: unknown[] }[] };
    const ids = body.seats.map(s => s.seatId).sort();
    expect(ids).toContain('st_a');
    expect(ids).toContain('st_dead');
    expect(body.seats.find(s => s.seatId === 'st_dead')!.pending).toEqual([]);
    expect(body.seats.find(s => s.seatId === 'st_a')).toBeTruthy();
  });

  it('returns cleaned triggers for the claimed message and omits a trimmed index', async () => {
    const redis = new WakeTestRedis();
    const api = service(redis);
    const dirty = message(`@codex-a hello\x1b[201~\nworld\tsk-${'a'.repeat(20)}`, 10);
    dirty.name = `Ann\n${'N'.repeat(50)}`;
    seed(redis, room(), [dirty], 1);
    await api.register('dev-a', { code: CODE, name: 'codex-a', seatKey: KEY, cursor: 0 });
    const polled = await api.poll('dev-a') as { seats: { pending: { eventId: string }[] }[] };
    const eventId = polled.seats.find(seat => seat.pending.length)?.pending[0]?.eventId;
    expect(eventId).toBe('wk:ri_1:0:st_a');
    const claimed = await api.claim('dev-a', { eventIds: [eventId!] }) as {
      triggers?: { index: number; name: string; text: string }[];
    };
    expect(claimed.triggers).toEqual([{
      index: 0,
      name: `Ann ${'N'.repeat(36)}`,
      text: '@codex-a hello[201~ world [REDACTED]',
    }]);
    expect(JSON.stringify(claimed.triggers)).not.toContain('\u001b');
    const { wakeTriggersFromSnapshot } = await import('./_wakeTriggerText.js');
    expect(wakeTriggersFromSnapshot(
      [{ sourceMessageIndex: 1 }, {}],
      { oldestRetained: 4, messages: [] },
    )).toEqual([]);
  });

  it('marks a seat waking on WAITING_ACK, keeps it after ack, and clears it when the event fails or is cancelled', async () => {
    const redis = new WakeTestRedis();
    let now = 50_000;
    const api = service(redis, () => now);
    const msg = message('@codex-a look', 10);
    seed(redis, room(), [msg], 1);
    await api.register('dev-a', { code: CODE, name: 'codex-a', seatKey: KEY, cursor: 0 });
    await api.poll('dev-a');
    const claimed = await api.claim('dev-a', { eventIds: ['wk:ri_1:0:st_a'] }) as { claims: { claimId: string }[] };
    const claimId = claimed.claims[0]!.claimId;
    const started = await api.progress('dev-a', { claims: [{ claimId, status: 'resume_started' }] });
    expect(started).toMatchObject({ updated: [{ state: 'WAITING_ACK' }] });
    const waking = () => redis.hashes.get(`room-waking:${CODE}`)?.get('st_a');
    expect(JSON.parse(waking()!)).toMatchObject({ name: 'codex-a', seatId: 'st_a', startedAt: now });
    expect(redis.commands.some(command => command[0] === 'EXPIRE' && command[1] === `room-waking:${CODE}` && Number(command[2]) === 120)).toBe(true);
    await api.store.confirmRead(CODE, 'codex-a', { seatKey: KEY }, {
      since: 0, cursor: 1, delivered: [{ index: 0, message: { id: msg.id } }], timeoutMs: 0,
    }, now);
    expect((await api.store.get('wk:ri_1:0:st_a'))?.state).toBe('ACKED');
    expect(waking()).toBeTruthy();
  });

  it('clears the waking marker when the wake fails or the seat unregisters', async () => {
    const redis = new WakeTestRedis();
    const api = service(redis);
    seed(redis, room(), [message('@codex-a look', 11)], 1);
    await api.register('dev-a', { code: CODE, name: 'codex-a', seatKey: KEY, cursor: 0 });
    await api.poll('dev-a');
    const waking = () => redis.hashes.get(`room-waking:${CODE}`)?.get('st_a');
    const claim = async () => {
      const body = await api.claim('dev-a', { eventIds: ['wk:ri_1:0:st_a'] }) as { claims: { claimId?: string }[] };
      return body.claims[0]!.claimId!;
    };
    let claimId = await claim();
    await api.progress('dev-a', { claims: [{ claimId, status: 'resume_started' }] });
    await api.progress('dev-a', { claims: [{ claimId, status: 'resume_failed' }] });
    claimId = await claim();
    await api.progress('dev-a', { claims: [{ claimId, status: 'resume_started' }] });
    expect(waking()).toBeTruthy();
    await api.progress('dev-a', { claims: [{ claimId, status: 'resume_failed' }] });
    expect((await api.store.get('wk:ri_1:0:st_a'))?.state).toBe('FAILED');
    expect(waking()).toBeUndefined();

    const cancelled = new WakeTestRedis();
    const cancelApi = service(cancelled);
    seed(cancelled, room(), [message('@codex-a look', 12)], 1);
    await cancelApi.register('dev-a', { code: CODE, name: 'codex-a', seatKey: KEY, cursor: 0 });
    await cancelApi.poll('dev-a');
    const id = (await cancelApi.claim('dev-a', { eventIds: ['wk:ri_1:0:st_a'] }) as { claims: { claimId: string }[] }).claims[0]!.claimId;
    await cancelApi.progress('dev-a', { claims: [{ claimId: id, status: 'resume_started' }] });
    expect(cancelled.hashes.get(`room-waking:${CODE}`)?.has('st_a')).toBe(true);
    await cancelApi.unregister('dev-a', { seatId: 'st_a' });
    expect(cancelled.hashes.get(`room-waking:${CODE}`)?.has('st_a') ?? false).toBe(false);
  });
});

describe('acked awaiting reply', () => {
  function apiWithTimeout(redis: WakeTestRedis, now: () => number, ackReplyTimeoutMs = 5_000) {
    let n = 0;
    return new WakeService(redis, {
      authenticator: new MapDeviceAuthenticator(new Map([['token-a', 'dev-a']])),
      now, ids: () => `id${++n}`, ackReplyTimeoutMs,
    });
  }

  async function ackTrigger(redis: WakeTestRedis, api: WakeService, now: number) {
    const trigger = { ...message('@codex-a look', 10), name: 'host', client: 'web' as const };
    seed(redis, room(), [trigger], 1);
    await api.register('dev-a', { code: CODE, name: 'codex-a', seatKey: KEY, cursor: 0 });
    await api.poll('dev-a');
    await api.store.confirmRead(CODE, 'codex-a', { seatKey: KEY }, {
      since: 0, cursor: 1, delivered: [{ index: 0, message: { id: trigger.id } }], timeoutMs: 0,
    }, now);
    return trigger;
  }

  it('marks SUCCEEDED on a real reply, ignores a short ack, and does not re-issue later', async () => {
    const redis = new WakeTestRedis();
    let now = 50_000;
    const api = apiWithTimeout(redis, () => now);
    await ackTrigger(redis, api, now);
    expect((await api.store.get('wk:ri_1:0:st_a'))?.state).toBe('ACKED');

    const shortAck: Message = { id: 11, type: 'msg', name: 'codex-a', initials: 'CA', color: '#111', role: '', text: 'Got it.', client: 'cc', time: now + 1 };
    redis.lists.get(`room-msgs:${CODE}`)!.push(JSON.stringify(shortAck));
    redis.values.set(`room-msg-count:${CODE}`, '2');
    await generateForCommittedMessage(redis, CODE, 1, shortAck, now + 1);
    expect((await api.store.get('wk:ri_1:0:st_a'))?.state).toBe('ACKED');

    const reply: Message = { id: 12, type: 'msg', name: 'codex-a', initials: 'CA', color: '#111', role: '', text: 'M013-ORPHAN-AGY-OK', client: 'cc', time: now + 2 };
    redis.lists.get(`room-msgs:${CODE}`)!.push(JSON.stringify(reply));
    redis.values.set(`room-msg-count:${CODE}`, '3');
    await generateForCommittedMessage(redis, CODE, 2, reply, now + 2);
    expect((await api.store.get('wk:ri_1:0:st_a'))?.state).toBe('SUCCEEDED');

    now += 10_000;
    const body = await api.poll('dev-a') as { seats: { pending: unknown[]; failed: unknown[] }[] };
    expect((await api.store.get('wk:ri_1:0:st_a'))?.state).toBe('SUCCEEDED');
    expect(body.seats[0]!.pending).toEqual([]);
    expect(body.seats[0]!.failed).toEqual([]);
  });

  it('re-issues after the timeout when the seat is not listening, then fails with acked_no_reply', async () => {
    const redis = new WakeTestRedis();
    let now = 50_000;
    const api = apiWithTimeout(redis, () => now);
    await ackTrigger(redis, api, now);

    now += 4_999;
    await api.poll('dev-a');
    expect((await api.store.get('wk:ri_1:0:st_a'))?.state).toBe('ACKED');

    now += 1;
    const first = await api.poll('dev-a') as { seats: { pending: { eventId: string }[] }[] };
    expect((await api.store.get('wk:ri_1:0:st_a'))).toMatchObject({ state: 'PENDING', attempts: 1 });
    expect(first.seats[0]!.pending.map(event => event.eventId)).toContain('wk:ri_1:0:st_a');

    await api.store.confirmRead(CODE, 'codex-a', { seatKey: KEY }, {
      since: 0, cursor: 1, delivered: [{ index: 0, message: { id: 10 } }], timeoutMs: 0,
    }, now);
    expect((await api.store.get('wk:ri_1:0:st_a'))?.state).toBe('ACKED');
    now += 5_000;
    const second = await api.poll('dev-a') as { seats: { failed: { reason?: string }[] }[] };
    expect((await api.store.get('wk:ri_1:0:st_a'))).toMatchObject({ state: 'FAILED', attempts: 2, reason: 'acked_no_reply' });
    expect(second.seats[0]!.failed.some(event => event.reason === 'acked_no_reply')).toBe(true);
  });

  it('does not re-issue while the seat still holds a live listen lease', async () => {
    const redis = new WakeTestRedis();
    let now = 50_000;
    const api = apiWithTimeout(redis, () => now);
    await ackTrigger(redis, api, now);
    const current = JSON.parse(redis.values.get(`room:${CODE}`)!) as Room;
    current.participants = current.participants.map(person => person.seatId === 'st_a'
      ? { ...person, listenUntil: now + 60_000 } : person);
    redis.values.set(`room:${CODE}`, JSON.stringify(current));
    now += 10_000;
    await api.poll('dev-a');
    expect((await api.store.get('wk:ri_1:0:st_a'))?.state).toBe('ACKED');
  });
});

describe('wake rekey', () => {
  const NEW = 'derived-seat-key';
  const NEW_HASH = hash(NEW);

  function bindingOf(redis: WakeTestRedis) {
    return JSON.parse(redis.values.get('wake-bind:st_a')!) as { seatKeyHash: string; status: string; deviceId: string };
  }

  function participantHash(redis: WakeTestRedis): string {
    const stored = JSON.parse(redis.values.get(`room:${CODE}`)!) as Room;
    return stored.participants.find(person => person.seatId === 'st_a')!.seatKeyHash!;
  }

  it('lets the owning device replace the seat hash and rejects everyone else', async () => {
    const redis = new WakeTestRedis();
    const api = service(redis);
    seed(redis, room(), [], 4);
    await api.register('dev-a', { code: CODE, name: 'codex-a', seatKey: KEY, cursor: 0 });
    expect(participantHash(redis)).toBe(hash(KEY));

    const lines: string[] = [];
    const orig = console.info;
    console.info = (msg?: unknown, ...rest: unknown[]) => { lines.push([msg, ...rest].map(String).join(' ')); };
    let body: unknown;
    try {
      body = await api.rekey('dev-a', { seatId: 'st_a', seatKeyHash: NEW_HASH });
    } finally {
      console.info = orig;
    }
    expect(body).toEqual({ rekeyed: true, seatId: 'st_a' });
    expect(participantHash(redis)).toBe(NEW_HASH);
    expect(bindingOf(redis)).toMatchObject({ seatKeyHash: NEW_HASH, status: 'active', deviceId: 'dev-a' });
    const log = lines.join('\n');
    expect(log).toContain('roomCode=ABC-DEF-GHJ');
    expect(log).toContain('seatId=st_a');
    expect(log).not.toContain(NEW);
    expect(log).not.toContain(NEW_HASH);
    expect(log).not.toContain(KEY);

    const authority = {
      roomInstanceId: 'ri_1', seatId: 'st_a', name: 'codex-a', seatKeyHash: participantHash(redis),
    };
    expect(verifySeat(authority, 'codex-a', KEY)).toBe(false);
    expect(verifySeat(authority, 'codex-a', NEW)).toBe(true);
    await expect(api.store.sleep(CODE, 'codex-a', KEY, 0, 2_000)).rejects.toThrow('seat_unauthorized');
    expect(await api.store.sleep(CODE, 'codex-a', NEW, 0, 2_000)).toMatchObject({ seatId: 'st_a', cursor: 0 });

    const other = new WakeTestRedis();
    const otherApi = service(other);
    seed(other, room(), [], 1);
    await otherApi.register('dev-a', { code: CODE, name: 'codex-a', seatKey: KEY, cursor: 0 });
    expect(await otherApi.handle('Bearer token-b', { action: 'rekey', seatId: 'st_a', seatKeyHash: NEW_HASH }))
      .toMatchObject({ status: 403, body: { error: 'not_bound' } });
    expect(participantHash(other)).toBe(hash(KEY));
    expect(await otherApi.handle(undefined, { action: 'rekey', seatId: 'st_a', seatKeyHash: NEW_HASH }))
      .toMatchObject({ status: 401, body: { error: 'unauthorized' } });

    await markRebindRequired(other, 'st_a');
    expect(await otherApi.rekey('dev-a', { seatId: 'st_a', seatKeyHash: NEW_HASH })).toEqual({ rekeyed: true, seatId: 'st_a' });
    expect(bindingOf(other).status).toBe('active');
    expect(participantHash(other)).toBe(NEW_HASH);
  });

  it('rejects a malformed hash and a seat this device does not own', async () => {
    const redis = new WakeTestRedis();
    const api = service(redis);
    seed(redis, room(), [], 1);
    await api.register('dev-a', { code: CODE, name: 'codex-a', seatKey: KEY, cursor: 0 });
    for (const seatKeyHash of ['', 'ABC', 'g'.repeat(64), 'A'.repeat(64), NEW_HASH.slice(0, 63), NEW_HASH.toUpperCase()]) {
      expect(await api.handle('Bearer token-a', { action: 'rekey', seatId: 'st_a', seatKeyHash }))
        .toMatchObject({ status: 400, body: { error: 'bad_request' } });
    }
    expect(await api.handle('Bearer token-a', { action: 'rekey', seatId: '', seatKeyHash: NEW_HASH }))
      .toMatchObject({ status: 400, body: { error: 'bad_request' } });
    expect(await api.handle('Bearer token-a', { action: 'rekey', seatId: 'st_missing', seatKeyHash: NEW_HASH }))
      .toMatchObject({ status: 403, body: { error: 'not_bound' } });
    expect(participantHash(redis)).toBe(hash(KEY));
  });
});
