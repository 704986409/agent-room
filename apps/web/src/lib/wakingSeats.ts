/** Mirrors api/_roomWaking.ts. The browser reads this hash on the message poll. */
export const WAKING_TTL_MS = 120_000;

export interface WakingSeat {
  name: string;
  seatId: string;
  startedAt: number;
}

export function wakingKey(code: string): string {
  return `room-waking:${code}`;
}

export function parseWakingSeats(raw: unknown, now = Date.now()): WakingSeat[] {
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

export function wakingSeatFor(
  person: { name: string; seatId?: string },
  seats: readonly WakingSeat[],
): WakingSeat | undefined {
  if (person.seatId) {
    const byId = seats.find(seat => seat.seatId === person.seatId);
    if (byId) return byId;
  }
  return seats.find(seat => seat.name === person.name);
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
