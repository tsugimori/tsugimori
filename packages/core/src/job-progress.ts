import type { Config } from '@tsugimori/config';
import type {
  JobRecord,
  OutboundMessage,
  PlatformAdapter,
} from '@tsugimori/plugin-sdk';
import type { TraceSpan } from '@tsugimori/storage';
import type { Tracer } from '@tsugimori/trace';

import { isFinalJobStatus, markdownPart } from '@tsugimori/plugin-sdk';

import type { Logger } from './hooks.ts';
import type { Outbound } from './outbound.ts';
import type { RunnerJobActivity } from './runner-protocol.ts';

import { describeError, recordError } from './errors.ts';
import { jobDuration, jobStallLimits, shortJobId } from './jobs.ts';
import { canShowProgress } from './send-tools.ts';
import { systemMessages } from './system-messages.ts';
import { TaskProgress } from './task-progress.ts';

/**
 * A runner job's state for people: the reason of a queued job and the resume
 * time of a job paused for a usage limit.
 */
export function runnerJobState(job: JobRecord, locale: Config['locale']) {
  const m = systemMessages(locale).jobs;
  const state = m.status[job.status];
  const reason = job.stateReason;
  if (job.status === 'queued' && reason)
    return `${state} (${
      m.reason[reason.code]?.(job.runnerId ?? '—', reason.detail ?? '') ??
      reason.code
    })`;
  if (job.status === 'waiting_quota' && reason?.detail) {
    const at = Number(reason.detail);
    if (Number.isFinite(at))
      return `${state} (${m.quotaUntil(
        new Date(at).toLocaleTimeString(locale, {
          hour: '2-digit',
          minute: '2-digit',
        }),
      )})`;
  }
  return state;
}

/** Label characters a runner job's progress header shows. */
const titleChars = 60;

/**
 * What a runner job's progress header names it by: its label, clipped, after
 * its ticket number unless the label already starts with it.
 */
export function progressTitle(job: Pick<JobRecord, 'label' | 'ticketId'>) {
  const label = job.label.replace(/\s+/gu, ' ').trim();
  const chars = [...label];
  const clipped =
    chars.length > titleChars
      ? `${chars.slice(0, titleChars - 1).join('')}…`
      : label;
  if (job.ticketId === null) return clipped;
  const ticket = `#${job.ticketId}`;
  const named =
    label.startsWith(ticket) && !/^\d/u.test(label.slice(ticket.length));
  return named ? clipped : `${ticket} ${clipped}`;
}

/** Characters of a running command a stalled job's status shows. */
const stallCommandChars = 60;

/**
 * The status segment of a running runner job without new output for
 * `jobStallLimits.showAfterMs`: the command that runs and for how long, else
 * how long the lead has been quiet; marked with ⚠ from `wakeAfterMs` on.
 */
export function stallSegment(
  activity: Omit<RunnerJobActivity, 'jobId'> | undefined,
  locale: Config['locale'],
) {
  if (!activity || activity.quietMs < jobStallLimits.showAfterMs) return;
  const m = systemMessages(locale).jobs;
  const minutes = (ms: number) => {
    const total = Math.floor(ms / 60_000);
    return m.minutes(Math.floor(total / 60), total % 60);
  };
  const { command } = activity;
  let text: string;
  if (command) {
    const line = command.text.trim().split('\n')[0]?.trim() ?? '';
    const chars = [...line];
    text = m.stallCommand(
      chars.length > stallCommandChars
        ? `${chars.slice(0, stallCommandChars).join('').trimEnd()}…`
        : line,
      minutes(command.runningMs),
    );
  } else text = m.stallQuiet(minutes(activity.quietMs));
  return activity.quietMs >= jobStallLimits.wakeAfterMs ? `⚠ ${text}` : text;
}

/** A background exec job's progress message changes at most this often. */
export const jobProgressIntervalMs = 60_000;

