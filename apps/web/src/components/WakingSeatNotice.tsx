import { useLocale } from '../i18n/LocaleProvider.js';
import type { WakingSeat } from '../lib/wakingSeats.js';

/** Status line only. Never inserted into the message list. */
export function WakingSeatNotice({ seats, compact = false }: { seats: readonly WakingSeat[]; compact?: boolean }) {
  const { t } = useLocale();
  if (!seats.length) return null;
  return (
    <div data-waking-seats="" className={compact ? 'mt-0.5' : 'mx-auto flex max-w-lg flex-col gap-1 px-2'}>
      {seats.map(seat => (
        <p
          key={seat.seatId}
          role="status"
          data-waking-seat={seat.name}
          className={compact
            ? 'truncate text-[11px] font-medium text-amber-700'
            : 'text-center text-[12px] font-medium text-amber-700'}
        >
          {t('room.seatWaking', { name: seat.name })}
        </p>
      ))}
    </div>
  );
}
