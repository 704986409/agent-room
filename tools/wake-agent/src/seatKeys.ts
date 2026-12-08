import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { inspect } from 'node:util';

/**
 * Per-seat credential derived inside the daemon.
 *
 * seatKey = HMAC-SHA256(masterSecret, JSON.stringify([roomId, seatId, agentId, version]))
 * as lowercase hex. The JSON array is the canonical input: length and
 * separators are unambiguous, so ("a,b","c") does not collide with ("a","b,c").
 *
 * masterSecret is 32 random bytes, kept only in a module WeakMap. It is not a
 * field on the instance, so JSON.stringify and util.inspect cannot see it.
 * Never write it to disk, the credential store, state, logs, or a child env.
 *
 * agentId is chosen by the caller. The daemon passes adapterId only
 * (codex / cursor-agent / agy / …). SeatRecord has no separate profile id.
 * model is not part of the input: changing the model does not change the key;
 * swapping the agent (adapterId) does.
 *
 * version is daemon-global, starts at 1, and lives only in memory. rotate()
 * increments it so every previously derived key stops verifying.
 * A new SeatKeyring (daemon restart) has a new master, so old keys do not verify.
 */
export interface SeatKeyId {
  roomId: string;
  seatId: string;
  agentId: string;
}

const masters = new WeakMap<SeatKeyring, Buffer>();

export class SeatKeyring {
  #version = 1;
  /** Identities derived on this keyring. Keys themselves are not stored. */
  #issued: SeatKeyId[] = [];

  constructor(master?: Buffer) {
    const secret = Buffer.from(master ?? randomBytes(32));
    if (secret.length !== 32) throw new Error('bad_master');
    masters.set(this, secret);
  }

  get version(): number { return this.#version; }

  /** Drop the master if a serializer ever walks public fields. */
  toJSON(): { version: number } {
    return { version: this.#version };
  }

  [inspect.custom](): string {
    return `SeatKeyring { version: ${this.#version} }`;
  }

  derive(input: SeatKeyId): string {
    const id = canonicalId(input);
    const key = this.hmac(id, this.#version);
    if (!this.#issued.some(item => sameId(item, id))) this.#issued.push(id);
    return key;
  }

  /**
   * Map a key back to the seat it was derived for, or null.
   * Compares with timingSafeEqual against every identity issued by this keyring
   * at the current version. After rotate() or on another keyring, old keys miss.
   */
  verify(key: string): SeatKeyId | null {
    if (!/^[a-f0-9]{64}$/.test(key)) return null;
    const presented = Buffer.from(key, 'hex');
    let found: SeatKeyId | null = null;
    for (const id of this.#issued) {
      const expected = Buffer.from(this.hmac(id, this.#version), 'hex');
      if (expected.length === presented.length && timingSafeEqual(expected, presented)) found = id;
    }
    return found;
  }

  /** Bump the daemon-global version. Every key derived so far stops verifying. */
  rotate(): number {
    this.#version += 1;
    return this.#version;
  }

  /** sha256(key) hex. This is the value stored in the cloud as seatKeyHash. */
  fingerprint(key: string): string {
    return createHash('sha256').update(key, 'utf8').digest('hex');
  }

  private hmac(id: SeatKeyId, version: number): string {
    const master = masters.get(this);
    if (!master) throw new Error('missing_master');
    const canonical = JSON.stringify([id.roomId, id.seatId, id.agentId, version]);
    return createHmac('sha256', master).update(canonical, 'utf8').digest('hex');
  }
}

function canonicalId(input: SeatKeyId): SeatKeyId {
  const roomId = input.roomId.trim();
  const seatId = input.seatId.trim();
  const agentId = input.agentId.trim();
  if (!roomId || !seatId || !agentId) throw new Error('seat_key_input');
  return { roomId, seatId, agentId };
}

function sameId(left: SeatKeyId, right: SeatKeyId): boolean {
  return left.roomId === right.roomId && left.seatId === right.seatId && left.agentId === right.agentId;
}
