import type { Locale } from './i18n.ts';

const zoneNames: Record<string, Record<Locale, string>> = {
  'Asia/Taipei': { en: 'Taipei', 'zh-TW': '台北' },
  'Asia/Tokyo': { en: 'Tokyo', 'zh-TW': '東京' },
  'Asia/Hong_Kong': { en: 'Hong Kong', 'zh-TW': '香港' },
  'Asia/Shanghai': { en: 'Shanghai', 'zh-TW': '上海' },
  UTC: { en: 'UTC', 'zh-TW': 'UTC' },
};

/** A short name for the workspace time zone, such as 台北 for Asia/Taipei. */
export function zoneName(timeZone: string, locale: Locale) {
  const known = zoneNames[timeZone]?.[locale];
  if (known) return known;
  const city = timeZone.split('/').at(-1);
  return city ? city.replaceAll('_', ' ') : timeZone;
}

/** HH:mm in the workspace time zone. */
export function clock(at: number, timeZone: string) {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(at);
}

/** A date and time in the workspace time zone, such as 2026-12-10 08:05. */
export function dateTime(at: number, timeZone: string, now?: number) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(at)
      .map(({ type, value }) => [type, value]),
  );
  const time = `${parts.hour}:${parts.minute}`;
  const sameYear =
    now !== undefined &&
    new Intl.DateTimeFormat('en', { timeZone, year: 'numeric' }).format(at) ===
      new Intl.DateTimeFormat('en', { timeZone, year: 'numeric' }).format(now);
  return sameYear
    ? `${parts.month}-${parts.day} ${time}`
    : `${parts.year}-${parts.month}-${parts.day} ${time}`;
}

/** A date and time such as 12/10 14:44 in the workspace time zone. */
export function monthDay(at: number, timeZone: string) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', {
      timeZone,
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(at)
      .map(({ type, value }) => [type, value]),
  );
  return `${parts.month}/${parts.day} ${parts.hour}:${parts.minute}`;
}

/** Whether two times fall on the same day in the workspace time zone. */
export function sameDay(a: number, b: number, timeZone: string) {
  const day = new Intl.DateTimeFormat('en-CA', { timeZone });
  return day.format(a) === day.format(b);
}

/** HH:mm for today, else 12/09 02:31. */
export function shortTime(at: number, timeZone: string, now: number) {
  return sameDay(at, now, timeZone)
    ? clock(at, timeZone)
    : monthDay(at, timeZone);
}

/** Whole minutes, hours and days in a span of milliseconds. */
export function span(ms: number) {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  return {
    days: Math.floor(minutes / 1440),
    hours: Math.floor((minutes % 1440) / 60),
    minutes: minutes % 60,
    totalMinutes: minutes,
  };
}

/** A compact duration such as `2h 05m`, `3d 4h` or `12m`. */
export function duration(ms: number, locale: Locale) {
  const { days, hours, minutes } = span(ms);
  const zh = locale === 'zh-TW';
  if (days) return zh ? `${days} 天 ${hours} 時` : `${days}d ${hours}h`;
  if (hours) return zh ? `${hours} 時 ${minutes} 分` : `${hours}h ${minutes}m`;
  return zh ? `${minutes} 分` : `${minutes}m`;
}

/** How long ago, such as `5 分鐘前` or `just now`. */
export function ago(at: number, now: number, locale: Locale) {
  const ms = now - at;
  const zh = locale === 'zh-TW';
  if (ms < 60_000) return zh ? '剛剛' : 'just now';
  return zh ? `${duration(ms, locale)}前` : `${duration(ms, locale)} ago`;
}
