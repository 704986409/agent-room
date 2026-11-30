import { redactSecretText } from '@agent-room/shared';

/** First-pass cleaning for @ text copied into a wake claim. The daemon repeats the same rules. */
export const WAKE_TRIGGER_TEXT_MAX = 300;
export const WAKE_TRIGGER_NAME_MAX = 40;
export const WAKE_TRIGGER_LIMIT = 3;

export interface WakeTrigger {
  index: number;
  name: string;
  text: string;
}

export function sanitizeWakeSnippet(value: unknown, maxChars: number, ellipsis: boolean): string {
  let text = redactSecretText(value);
  text = text.replace(/[\r\n\t\f\v\u0085\u2028\u2029]/g, ' ');
  text = text.replace(/[\u0000-\u001F\u007F\u0080-\u009F]/g, '');
  text = text.replace(/ {2,}/g, ' ').trim();
  if (text.length <= maxChars) return text;
  return ellipsis ? `${text.slice(0, maxChars)}…` : text.slice(0, maxChars);
}

export function wakeTriggersFromSnapshot(
  events: readonly { sourceMessageIndex?: number }[],
  snapshot: { oldestRetained: number; messages: readonly { index: number; message: { name?: string; text?: string } }[] },
): WakeTrigger[] {
  const ranked = [...events]
    .filter((event): event is { sourceMessageIndex: number } =>
      typeof event.sourceMessageIndex === 'number' && event.sourceMessageIndex >= snapshot.oldestRetained)
    .sort((a, b) => a.sourceMessageIndex - b.sourceMessageIndex);
  const out: WakeTrigger[] = [];
  const seen = new Set<number>();
  for (const event of ranked) {
    if (out.length >= WAKE_TRIGGER_LIMIT) break;
    if (seen.has(event.sourceMessageIndex)) continue;
    seen.add(event.sourceMessageIndex);
    const found = snapshot.messages.find(item => item.index === event.sourceMessageIndex);
    if (!found) continue;
    const text = sanitizeWakeSnippet(found.message.text, WAKE_TRIGGER_TEXT_MAX, true);
    if (!text) continue;
    const name = sanitizeWakeSnippet(found.message.name, WAKE_TRIGGER_NAME_MAX, false) || '…';
    out.push({ index: event.sourceMessageIndex, name, text });
  }
  return out;
}
