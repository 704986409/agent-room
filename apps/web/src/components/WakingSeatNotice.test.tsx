import { create, type ReactTestRenderer } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import { translate } from '../i18n/messages.js';
import { parseWakingSeats, wakingSeatFor, type WakingSeat } from '../lib/wakingSeats.js';
import { WakingSeatNotice } from './WakingSeatNotice.js';

vi.mock('../i18n/LocaleProvider.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../i18n/LocaleProvider.js')>();
  const { translate: translateMessage } = await import('../i18n/messages.js');
  return {
    ...actual,
    useLocale: () => ({
      locale: 'zh-CN' as const,
      setLocale: () => {},
      t: (key: Parameters<typeof translateMessage>[1], values?: Parameters<typeof translateMessage>[2]) => translateMessage('zh-CN', key, values),
      formatDateTime: (value: number | Date) => new Date(value).toLocaleString('zh-CN'),
      formatTime: (value: number | Date) => new Date(value).toLocaleTimeString('zh-CN'),
      formatNumber: (value: number) => new Intl.NumberFormat('zh-CN').format(value),
    }),
  };
});

const seat: WakingSeat = { name: '开发工程师', seatId: 'st_a', startedAt: 1_000 };

describe('WakingSeatNotice', () => {
  it('renders the working status beside a seat and stays out of the message stream', () => {
    let renderer: ReactTestRenderer;
    renderer = create(<WakingSeatNotice seats={[seat]} />);
    expect(renderer.root.findByProps({ role: 'status' }).children.join('')).toBe('开发工程师 已唤醒·处理中…');
    expect(renderer.root.findAllByType('article')).toHaveLength(0);
    renderer = create(<WakingSeatNotice seats={[]} />);
    expect(renderer.root.findAllByProps({ role: 'status' })).toHaveLength(0);
  });

  it('has the same sentence in English', () => {
    expect(translate('en', 'room.seatWaking', { name: 'Codex' })).toBe('Codex is awake · working…');
    expect(translate('zh-CN', 'room.seatWaking', { name: 'Codex' })).toBe('Codex 已唤醒·处理中…');
  });
});

describe('parseWakingSeats', () => {
  it('reads an object or a flat hash and drops expired rows', () => {
    const now = 200_000;
    const freshSeat = { ...seat, startedAt: 199_000 };
    const fresh = JSON.stringify(freshSeat);
    const stale = JSON.stringify({ ...seat, seatId: 'st_old', startedAt: 1 });
    expect(parseWakingSeats({ st_a: fresh, st_old: stale }, now)).toEqual([freshSeat]);
    expect(parseWakingSeats(['st_a', fresh], now)).toEqual([freshSeat]);
    expect(wakingSeatFor({ name: 'other', seatId: 'st_a' }, [freshSeat])?.name).toBe('开发工程师');
    expect(wakingSeatFor({ name: '开发工程师' }, [freshSeat])?.seatId).toBe('st_a');
  });
});
