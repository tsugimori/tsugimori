import type { Config } from '@tsugimori/config';
import type {
  JobRecord,
  OutboundMessage,
  PlatformAdapter,
} from '@tsugimori/plugin-sdk';

import type { Logger } from './hooks.ts';
import type { Outbound } from './outbound.ts';

import { jobDuration } from './jobs.ts';
import { canShowProgress } from './send-tools.ts';
import { systemMessages } from './system-messages.ts';
import { TaskProgress } from './task-progress.ts';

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
