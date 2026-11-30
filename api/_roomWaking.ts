/** Room-level "seat is awake and working" marker. Not a chat message. */

export const WAKING_TTL_SECONDS = 120;
export const WAKING_TTL_MS = WAKING_TTL_SECONDS * 1000;

export function wakingKey(code: string): string {
  return `room-waking:${code}`;
}

export interface WakingSeat {
  name: string;
  seatId: string;
  startedAt: number;
}

type CommandClient = {
  command<T = unknown>(command: readonly (string | number)[]): Promise<T>;
};

export async function markSeatWaking(
  client: CommandClient,
  code: string,
  seat: WakingSeat,
): Promise<void> {
  const key = wakingKey(code);
  await client.command(['HSET', key, seat.seatId, JSON.stringify({
    name: seat.name,
    seatId: seat.seatId,
    startedAt: seat.startedAt,
  })]);
  await client.command(['EXPIRE', key, WAKING_TTL_SECONDS]);
}

/** Drop one seat. A missing seatId falls back to the stored display name. */
export async function clearSeatWaking(
  client: CommandClient,
  code: string,
  selector: { seatId?: string; name?: string },
): Promise<void> {
  const key = wakingKey(code);
  if (selector.seatId) {
    await client.command(['HDEL', key, selector.seatId]);
    return;
  }
  const name = selector.name?.trim();
  if (!name) return;
  const seats = parseWakingHash(await client.command(['HGETALL', key]));
  const match = seats.find(seat => seat.name === name);
  if (match) await client.command(['HDEL', key, match.seatId]);
}

export function parseWakingHash(raw: unknown, now = Date.now()): WakingSeat[] {
  const seats: WakingSeat[] = [];
  for (const value of hashValues(raw)) {
    try {
      const parsed = JSON.parse(value) as { name?: unknown; seatId?: unknown; startedAt?: unknown };
      const name = typeof parsed.name === 'string' ? parsed.name : '';
      const seatId = typeof parsed.seatId === 'string' ? parsed.seatId : '';
      const startedAt = typeof parsed.startedAt === 'number' ? parsed.startedAt : Number.NaN;
      if (!name || !seatId || !Number.isFinite(startedAt)) continue;
      if (now - startedAt > WAKING_TTL_MS) continue;
      seats.push({ name, seatId, startedAt });
    } catch {
      /* ignore a corrupt field */
    }
  }
  return seats;
}

function hashValues(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    const values: string[] = [];
    for (let i = 0; i + 1 < raw.length; i += 2) values.push(String(raw[i + 1]));
    return values;
  }
  if (raw && typeof raw === 'object') {
    return Object.values(raw as Record<string, unknown>).filter((value): value is string => typeof value === 'string');
  }
  return [];
}
