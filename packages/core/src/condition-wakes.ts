import type { ChatRef, JobRecord } from '@tsugimori/plugin-sdk';
import type { Scheduler } from '@tsugimori/scheduler';
import type {
  ScheduleCondition,
  ScheduleConditionFiring,
  ScheduleRecord,
  ScheduleRun,
  Store,
} from '@tsugimori/storage';

import { repeatsCondition, scheduleRef } from '@tsugimori/scheduler';

import { jobStallLimits } from './jobs.ts';

export const conditionLimits = {
  /** How long a startup wake-up waits for the result of the update that restarted the gateway. */
  startupUpdateWaitMs: 3 * 60_000,
};

/** A condition wake-up whose to-do goes out inside another wake-up turn. */
export interface MergedCondition {
  firing: ScheduleConditionFiring;
  schedule: ScheduleRecord;
}

type Event = ScheduleCondition['event'];

function conditionSentence(condition: ScheduleCondition) {
  switch (condition.event) {
    case 'startup':
      return 'The gateway has started';
    case 'job_ended':
      return `Job ${condition.jobId} has ended`;
    case 'job_question':
      return `Job ${condition.jobId} has asked a question`;
    case 'job_stalled':
      return `Job ${condition.jobId} has had no output from its lead for ${jobStallLimits.wakeAfterMs / 60_000} minutes`;
    case 'job_no_progress':
      return `Job ${condition.jobId} has had no new output from its lead or its subagents for ${condition.minutes} minutes`;
    case 'job_quota_resumed':
      return `Job ${condition.jobId} has resumed after its usage limit`;
  }
}

/**
 * The wake-up text of a condition: what held, the job's facts for a job
 * condition, and the to-do the agent left when it set the wake-up.
 */
export function conditionWakeText(
  schedule: ScheduleRecord,
  firing: ScheduleConditionFiring,
) {
  const { action, trigger } = schedule;
  if (trigger.kind !== 'condition' || action.kind !== 'agent') return '';
  const { condition } = trigger;
  const job =
    condition.event === 'startup'
      ? []
      : [
          `Job ${condition.jobId}: status=${firing.jobStatus ?? 'unknown'}, last progress ${
            firing.lastProgressAt
              ? new Date(firing.lastProgressAt).toISOString()
              : 'none reported'
          }.`,
        ];
  return [
    `[Condition wake-up #${scheduleRef(schedule.id)}] ${conditionSentence(condition)} (${new Date(firing.at).toISOString()}).`,
    ...job,
    'You set this wake-up with this to-do; do it now:',
    action.prompt,
    repeatsCondition(condition)
      ? 'This wake-up comes again on the next occurrence until the job ends.'
      : 'This wake-up has ended and does not come again.',
  ].join('\n');
}

interface Dependencies {
  log(entry: Record<string, unknown>): void;
  now(): number;
  /** Whether two conversations are the same chat. */
  sameChat(a: ChatRef, b: ChatRef): boolean;
  scheduler: Pick<
    Scheduler,
    'conditions' | 'fireCondition' | 'settleCondition'
  >;
  store: Store;
}

/**
 * Finds the condition wake-ups an event fires. Those in the chat that another
 * wake-up turn for the same event already reaches go into that turn; the
 * others become due as their own turns.
 */
export class ConditionWakes {
  readonly #deps: Dependencies;
  /** Startup wake-ups waiting for the result of the update that restarted the gateway. */
  #held: MergedCondition[] = [];
  #heldTimer?: NodeJS.Timeout;

  constructor(deps: Dependencies) {
    this.#deps = deps;
  }

