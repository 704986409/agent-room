/**
 * In-process wake signal, keyed by deviceId.
 *
 * The VPS hosts one app process: `generateForCommittedMessage` and
 * `WakeService.poll` share this module, so a committed @ ends a held poll
 * immediately. Vercel and any other multi-process deploy do not share this
 * memory. Those waiters just hit `timeoutMs` and `poll` runs `pollOnce` again
 * (the existing 1s fallback). No WebSocket and no Redis pub/sub.
 *
 * The generation counter is kept after the last waiter leaves. `poll` records
 * it before `pollOnce`, then waits; a notify in that gap must still be visible
 * or the wait would sleep through a message that already landed. Deleting the
 * counter when the waiter set is empty collapses that gap back to 0 and drops
 * the signal when both sides read 0. Idle entries are capped (LRU, skip ids
 * that still have waiters) so the map cannot grow without bound. The waiter
 * map itself is removed as soon as it is empty.
 */

const MAX_TRACKED_DEVICES = 4096;

const generations = new Map<string, number>();
const waiters = new Map<string, Set<Waiter>>();

interface Waiter {
  settled: boolean;
  timer?: ReturnType<typeof setTimeout>;
  resolve: (notified: boolean) => void;
}

function remember(deviceId: string, generation: number): void {
  generations.delete(deviceId);
  generations.set(deviceId, generation);
  while (generations.size > MAX_TRACKED_DEVICES) {
    let dropped = false;
    for (const id of generations.keys()) {
      if (id === deviceId) continue;
      const pending = waiters.get(id);
      if (pending && pending.size > 0) continue;
      generations.delete(id);
      dropped = true;
      break;
    }
    if (!dropped) break;
  }
}

export function wakeGeneration(deviceId: string): number {
  return generations.get(deviceId) ?? 0;
}

/** Test helper. Total waiters when deviceId is omitted. */
export function wakeWaiterCount(deviceId?: string): number {
  if (deviceId !== undefined) return waiters.get(deviceId)?.size ?? 0;
  let total = 0;
  for (const set of waiters.values()) total += set.size;
  return total;
}

export function notifyWakeDevice(deviceId: string): void {
  if (!deviceId) return;
  try {
    remember(deviceId, (generations.get(deviceId) ?? 0) + 1);
    const pending = waiters.get(deviceId);
    if (!pending || pending.size === 0) return;
    for (const waiter of [...pending]) waiter.resolve(true);
  } catch {
    // Best-effort. A throw here must not fail the message write.
  }
}

export function waitForWakeNotify(deviceId: string, sinceGeneration: number, timeoutMs: number): Promise<boolean> {
  if (wakeGeneration(deviceId) !== sinceGeneration) return Promise.resolve(true);
  const ms = Number.isFinite(timeoutMs) ? Math.max(0, timeoutMs) : 0;
  if (ms === 0) return Promise.resolve(false);

  return new Promise(resolve => {
    const waiter: Waiter = { settled: false, resolve: () => {} };
    const finish = (notified: boolean) => {
      if (waiter.settled) return;
      waiter.settled = true;
      if (waiter.timer) clearTimeout(waiter.timer);
      const set = waiters.get(deviceId);
      if (set) {
        set.delete(waiter);
        if (set.size === 0) waiters.delete(deviceId);
      }
      resolve(notified);
    };
    waiter.resolve = finish;
    let set = waiters.get(deviceId);
    if (!set) {
      set = new Set();
      waiters.set(deviceId, set);
    }
    set.add(waiter);
    // Assign before the recheck so a notify that lands in between still clears
    // this timer. If the notify already ran, `settled` is set and we drop it.
    // unref: a held poll must not keep the process alive by itself. DOM's
    // setTimeout returns a number, so the Node method is optional.
    const timer = setTimeout(() => finish(false), ms);
    waiter.timer = timer;
    (timer as { unref?: () => void }).unref?.();
    if (waiter.settled) clearTimeout(timer);
    else if (wakeGeneration(deviceId) !== sinceGeneration) finish(true);
  });
}

/** Drops counters and waiters. In-flight waits resolve false. */
export function resetWakeNotifyForTests(): void {
  generations.clear();
  const pending = [...waiters.values()].flatMap(set => [...set]);
  waiters.clear();
  for (const waiter of pending) waiter.resolve(false);
}
