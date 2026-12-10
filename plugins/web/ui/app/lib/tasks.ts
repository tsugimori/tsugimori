import type { AdminTaskSummary } from '@tsugimori/plugin-sdk';

import { kilo, number } from './format.ts';

/** Filters of the task list as they appear in the page URL. */
export interface TaskFilters {
  agent: string;
  chat: string;
  from: string;
  platform: string;
  q: string;
  status: string;
  to: string;
}

export const filterKeys = [
  'q',
  'status',
  'agent',
  'platform',
  'chat',
  'from',
  'to',
] as const satisfies readonly (keyof TaskFilters)[];

export function blankFilters(): TaskFilters {
  return {
    agent: '',
    chat: '',
    from: '',
    platform: '',
    q: '',
    status: '',
    to: '',
  };
}

/** How many filters are set; a date range counts once. */
export function filterCount(filters: TaskFilters) {
  return (
    Number(!!filters.q) +
    Number(!!filters.status) +
    Number(!!filters.agent) +
    Number(!!filters.platform) +
    Number(!!filters.chat) +
    Number(!!(filters.from || filters.to))
  );
}

/** The UTC offset of a time zone on a day, such as `+08:00`. */
export function zoneOffset(day: string, timeZone: string) {
  const name = new Intl.DateTimeFormat('en-US', {
    timeZone,
    timeZoneName: 'longOffset',
  })
    .formatToParts(Date.parse(day + 'T12:00:00Z'))
    .find(({ type }) => type === 'timeZoneName')?.value;
  const offset = name?.replace('GMT', '') ?? '';
  return offset || '+00:00';
}

function nextDay(day: string) {
  return new Date(Date.parse(day + 'T00:00:00Z') + 86_400_000)
    .toISOString()
    .slice(0, 10);
}

/**
 * The task API query for filters: dates are whole days in the workspace time
 * zone, the end day included.
 */
export function taskQuery(
  filters: TaskFilters,
  sort: string,
  timeZone: string,
  cursor?: string | null,
) {
  const params = new URLSearchParams();
  if (filters.q) params.set('q', filters.q);
  if (filters.status) params.set('status', filters.status);
  if (filters.agent) params.set('agent', filters.agent);
  if (filters.platform) params.set('platform', filters.platform);
  if (filters.chat) params.set('chat', filters.chat);
  if (filters.from)
    params.set(
      'since',
      `${filters.from}T00:00:00${zoneOffset(filters.from, timeZone)}`,
    );
  if (filters.to) {
    const day = nextDay(filters.to);
    params.set('before', `${day}T00:00:00${zoneOffset(day, timeZone)}`);
  }
  params.set('sort', sort);
  params.set('limit', '25');
  if (cursor) params.set('cursor', cursor);
  return '/api/tasks?' + params;
}

/** Cached share of the input tokens, as a whole percentage. */
export function cacheHit({
  cachedInputTokens,
  inputTokens,
}: {
  cachedInputTokens?: number | null;
  inputTokens?: number | null;
}) {
  return inputTokens && cachedInputTokens != null
    ? Math.round((cachedInputTokens * 100) / inputTokens)
    : undefined;
}

/** Input and output tokens such as `41.2k / 2.1k`, or undefined without usage. */
export function tokenPair(
  task: Pick<AdminTaskSummary, 'inputTokens' | 'outputTokens'>,
) {
  return task.inputTokens
    ? `${kilo(task.inputTokens)} / ${kilo(task.outputTokens ?? 0)}`
    : undefined;
}

export function fullTokens(
  task: Pick<
    AdminTaskSummary,
    'cachedInputTokens' | 'cacheWriteTokens' | 'inputTokens' | 'outputTokens'
  >,
) {
  const value = (n: number | null) => (n === null ? '—' : number(n));
  return {
    input: value(task.inputTokens),
    output: value(task.outputTokens),
    cached: value(task.cachedInputTokens),
    written: value(task.cacheWriteTokens),
  };
}
