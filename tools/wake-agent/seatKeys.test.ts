import { createHash } from 'node:crypto';
import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { SeatKeyring } from './src/seatKeys.js';

const id = { roomId: 'ri_1', seatId: 'st_a', agentId: 'codex' };

describe('SeatKeyring', () => {
  it('derives a stable key and changes it when any input or the version changes', () => {
    const master = Buffer.from('0123456789abcdef0123456789abcdef');
    const ring = new SeatKeyring(master);
    const first = ring.derive(id);
    expect(ring.derive(id)).toBe(first);
    expect(first).toMatch(/^[a-f0-9]{64}$/);
    expect(ring.derive({ ...id, seatId: 'st_b' })).not.toBe(first);
    expect(ring.derive({ ...id, agentId: 'cursor-agent' })).not.toBe(first);
    expect(ring.derive({ ...id, roomId: 'ri_2' })).not.toBe(first);
    // JSON array canonicalization, not raw concatenation.
    expect(ring.derive({ roomId: 'a,b', seatId: 'c', agentId: 'd' }))
      .not.toBe(ring.derive({ roomId: 'a', seatId: 'b,c', agentId: 'd' }));
    expect(ring.version).toBe(1);
    expect(ring.rotate()).toBe(2);
    expect(ring.derive(id)).not.toBe(first);
  });

  it('verifies a key back to its seat and rejects garbage, rotated keys, and another keyring', () => {
    const ring = new SeatKeyring();
    const key = ring.derive(id);
    expect(ring.verify(key)).toEqual(id);
    expect(ring.verify('ab'.repeat(32))).toBeNull();
    expect(ring.verify('not-a-key')).toBeNull();
    expect(ring.verify('')).toBeNull();
    const rotatedAway = key;
    ring.rotate();
    expect(ring.verify(rotatedAway)).toBeNull();
    const next = ring.derive(id);
    expect(ring.verify(next)).toEqual(id);
    expect(next).not.toBe(rotatedAway);

    const restarted = new SeatKeyring();
    expect(restarted.derive(id)).not.toBe(ring.derive(id));
    expect(restarted.verify(next)).toBeNull();
  });

  it('fingerprints with sha256 and never exposes the master', () => {
    const master = Buffer.from('0123456789abcdef0123456789abcdef');
    const ring = new SeatKeyring(master);
    const key = ring.derive(id);
    expect(ring.fingerprint(key)).toBe(createHash('sha256').update(key, 'utf8').digest('hex'));
    const dumped = JSON.stringify(ring) + inspect(ring) + inspect(ring, { showHidden: true, depth: 20 });
    expect(JSON.stringify(ring)).toBe(JSON.stringify({ version: 1 }));
    expect(dumped).not.toContain(master.toString('utf8'));
    expect(dumped).not.toContain(master.toString('hex'));
    expect(dumped).not.toContain(master.toString('base64'));
    expect(dumped).not.toContain(key);
  });
});