  /**
   * Fires the condition wake-ups of an event. With `into`, the ones in that
   * chat are returned to go into its wake-up turn instead. `holds` picks the
   * conditions the occurrence meets, such as a long enough quiet time.
   */
  fire(
    event: Event,
    key: string,
    {
      holds,
      into,
      job,
    }: {
      holds?: (condition: ScheduleCondition) => boolean;
      into?: ChatRef;
      job?: JobRecord;
    } = {},
  ): MergedCondition[] {
    const { scheduler } = this.#deps;
    const merged: MergedCondition[] = [];
    for (const schedule of scheduler.conditions(event, job?.id, key, holds)) {
      const firing = this.#firing(key, job);
      if (into && this.#deps.sameChat(schedule, into))
        merged.push({ schedule, firing });
      else scheduler.fireCondition(schedule, firing);
    }
    return merged;
  }

  /** The text that goes into the other wake-up turn. */
  text(merged: readonly MergedCondition[]) {
    return merged
      .map(({ schedule, firing }) => conditionWakeText(schedule, firing))
      .filter(Boolean)
      .map((text) => '\n\n' + text)
      .join('');
  }

  /**
   * Records how the wake-up turn that carried merged to-dos went: a turn that
   * started ends them; one that was skipped fires them as their own turns. A
   * deferred one keeps them for its next try.
   */
  settle(
    merged: readonly MergedCondition[],
    outcome: 'deferred' | 'dispatched' | 'failed' | 'skipped',
  ) {
    const { scheduler } = this.#deps;
    if (outcome === 'deferred') return;
    for (const { schedule, firing } of merged) {
      const status: ScheduleRun['status'] = 'sent';
      if (outcome === 'dispatched')
        scheduler.settleCondition(schedule, firing, status);
      else scheduler.fireCondition(schedule, firing);
    }
  }

  /**
   * Fires the startup wake-ups once the gateway runs. A chat that waits for
   * the result of an approved update holds its wake-up until that result
   * reaches it (`takeHeld`) or `conditionLimits.startupUpdateWaitMs` passes.
   */
  startup(startedAt: number, waitingChats: readonly ChatRef[]) {
    const key = `startup:${startedAt}`;
    const { scheduler } = this.#deps;
    for (const schedule of scheduler.conditions('startup', undefined, key)) {
      const firing = this.#firing(key);
      if (waitingChats.some((chat) => this.#deps.sameChat(schedule, chat)))
        this.#held.push({ schedule, firing });
      else scheduler.fireCondition(schedule, firing);
    }
    if (!this.#held.length) return;
    this.#deps.log({
      level: 'info',
      event: 'condition.startup_held',
      schedules: this.#held.map(({ schedule }) => schedule.id),
    });
    this.#heldTimer = setTimeout(
      () => this.releaseHeld(),
      conditionLimits.startupUpdateWaitMs,
    ).unref();
  }

  /** The held startup wake-ups of a chat that an update result now reaches. */
  takeHeld(chat: ChatRef) {
    const taken = this.#held.filter(({ schedule }) =>
      this.#deps.sameChat(schedule, chat),
    );
    this.#held = this.#held.filter((entry) => !taken.includes(entry));
    return taken.map(({ schedule, firing }) => ({
      schedule: this.#deps.store.getSchedule(schedule.id) ?? schedule,
      firing,
    }));
  }

  /** Gives back held wake-ups whose update result was deferred. */
  hold(merged: readonly MergedCondition[]) {
    if (this.#heldTimer) this.#held.push(...merged);
    else this.settle(merged, 'skipped');
  }

  /** Fires the startup wake-ups still held, as their own turns. */
  releaseHeld() {
    clearTimeout(this.#heldTimer);
    this.#heldTimer = undefined;
    const held = this.#held;
    this.#held = [];
    this.settle(
      held.map(({ schedule, firing }) => ({
        schedule: this.#deps.store.getSchedule(schedule.id) ?? schedule,
        firing,
      })),
      'skipped',
    );
  }

  stop() {
    clearTimeout(this.#heldTimer);
  }

  #firing(key: string, job?: JobRecord): ScheduleConditionFiring {
    const at = this.#deps.now();
    if (!job) return { at, key };
    const [last] = this.#deps.store.jobEvents(job.id, {
      kinds: ['progress'],
      limit: 1,
    });
    return {
      at,
      key,
      jobStatus: job.status,
      lastProgressAt: last?.at ?? null,
    };
  }
}