interface Dependencies {
  adapterSignal(adapter: PlatformAdapter): AbortSignal | undefined;
  /** Whether progress messages in the job's chat stay after it ends. */
  keep(job: JobRecord): boolean;
  locale(): Config['locale'];
  log: Logger;
  outbound: Outbound;
  redact(text: string): string;
  /** Where the job's chat receives messages, if it can show progress. */
  target(
    job: JobRecord,
  ):
    | { adapter: PlatformAdapter; address: Omit<OutboundMessage, 'text'> }
    | undefined;
  /** Records each send, edit, and deletion of a job's progress message. */
  trace?: Tracer;
}

/**
 * Shows a running background exec job in its chat: the job's label and
 * elapsed time, never its output. The message follows the chat's
 * `tasks.progress.keep` setting when the job ends.
 */
export class JobProgress {
  readonly #deps: Dependencies;

  constructor(deps: Dependencies) {
    this.#deps = deps;
  }

  /** Starts the message and returns the function that ends it. */
  start(job: JobRecord): () => Promise<void> {
    const target = this.#deps.target(job);
    if (!target || !canShowProgress(target.adapter)) return async () => {};
    const { adapter, address } = target;
    const stopped = new AbortController();
    const progress = new TaskProgress(
      this.#deps,
      adapter,
      address,
      job.taskId ?? `job:${job.id}`,
      stopped.signal,
      this.#deps.adapterSignal(adapter) ?? AbortSignal.abort(),
      () => {},
      this.#deps.keep(job),
      { kind: 'job', jobId: job.id },
    );
    const show = () => {
      const text = systemMessages(this.#deps.locale()).jobs.progress(
        this.#deps.redact(job.label),
        jobDuration(job),
      );
      void progress.update(text, stopped.signal).catch(() => {});
    };
    show();
    const timer = setInterval(show, jobProgressIntervalMs).unref();
    return async () => {
      clearInterval(timer);
      stopped.abort();
      await progress.close();
    };
  }
}

interface RunnerDependencies extends Dependencies {
  /** What the running job's lead is doing, from its runner (`Jobs.activity`). */
  activity(job: JobRecord): Omit<RunnerJobActivity, 'jobId'> | undefined;
  /** Whether the job's runner is connected. */
  connected(job: JobRecord): boolean;
  /** The current row, so the header shows the latest state. */
  get(id: string): JobRecord | undefined;
  /**
   * Adds a progress message ID to the job's `display`, or clears them with
   * `null`, so a later process can clean up the message.
   */
  remember(jobId: string, messageId: null | string): void;
}

interface Shown {
  progress: TaskProgress;
  stopped: AbortController;
  /** The latest progress line, shown under the header in `delete` mode. */
  text?: string;
  timer: NodeJS.Timeout;
}

/**
 * The progress message of a runner job: a header with the state, its reason
 * and the elapsed time, plus the job's progress lines. In `delete` mode the
 * header and the latest line are overwritten and the message is deleted at
 * the end; in `keep` mode lines and state changes are appended and the final
 * state stays. The elapsed time refreshes at most once a minute.
 *
 * A running job without new output shows what runs (`stallSegment`): after
 * the header in `delete` mode, refreshed with it, and in `keep` mode as the
 * progress note after the last line, which a new line removes and the kept
 * message does not show.
 */
export class RunnerJobProgress {
  readonly #deps: RunnerDependencies;
  readonly #shown = new Map<string, Shown>();

  constructor(deps: RunnerDependencies) {
    this.#deps = deps;
  }

