import type { ChatRef, TriggerReason } from '@tsugimori/plugin-sdk';

import type { Locale } from './i18n.ts';
import type { Tone } from './status.ts';

const numbers = new Intl.NumberFormat('en-US');

/** A count with thousands separators, such as 5,330. */
export function number(value: number) {
  return numbers.format(value);
}

/** A token count such as 41.2k. */
export function kilo(value: number) {
  return value >= 1000 ? (value / 1000).toFixed(1) + 'k' : String(value);
}

/** A size such as 6.8 GB. */
export function bytes(value: number) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const unit = Math.min(
    units.length - 1,
    Math.floor(Math.log2(Math.max(1, value)) / 10),
  );
  const scaled = value / 1024 ** unit;
  return (
    (unit ? scaled.toFixed(1) : String(Math.round(scaled))) + ' ' + units[unit]
  );
}

/** A short duration: `840 ms`, `12.4 秒`, `38 秒` or `2 分 05 秒`. */
export function seconds(ms: number, locale: Locale) {
  const zh = locale === 'zh-TW';
  const safe = Math.max(0, ms);
  if (safe < 1000) return `${Math.round(safe)} ms`;
  if (safe < 60_000) {
    const value = (safe / 1000).toFixed(1).replace(/\.0$/, '');
    return zh ? `${value} 秒` : `${value} s`;
  }
  const total = Math.round(safe / 1000);
  const rest = String(total % 60).padStart(2, '0');
  return zh
    ? `${Math.floor(total / 60)} 分 ${rest} 秒`
    : `${Math.floor(total / 60)}m ${rest}s`;
}

function parts(at: number, timeZone: string) {
  return Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(at)
      .map(({ type, value }) => [type, value]),
  ) as Record<string, string>;
}

/** HH:mm:ss in the workspace time zone. */
export function clockSeconds(at: number, timeZone: string) {
  const p = parts(at, timeZone);
  return `${p.hour}:${p.minute}:${p.second}`;
}

/** MM/DD in the workspace time zone. */
export function monthDay(at: number, timeZone: string) {
  const p = parts(at, timeZone);
  return `${p.month}/${p.day}`;
}

/** YYYY-MM-DD in the workspace time zone, for comparing days. */
export function dayKey(at: number, timeZone: string) {
  const p = parts(at, timeZone);
  return `${p.year}-${p.month}-${p.day}`;
}

/** MM/DD HH:mm:ss in the workspace time zone. */
export function stamp(at: number, timeZone: string) {
  return `${monthDay(at, timeZone)} ${clockSeconds(at, timeZone)}`;
}

/** A platform kind's display name, such as LINE for `line`. */
export function platformName(kind: string) {
  const names: Record<string, string> = {
    telegram: 'Telegram',
    line: 'LINE',
    'teams-personal': 'Teams',
    discord: 'Discord',
  };
  return names[kind] ?? kind;
}

/** The adapter ID of ticket work chats, `workAdapterId` in `@tsugimori/storage`. */
const workAdapterId = '~work';

/**
 * A chat's console page. A ticket work chat, whose chat ID is the ticket
 * number, opens its ticket instead, since the chats page lists only platform chats.
 */
export function chatPath({ adapterId, chatId }: ChatRef) {
  if (adapterId === workAdapterId)
    return `/develop/${encodeURIComponent(chatId)}`;
  return `/chats/${encodeURIComponent(adapterId)}/${encodeURIComponent(chatId)}`;
}

export function taskPath(id: string) {
  return '/task/' + encodeURIComponent(id);
}

/** A chat's key in the task API, `["adapter","chat"]`. */
export function chatKey({ adapterId, chatId }: ChatRef) {
  return JSON.stringify([adapterId, chatId]);
}

/** Task statuses in the order of the status filter. */
export const taskStatuses = [
  'queued',
  'running',
  'sending',
  'completed',
  'sent',
  'failed',
  'delivery-unknown',
  'cancelled',
] as const;

export function taskTone(status: string, silent = false): Tone {
  if (silent) return 'wait';
  switch (status) {
    case 'running':
    case 'sending':
      return 'run';
    case 'completed':
    case 'sent':
      return 'ok';
    case 'failed':
      return 'bad';
    case 'delivery-unknown':
      return 'warn';
    default:
      return 'neutral';
  }
}

/** Trigger reasons in the order the gateway lists them. */
export const triggerReasons: readonly TriggerReason[] = [
  'dm-owner',
  'mention',
  'reply-to-bot',
  'always',
  'off',
  'command',
  'scheduled',
  'job',
  'update',
  'condition',
  'not-addressed',
  'not-allowlisted',
  'addressed-to-other',
  'forwarded',
  'deleted',
  'duplicate',
  'stopping',
  'platform-removing',
  'route-removing',
];
