import type {
  DevelopJobFilter,
  DevelopJobRange,
  JobStatus,
} from '@tsugimori/plugin-sdk';

import { developJobRanges } from '@tsugimori/plugin-sdk';

const statuses = new Set<string>([
  'queued',
  'running',
  'waiting_input',
  'waiting_quota',
  'interrupted',
  'done',
  'failed',
  'cancelled',
  'timed_out',
  'failures',
] satisfies (JobStatus | 'failures')[]);

const known = new Set(['status', 'runner', 'ticket', 'project', 'q', 'range']);

/**
 * Parses the job list query: `status`, `runner`, `ticket` (an ID or `none`),
 * `project`, `q` (up to 200 characters) and `range` (`1d`, `7d` by default,
 * `30d` or `all`). Returns undefined for an unknown parameter or value.
 */
export function jobFilter(
  query: URLSearchParams,
): DevelopJobFilter | undefined {
  for (const key of query.keys()) if (!known.has(key)) return;
  const value = (key: string) => {
    const all = query.getAll(key);
    if (all.length > 1) throw new Error(key);
    return all[0] === undefined || all[0] === '' ? undefined : all[0];
  };
  try {
    const status = value('status');
    const range = value('range') ?? '7d';
    const ticket = value('ticket');
    const q = value('q');
    const runner = value('runner');
    const project = value('project');
    if (status !== undefined && !statuses.has(status)) return;
    if (!(developJobRanges as readonly string[]).includes(range)) return;
    if (
      ticket !== undefined &&
      ticket !== 'none' &&
      !/^[1-9]\d{0,15}$/.test(ticket)
    )
      return;
    if (q !== undefined && q.length > 200) return;
    if (
      [runner, project].some((text) => text !== undefined && text.length > 200)
    )
      return;
    return {
      range: range as DevelopJobRange,
      ...(status !== undefined && {
        status: status as DevelopJobFilter['status'],
      }),
      ...(runner !== undefined && { runner }),
      ...(project !== undefined && { project }),
      ...(q !== undefined && { q }),
      ...(ticket !== undefined && {
        ticket: ticket === 'none' ? 'none' : Number(ticket),
      }),
    };
  } catch {
    return;
  }
}