  #header(job: JobRecord) {
    const m = systemMessages(this.#deps.locale()).jobs;
    const runner = job.runnerId ?? '—';
    let state = runnerJobState(job, this.#deps.locale());
    if (!isFinalJobStatus(job.status) && !this.#deps.connected(job))
      state = `${state} · ${m.offline}`;
    const header = m.progressHeader(
      shortJobId(job.id),
      progressTitle(job),
      runner,
      state,
      jobDuration(job),
    );
    const segment = this.#deps.keep(job) ? undefined : this.#segment(job);
    return segment ? `${header} · ${segment}` : header;
  }

  #segment(job: JobRecord) {
    return stallSegment(this.#deps.activity(job), this.#deps.locale());
  }

  /**
   * Shows the job's new activity. `keep` mode sets the note, which changes
   * only with an activity report (once a minute); `delete` mode waits for
   * the header's own refresh.
   */
  activity(job: JobRecord) {
    const shown = this.#shown.get(job.id);
    if (!shown || !this.#deps.keep(job)) return;
    const segment = this.#segment(job);
    shown.progress.note(segment && ` · ${segment}`);
  }

  /** Shows the job's current state, with a new progress line when given. */
  update(job: JobRecord, text?: string) {
    const current = this.#deps.get(job.id) ?? job;
    const shown = this.#shown.get(job.id) ?? this.#open(current);
    if (!shown) return;
    // The lead's progress line is Markdown.
    if (text !== undefined) shown.text = markdownPart(this.#deps.redact(text));
    const header = this.#header(current);
    const keep = this.#deps.keep(current);
    const line =
      keep && text !== undefined
        ? shown.text!
        : [header, ...(!keep && shown.text ? [shown.text] : [])].join('\n');
    void shown.progress.update(line, shown.stopped.signal).catch(() => {});
    if (isFinalJobStatus(current.status)) void this.#close(job.id);
  }

  #open(job: JobRecord): Shown | undefined {
    if (isFinalJobStatus(job.status)) {
      this.#cleanup(job);
      return;
    }
    const target = this.#deps.target(job);
    if (!target || !canShowProgress(target.adapter)) return;
    this.#cleanup(job);
    const { adapter, address } = target;
    const stopped = new AbortController();
    const progress = new TaskProgress(
      this.#deps,
      adapter,
      address,
      `job:${job.id}`,
      stopped.signal,
      this.#deps.adapterSignal(adapter) ?? AbortSignal.abort(),
      (_text, messageId) => this.#deps.remember(job.id, messageId),
      this.#deps.keep(job),
      { kind: 'job', jobId: job.id },
    );
    const shown: Shown = {
      progress,
      stopped,
      // The elapsed time in the header; `keep` mode appends nothing for it.
      timer: setInterval(() => {
        const current = this.#deps.get(job.id);
        if (!current || isFinalJobStatus(current.status))
          return void this.#close(job.id);
        if (!this.#deps.keep(current)) this.update(current);
      }, jobProgressIntervalMs).unref(),
    };
    this.#shown.set(job.id, shown);
    return shown;
  }

  /**
   * A message left by an earlier gateway process cannot be edited from here:
   * in `delete` mode it is deleted before a new one starts.
   */
  #cleanup(job: JobRecord) {
    const ids = job.display?.progressMessageIds ?? [];
    if (!ids.length || this.#deps.keep(job)) return;
    const target = this.#deps.target(job);
    const remove = target?.adapter.deleteMessage?.bind(target.adapter);
    if (!target || !remove) return;
    const { adapter, address } = target;
    this.#deps.remember(job.id, null);
    for (const messageId of ids) {
      const attrs: TraceSpan['attrs'] = {
        adapterId: adapter.id,
        chatId: address.chatId,
        jobId: job.id,
        kind: 'job',
        messageId,
        taskId: `job:${job.id}`,
      };
      const end = this.#deps.trace?.begin('outbound.progress_delete', attrs);
      void remove(
        { chatId: address.chatId, messageId, threadId: address.threadId },
        AbortSignal.timeout(10_000),
      )
        .then(
          () => end?.(),
          (error: unknown) => {
            recordError(attrs, error, this.#deps.redact);
            end?.('error');
            throw error;
          },
        )
        .catch((error: unknown) =>
          this.#deps.log({
            level: 'warn',
            event: 'outbound.progress_delete_failed',
            jobId: job.id,
            adapterId: adapter.id,
            error: describeError(error, this.#deps.redact),
          }),
        );
    }
  }

  async #close(id: string) {
    const shown = this.#shown.get(id);
    if (!shown) return;
    this.#shown.delete(id);
    clearInterval(shown.timer);
    shown.stopped.abort();
    await shown.progress.close();
  }

  async close() {
    await Promise.all([...this.#shown.keys()].map((id) => this.#close(id)));
  }
}
