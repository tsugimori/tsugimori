import type { DevelopJob, JobStatus } from '@tsugimori/plugin-sdk';

import type { Locale, Messages } from './i18n.ts';
import type { Tone } from './status.ts';

import { duration, shortTime } from './time.ts';

const hour = 3_600_000;

/**
 * Tones of the job and runner pages (#103 design): queued and cancelled are
 * neutral, waiting for you is the wait tone. The development pages keep
 * `jobTone`.
 */
export function runnerJobTone(status: JobStatus): Tone {
  switch (status) {
    case 'running':
      return 'run';
    case 'waiting_input':
      return 'wait';
    case 'waiting_quota':
      return 'warn';
    case 'done':
      return 'ok';
    case 'failed':
    case 'timed_out':
    case 'interrupted':
      return 'bad';
    default:
      return 'neutral';
  }
}

/** A time limit such as `6 小時`, or a duration when it is not whole hours. */
export function limitText(ms: number, locale: Locale) {
  if (ms % hour) return duration(ms, locale);
  const hours = ms / hour;
  return locale === 'zh-TW' ? `${hours} 小時` : `${hours}h`;
}

/** The first line of a question, short enough for a list. */
export function questionLine(text: string, max = 60) {
  const line = (text.split('\n').find((part) => part.trim()) ?? '')
    .replaceAll('`', '')
    .trim();
  return line.length > max ? line.slice(0, max - 1) + '…' : line;
}

/**
 * Why a job is in its state, for lists and the job page: what the lead asks,
 * why it is queued or paused, or why it ended. Empty when there is nothing
 * to add.
 */
export function jobReason(
  job: DevelopJob,
  m: Messages,
  zone: string,
  now: number,
  locale: Locale,
) {
  const r = m.jobs.reason;
  const code = job.stateReason;
  switch (job.status) {
    case 'waiting_input':
      return job.question
        ? m.jobs.waitingOn(questionLine(job.question.text, 40))
        : '';
    case 'failed':
      return job.error ?? '';
    case 'interrupted':
      return code ? (r.interrupted[code] ?? code) : '';
    case 'timed_out':
      return r.timeout(limitText(job.timeoutMs, locale));
    case 'cancelled':
      return code ? r.cancelled(code) : '';
    case 'waiting_quota':
      return r.quota(
        job.quotaResetAt === null ? '' : shortTime(job.quotaResetAt, zone, now),
      );
    case 'queued':
      switch (code) {
        case null:
          return '';
        case 'runner_busy':
          return r.runner_busy(
            job.slots ? `${job.slots.used}/${job.slots.max}` : '',
          );
        case 'runner_offline':
        case 'updating':
        case 'resources':
        case 'agent_login':
          return r[code];
        default:
          return r.other(code);
      }
    default:
      return '';
  }
}
