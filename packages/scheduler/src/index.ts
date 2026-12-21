import type {
  ChatRef,
  MentionSyntax,
  PrincipalRef,
  ScheduleApproval,
  ScheduleApprovalReason,
  ScheduleApprovalRequest,
  ToolContext,
  ToolDefinition,
} from '@tsugimori/plugin-sdk';
import type {
  ScheduleAction,
  ScheduleChange,
  ScheduleCondition,
  ScheduleConditionFiring,
  ScheduleRecord,
  ScheduleRun,
  ScheduleTrigger,
  Store,
} from '@tsugimori/storage';

import {
  containsMention,
  pendingApprovalResult,
  textMentionMatches,
  ToolFailure,
} from '@tsugimori/plugin-sdk';
import { scriptInterpreters } from '@tsugimori/storage';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import { Cron, minuteMs } from './cron.ts';
import {
  emptyScheduleList,
  scheduleRef,
  scheduleRepeat,
  scheduleResult,
} from './messages.ts';
import {
  prepareReminder,
  reminderEntities,
  unlinkedText,
} from './reminders.ts';

export {
  recurringScheduleTime,
  repeatingCadence,
  scheduleActionText,
  scheduleCadence,
  scheduleChatName,
  scheduleMentionAudience,
  scheduleRecordTime,
  scheduleRef,
  scheduleRepeat,
  scheduleReplyStyle,
  scheduleTime,
} from './messages.ts';
export { prepareReminder, reminderEntities } from './reminders.ts';
export { containsMention } from '@tsugimori/plugin-sdk';

type Settings = {
  highCostModels?: readonly string[];
  maxActivePerUser?: number;
  minIntervalMinutes?: number;
};

type ConditionInput = {
  event: ScheduleCondition['event'];
  jobId?: string;
  kind: 'condition';
  minutes?: number;
};

/** Minutes without new output after which `job_no_progress` holds, unless the agent sets others. */
export const defaultNoProgressMinutes = 10;

/** An action as the tools take it, where linkPreview may also be true. */
type ScheduleActionInput = ScheduleAction extends infer Action
  ? Action extends ScheduleAction
    ? Omit<Action, 'linkPreview'> & { linkPreview?: boolean }
    : never
  : never;

type ScheduleInput = {
  action: ScheduleActionInput;
  mentions?: string[];
  missed?: ScheduleRecord['missed'];
  needsApproval?: boolean;
  reason?: string;
  targetChatId?: string;
  targets?: string[];
  timezone?: string;
  trigger: Exclude<ScheduleTrigger, { kind: 'condition' }> | ConditionInput;
};

/** Whether a condition fires on each occurrence until its job ends, rather than once. */
export function repeatsCondition(condition: ScheduleCondition) {
  return (
    condition.event === 'job_stalled' ||
    condition.event === 'job_no_progress' ||
    condition.event === 'job_quota_resumed'
  );
}

function conditionOf(trigger: ConditionInput): ScheduleCondition {
  if (trigger.event === 'startup') return { event: 'startup' };
  if (!trigger.jobId)
    throw new Error(`A ${trigger.event} condition needs jobId`);
  if (trigger.event === 'job_no_progress')
    return {
      event: trigger.event,
      jobId: trigger.jobId,
      minutes: trigger.minutes ?? defaultNoProgressMinutes,
    };
  if (trigger.minutes !== undefined)
    throw new Error('Only a job_no_progress condition takes minutes');
  return { event: trigger.event, jobId: trigger.jobId };
}

/** Who manages a schedule: a task's chat and principal, or the owner from the console. */
export type ScheduleActor = Pick<ToolContext, 'chat' | 'principal'> &
  Partial<Pick<ToolContext, 'taskId'>>;

/** Why a schedule change was refused, with a stable code for the console. */
export class ScheduleError extends Error {
  readonly code: 'arranging' | 'closed' | 'conflict' | 'needsUpdate';

  constructor(message: string, code: ScheduleError['code']) {
    super(message);
    this.name = 'ScheduleError';
    this.code = code;
  }
}

interface SchedulerDependencies {
  adapterAvailableSince?(id: string): number | undefined;
  approve(
    task: ToolContext,
    request: ScheduleApprovalRequest,
    change: ScheduleChange,
  ): Promise<ScheduleApproval | undefined>;
  attachedAdapters(): readonly string[];
  canFire?(schedule: ScheduleRecord): boolean;
  canSchedule(chat: ChatRef, userId: string): boolean;
  /** Whether a repeating condition still watches, false once its job has ended. */
  conditionOpen?(condition: ScheduleCondition): boolean;
  /** Runs the action; a script run also returns its outcome to record. */
  deliver(
    schedule: ScheduleRecord,
    run: ScheduleRun,
    delayed: boolean,
  ): Promise<Pick<ScheduleRun, 'script' | 'status'> | ScheduleRun['status']>;
  expireApprovals?(now: number, adapterIds: readonly string[]): void;
  isOwner(principal: PrincipalRef): boolean;
  /** Logs a failure with the full error; the gateway redacts it. */
  logError(event: string, scheduleId: string | undefined, error: unknown): void;
  /** Mention link syntax of the adapter's platform, or undefined when it has none. */
  mentionSyntax(adapterId: string): MentionSyntax | undefined;
  model(chat: ChatRef): string;
  now?(): number;
  operatorGrant?(
    chat: ChatRef,
    userId: string,
    grantId?: string,
  ): string | undefined;
  /** The owner who receives the adapter's owner approval cards. */
  primaryOwner(adapterId: string): string | undefined;
  pushFailure?(
    chat: ChatRef,
    trace: { dueAt: number; scheduleId: string } | { taskId: string },
  ): string | undefined;
  /**
   * The condition as it is stored, such as with a job's full ID. Throws why
   * it cannot be watched from this chat.
   */
  resolveCondition?(
    chat: ChatRef,
    condition: ScheduleCondition,
  ): ScheduleCondition;
  settings(): Settings & { locale?: 'en' | 'zh-TW'; timezone: string };
  store: Store;
  supportsApprovalButtons?(chat: ChatRef): boolean;
  traceOperator?(
    task: ScheduleActor,
    scheduleId: string,
    operation: string,
  ): void;
  withdrawApproval?(approvalId: string): Promise<void>;
}

const text = { type: 'string', minLength: 1, maxLength: 10_000 };
const timestamp = { type: 'integer', minimum: 0, maximum: 8_000_000_000_000 };
function object(properties: Record<string, unknown>, required: string[]) {
  return { type: 'object', additionalProperties: false, properties, required };
}
const at = timestamp;
const from = timestamp;
const until = timestamp;
const triggerGuide =
  'When you plan to do something after an event the gateway knows about, such as after the gateway restarts for an update, when a job ends or asks a question, when a job stalls, or when a job resumes after its usage limit, leave it as a condition trigger with an agent action whose prompt is your to-do, instead of relying on remembering it. A condition wake-up runs in this chat, without approval, as a turn of this conversation: startup, job_ended, and job_question fire once; job_stalled (no output from the lead for 15 minutes), job_no_progress (no output from the lead or its subagents for minutes, default 10), and job_quota_resumed fire on each occurrence until the job ends. At, from, and until are Unix milliseconds. A once trigger requires a future at. For a fixed cadence, use interval with at as the start and minutes as the cadence. If at is in the past or due now, the first run is the next aligned occurrence after now. Use cron for calendar patterns such as weekdays or specific hours or days, with from for a delayed start. Never create an agent-action schedule to modify, create, or cancel other schedules later. Express the requested timing in one trigger.';
const nativeUserIds = {
  type: 'array',
  maxItems: 20,
  uniqueItems: true,
  items: { ...text, maxLength: 128 },
};
const linkPreview = {
  type: 'boolean',
  description:
    'false: no link previews, for an agent also in its replies. Omit to keep the current setting.',
};
const fields = {
  action: {
    oneOf: [
      object({ kind: { const: 'message' }, text, linkPreview }, [
        'kind',
        'text',
      ]),
      object(
        { kind: { const: 'agent' }, prompt: text, model: text, linkPreview },
        ['kind', 'prompt'],
      ),
      object(
        {
          kind: { const: 'script' },
          interpreter: { enum: scriptInterpreters },
          code: text,
          linkPreview,
        },
        ['kind', 'interpreter', 'code'],
      ),
    ],
  },
  trigger: {
    oneOf: [
      object({ kind: { const: 'once' }, at }, ['kind', 'at']),
      object(
        {
          kind: { const: 'cron' },
          expr: { ...text, maxLength: 128 },
          from,
          until,
        },
        ['kind', 'expr'],
      ),
      object(
        {
          kind: { const: 'interval' },
          at,
          minutes: { type: 'integer', minimum: 1, maximum: 525_600 },
          until,
        },
        ['kind', 'at', 'minutes'],
      ),
      object(
        {
          kind: { const: 'condition' },
          event: {
            enum: [
              'startup',
              'job_ended',
              'job_question',
              'job_stalled',
              'job_no_progress',
              'job_quota_resumed',
            ],
          },
          jobId: { ...text, maxLength: 64 },
          minutes: { type: 'integer', minimum: 1, maximum: 1_440 },
        },
        ['kind', 'event'],
      ),
    ],
  },
  targetChatId: { ...text, maxLength: 256 },
  mentions: {
    ...nativeUserIds,
    description: 'Native platform user IDs to mention.',
  },
  targets: nativeUserIds,
  timezone: { ...text, maxLength: 128 },
  missed: { enum: ['latest', 'skip'] },
  needsApproval: { type: 'boolean' },
  reason: { ...text, maxLength: 300 },
};
const id = { type: 'string', pattern: '^(#?[a-fA-F0-9]{6}|[a-f0-9-]{36})$' };
const empty = object({}, []);
const scriptGuide =
  'A script action runs `<interpreter> -c <code>` in the destination chat sandbox without an agent turn, for a fixed format filled with fetched data that needs no judgment, and sends its trimmed stdout as a Markdown message; empty stdout sends nothing. It reaches the network through the sandbox proxy in the chat network mode: any public host in open mode, only domains with standing approval in modes that otherwise ask per request, none in strict mode. It never shows an approval card while it runs; a blocked host fails the run. A failed run (non-zero exit or timeout after 60 seconds) is not retried; the chat gets one notice after 2 failures in a row and one when it recovers. Approval works as for other schedules; the card shows the interpreter and the code.';
const delegatedMutations =
  'The schedules operator grant authorizes managing existing schedules whose source and delivery are both in this chat.';

function deliveryKey(
  { action, mentions, target }: ScheduleRecord,
  mentionSyntax: MentionSyntax | undefined,
) {
  const ordinary =
    action.kind === 'agent'
      ? action.prompt
      : action.kind === 'script'
        ? ''
        : unlinkedText(action.text, action.mentions ?? []);
  // Mentions written in the message text or the agent instructions are part of
  // the approved scope; mentions an agent task writes when it runs are not.
  return createHash('sha256')
    .update(
      JSON.stringify([
        target.chatId,
        target.threadId,
        action.kind,
        [...mentions].sort(),
        [...new Set(textMentionMatches(ordinary, mentionSyntax))].sort(),
      ]),
    )
    .digest('hex');
}

function sameAddress(a: ScheduleRecord['address'], b: typeof a) {
  return a.chatId === b.chatId && a.threadId === b.threadId;
}

function occurrence(
  schedule: Pick<ScheduleRecord, 'trigger' | 'timezone'>,
  from: number,
  backwards = false,
) {
  const { trigger, timezone } = schedule;
  if (trigger.kind === 'once') return trigger.at;
  // A condition is due only while a firing waits to run.
  if (trigger.kind === 'condition') return trigger.fired?.at;
  const at = backwards ? Math.min(from, trigger.until ?? Infinity) : from;
  const due =
    trigger.kind === 'cron'
      ? backwards
        ? new Cron(trigger.expr, timezone, trigger.from).latest(at)
        : new Cron(trigger.expr, timezone, trigger.from).next(at)
      : trigger.at +
        Math.max(
          0,
          backwards
            ? Math.floor((at - trigger.at) / (trigger.minutes * minuteMs))
            : Math.floor((at - trigger.at) / (trigger.minutes * minuteMs)) + 1,
        ) *
          trigger.minutes *
          minuteMs;
  return due !== undefined &&
    (trigger.until === undefined || due <= trigger.until)
    ? due
    : undefined;
}

export class Scheduler {
  readonly #deps: SchedulerDependencies;
  readonly #now: () => number;
  readonly #active = new Map<Promise<void>, string>();
  readonly #wake = new AbortController();
  #timer?: NodeJS.Timeout;
  #startedAt = Number.NEGATIVE_INFINITY;

  constructor(deps: SchedulerDependencies) {
    this.#deps = deps;
    this.#now = deps.now ?? Date.now;
  }

  start() {
    this.#startedAt = this.#now();
    this.#deps.store.interruptScheduleRuns(this.#startedAt);
    this.#timer = setInterval(() => this.tick(), 1_000);
    this.#timer.unref();
    this.tick();
  }

  stop() {
    clearInterval(this.#timer);
    this.#wake.abort();
  }

  get busy() {
    return this.#active.size > 0;
  }

  async idle(adapterId?: string) {
    const work = [...this.#active]
      .filter(([, id]) => adapterId === undefined || id === adapterId)
      .map(([job]) => job);
    await Promise.allSettled(work);
  }

  tick() {
    if (this.#wake.signal.aborted) return;
    try {
      const now = this.#now();
      const adapterIds = this.#deps.attachedAdapters();
      this.#deps.expireApprovals?.(now, adapterIds);
      this.revokeOperatorAuthority();
      for (const schedule of this.#deps.store.dueSchedules(now, adapterIds)) {
        if (this.#active.size >= 2) break;
        if (this.#deps.canFire?.(schedule) === false) continue;
        const execution = this.#fire(schedule, now).catch((error: unknown) =>
          this.#deps.logError('schedule.run_failed', schedule.id, error),
        );
        this.#active.set(execution, schedule.adapterId);
        void execution.finally(() => this.#active.delete(execution));
      }
    } catch (error) {
      this.#deps.logError('schedule.tick_failed', undefined, error);
    }
  }

  tools(): ToolDefinition[] {
    return [
      {
        name: 'schedule.create',
        deferred: {
          summary:
            'Set a reminder, a timed task, or a wake-up on a gateway restart or job event; leave plans for after an event here (e.g. "wake me tomorrow morning", "after the restart, test and report", "when job X ends, do Y").',
        },
        description:
          'Create a reminder, agent task or script for future delivery. The tool initiates any required approval. Pass recipients in mentions as native platform user IDs (strings). Include the display name in the reminder text, or write a native mention link as the platform guidance describes to place a mention. targetChatId is a known chat on this adapter, including its topic suffix if applicable. ' +
          triggerGuide +
          ' ' +
          scriptGuide,
        schema: object(fields, ['action', 'trigger']),
        run: (args, task) => this.#save(args as ScheduleInput, task),
      },
      {
        name: 'schedule.list',
        deferred: {
          summary:
            'List reminders and scheduled tasks (e.g. "what reminders do I have", "what is scheduled here").',
        },
        readOnly: true,
        description:
          'List schedules created in this conversation. Operators can see timing and status for deliveries outside this chat. Relay the readable list and use its six-character references for management.',
        schema: empty,
        run: async (_args, task) => this.#list(task),
      },
      {
        name: 'schedule.update',
        deferred: {
          summary:
            'Change the time or content of a reminder or scheduled task (e.g. "move my reminder to 8", "make it every weekday instead").',
        },
        description:
          'Replace the timing and action of a schedule in this chat using its six-character reference as id. Pass recipients in mentions as native platform user IDs (strings). ' +
          delegatedMutations +
          ' The tool checks edits under operator authority for fresh approval and initiates it when required. Other edits can reuse recurring approval with the same delivery scope, unchanged agent instructions, and resource checks. The trigger works as schedule.create describes.',
        schema: object({ ...fields, id }, ['id', 'action', 'trigger']),
        run: (args, task) => {
          const input = args as ScheduleInput & { id: string };
          const schedule = this.#get(task, input.id, 'update');
          if (this.#pending(task.chat).has(schedule.id))
            throw new ScheduleError(
              'This schedule is still being arranged',
              'arranging',
            );
          return this.#save(input, task, schedule);
        },
      },
      {
        name: 'schedule.pause',
        deferred: {
          summary:
            'Pause or resume a reminder or scheduled task (e.g. "stop the daily report for a while", "turn the Monday reminder back on").',
        },
        description:
          'Pause or resume a schedule in this chat using its six-character reference as id. Pass paused=false to resume. ' +
          delegatedMutations,
        schema: object({ id, paused: { type: 'boolean' } }, ['id']),
        run: (args, task) => {
          const input = args as { id: string; paused?: boolean };
          return this.#change(
            task,
            input.id,
            input.paused === false ? 'active' : 'paused',
          );
        },
      },
      {
        name: 'schedule.cancel',
        deferred: {
          summary:
            'Cancel a reminder or scheduled task (e.g. "never mind the reminder", "stop reminding me").',
        },
        description:
          'Cancel a schedule in this chat using its six-character reference as id. ' +
          delegatedMutations,
        schema: object({ id }, ['id']),
        run: (args, task) =>
          this.#change(task, (args as { id: string }).id, 'cancelled'),
      },
    ];
  }

  /**
   * Active condition wake-ups for an event, without the ones that already
   * fired for this occurrence (`key`).
   */
  conditions(
    event: ScheduleCondition['event'],
    jobId: string | undefined,
    key: string,
    holds: (condition: ScheduleCondition) => boolean = () => true,
  ) {
    return this.#deps.store
      .conditionSchedules(event, jobId)
      .filter(
        (schedule) =>
          schedule.trigger.kind === 'condition' &&
          schedule.trigger.fired?.key !== key &&
          holds(schedule.trigger.condition),
      );
  }

  /**
   * Makes a condition wake-up due now for one occurrence, so it runs as its
   * own turn. False when the schedule changed or this occurrence already fired.
   */
  fireCondition(schedule: ScheduleRecord, firing: ScheduleConditionFiring) {
    const armed = this.#armed(schedule, firing);
    if (!armed) return false;
    this.tick();
    return true;
  }

  /**
   * Records a condition wake-up whose to-do went out inside another wake-up
   * turn, such as a job's result, so it does not run on its own.
   */
  settleCondition(
    schedule: ScheduleRecord,
    firing: ScheduleConditionFiring,
    status: ScheduleRun['status'],
  ) {
    const armed = this.#armed(schedule, firing);
    if (!armed || armed.trigger.kind !== 'condition') return false;
    const { store } = this.#deps;
    const run: ScheduleRun = {
      scheduleId: armed.id,
      dueAt: firing.at,
      startedAt: this.#now(),
      finishedAt: null,
      status: 'claimed',
    };
    if (
      !store.claimScheduleRun(
        armed,
        run,
        null,
        undefined,
        this.#repeats(armed.trigger.condition),
      )
    )
      return false;
    store.finishScheduleRun({ ...run, status, finishedAt: this.#now() });
    return true;
  }

  /** Ends the condition wake-ups that watch a job that has ended. */
  endJobConditions(jobId: string) {
    const { store } = this.#deps;
    for (const event of [
      'job_stalled',
      'job_no_progress',
      'job_quota_resumed',
    ] as const)
      for (const schedule of store.conditionSchedules(event, jobId))
        if (schedule.nextDueAt === null)
          store.updateSchedule(
            { ...schedule, status: 'done' },
            schedule,
            Infinity,
          );
  }

  #repeats(condition: ScheduleCondition) {
    return (
      repeatsCondition(condition) &&
      this.#deps.conditionOpen?.(condition) !== false
    );
  }

  #armed(schedule: ScheduleRecord, firing: ScheduleConditionFiring) {
    const { trigger } = schedule;
    if (
      trigger.kind !== 'condition' ||
      schedule.status !== 'active' ||
      trigger.fired?.key === firing.key
    )
      return;
    const armed: ScheduleRecord = {
      ...schedule,
      trigger: { ...trigger, fired: firing },
      nextDueAt: firing.at,
    };
    return this.#deps.store.updateSchedule(armed, schedule, Infinity)
      ? armed
      : undefined;
  }

  /**
   * Pauses the schedules whose operator authority was removed, in one chat or
   * in every chat, and marks a revoked delivery approval. Returns how many
   * schedules it paused.
   */
  revokeOperatorAuthority(chat?: ChatRef) {
    const { store, operatorGrant } = this.#deps;
    let paused = 0;
    if (!operatorGrant) return paused;
    for (const schedule of store.listOperatorSchedules(
      chat && store.resolveChat(chat),
    )) {
      const { edit, delivery, resume } = this.#revokedAuthority(schedule);
      const revokeDelivery =
        (edit || delivery) && schedule.operatorDeliveryApproval !== 'revoked';
      if (!revokeDelivery && !resume) continue;
      const mutation = { ...schedule.operatorMutation };
      if (revokeDelivery) delete mutation.deliveryGrant;
      if (resume) {
        delete mutation.resumedBy;
        delete mutation.resumeGrant;
      }
      const updated = store.updateSchedule(
        {
          ...schedule,
          ...(revokeDelivery && {
            deliveryApprovedBy: null,
            operatorDeliveryApproval: 'revoked' as const,
          }),
          operatorMutation: Object.keys(mutation).length ? mutation : undefined,
          status: 'paused',
        },
        schedule,
        Infinity,
      );
      if (updated && schedule.status === 'active') paused++;
    }
    return paused;
  }

  #revokedAuthority(schedule: ScheduleRecord) {
    const {
      deliveryGrant,
      editedBy,
      editApprovedByOwner,
      editGrant,
      editGrantUserId,
      resumedBy,
      resumeGrant,
    } = schedule.operatorMutation ?? {};
    // Existing records without a grant ID cannot be attributed to a current
    // grant. Require a fresh approval instead of transferring their authority.
    const hasGrant = (userId: string, grantId?: string) =>
      grantId !== undefined &&
      this.#deps.operatorGrant?.(schedule, userId, grantId) === grantId;
    const editGrantHolder = editGrantUserId ?? editedBy;
    return {
      delivery:
        schedule.operatorDeliveryApproval === 'approved' &&
        (!schedule.deliveryApprovedBy ||
          !hasGrant(schedule.deliveryApprovedBy, deliveryGrant)),
      edit: Boolean(
        editGrantHolder &&
        !editApprovedByOwner &&
        !hasGrant(editGrantHolder, editGrant),
      ),
      resume: Boolean(resumedBy && !hasGrant(resumedBy, resumeGrant)),
    };
  }

  canRun(schedule: ScheduleRecord) {
    const { edit, delivery, resume } = this.#revokedAuthority(schedule);
    return (
      !edit &&
      !delivery &&
      !resume &&
      schedule.operatorDeliveryApproval !== 'revoked' &&
      this.#deps.canSchedule(
        schedule,
        schedule.operatorMutation?.editedBy ?? schedule.createdBy,
      )
    );
  }

  #operatorGrant(task: ScheduleActor, chat: ChatRef) {
    const { userId } = task.principal;
    return !this.#deps.isOwner({ adapterId: chat.adapterId, userId })
      ? this.#deps.operatorGrant?.(chat, userId)
      : undefined;
  }

  #crossChat(schedule: ScheduleRecord) {
    const { adapterId, chatId, target } = schedule;
    const destination = this.#deps.store.resolveChat({
      adapterId,
      chatId:
        target.threadId === undefined
          ? target.chatId
          : `${target.chatId}_${target.threadId}`,
    });
    return destination.chatId !== chatId;
  }

  #canManage(
    task: ScheduleActor,
    schedule: ScheduleRecord,
    operation?: string,
  ) {
    const { principal } = task;
    let { chat } = task;
    chat = this.#deps.store.resolveChat(chat);
    if (
      schedule.adapterId !== chat.adapterId ||
      schedule.chatId !== chat.chatId
    )
      return false;
    if (
      this.#deps.isOwner({
        adapterId: chat.adapterId,
        userId: principal.userId,
      })
    )
      return true;
    const grant = this.#operatorGrant(task, chat);
    if (grant && operation)
      this.#deps.traceOperator?.(task, schedule.id, operation);
    return Boolean(grant || schedule.createdBy === principal.userId);
  }

  #pending(chat: ChatRef) {
    const pending = new Map<string, ScheduleChange & { approvalId: string }>();
    for (const approval of this.#deps.store.listPendingApprovals(
      this.#deps.store.resolveChat(chat),
    )) {
      if (
        approval.continuation?.kind !== 'schedule' ||
        (approval.expiresAt !== null && approval.expiresAt <= this.#now())
      )
        continue;
      const { change } = approval.continuation;
      pending.set(change.schedule.id, { ...change, approvalId: approval.id });
    }
    return pending;
  }

  #inChat(chat: ChatRef, pending = this.#pending(chat)) {
    const schedules = new Map(
      this.#deps.store
        .listSchedules(this.#deps.store.resolveChat(chat))
        .map((schedule) => [schedule.id, schedule]),
    );
    for (const [id, { schedule }] of pending) schedules.set(id, schedule);
    return [...schedules.values()];
  }

  #list(task: ToolContext) {
    this.revokeOperatorAuthority(task.chat);
    const locale = this.#deps.settings().locale ?? 'en';
    const now = this.#now();
    const changes = this.#pending(task.chat);
    const schedules = this.#inChat(task.chat, changes)
      .filter((schedule) => this.#canManage(task, schedule, 'list'))
      .sort((a, b) => (a.nextDueAt ?? Infinity) - (b.nextDueAt ?? Infinity));
    const entries = schedules.map((schedule) => {
      const pending = changes.get(schedule.id);
      return scheduleResult(
        this.#deps.store,
        schedule,
        locale,
        now,
        pending
          ? 'pending_approval'
          : schedule.status === 'active'
            ? 'scheduled'
            : schedule.status,
        {
          chat: task.chat,
          mentionSyntax: this.#deps.mentionSyntax(schedule.adapterId),
          ownerId: this.#deps.primaryOwner(task.chat.adapterId),
          hideDestination:
            pending?.ownerReviewDestination ||
            this.#hideDestination(task, schedule),
        },
      ).line;
    });
    return {
      ok: true,
      summary: entries.join('\n') || emptyScheduleList(locale),
    };
  }

  #get(task: ScheduleActor, id: string, operation: string) {
    this.revokeOperatorAuthority(task.chat);
    const { store } = this.#deps;
    const pending = this.#pending(task.chat);
    const ref = id.replace(/^#/, '').toLowerCase();
    let schedule: ScheduleRecord | undefined;
    if (ref.length === 6) {
      const matches = this.#inChat(task.chat, pending).filter(({ id }) =>
        id.startsWith(ref),
      );
      if (matches.length > 1)
        throw new Error('Schedule reference is ambiguous in this conversation');
      schedule = matches[0];
    } else {
      schedule = pending.get(ref)?.schedule ?? store.getSchedule(ref);
    }
    if (!schedule || !this.#canManage(task, schedule, operation))
      throw new Error('Schedule is unavailable in this conversation');
    if (this.#operatorGrant(task, schedule)) {
      const saved = pending.has(schedule.id)
        ? store.getSchedule(schedule.id)
        : undefined;
      if (this.#crossChat(schedule) || (saved && this.#crossChat(saved)))
        throw new Error('Managing delivery in another chat requires the owner');
    }
    if (
      schedule.status === 'cancelled' ||
      schedule.status === 'done' ||
      schedule.status === 'failed'
    )
      throw new ScheduleError('Schedule is already closed', 'closed');
    return schedule;
  }

  async #change(
    task: ScheduleActor,
    id: string,
    status: ScheduleRecord['status'],
  ) {
    const existing = this.#get(task, id, status);
    const grant = this.#operatorGrant(task, existing);
    if (status === 'active' && existing.operatorDeliveryApproval === 'revoked')
      throw new ScheduleError(
        'Update the schedule before resuming delivery.',
        'needsUpdate',
      );
    const next = { ...existing, status };
    if (status !== 'active' || existing.status !== 'active') {
      const mutation = { ...existing.operatorMutation };
      delete mutation.resumedBy;
      delete mutation.resumeGrant;
      if (status === 'active' && grant) {
        mutation.resumedBy = task.principal.userId;
        mutation.resumeGrant = grant;
      }
      next.operatorMutation = Object.keys(mutation).length
        ? mutation
        : undefined;
    }
    const pending = this.#pending(task.chat).get(existing.id);
    if (pending) {
      if (status !== 'cancelled')
        throw new ScheduleError(
          'This schedule is still being arranged',
          'arranging',
        );
      this.#deps.store.cancelApproval(pending.approvalId, this.#now());
      await this.#deps.withdrawApproval?.(pending.approvalId);
    } else if (!this.#deps.store.updateSchedule(next, existing, Infinity)) {
      throw new ScheduleError(
        'Schedule changed while the request was running',
        'conflict',
      );
    }
    return this.#result(task, next);
  }

  /**
   * Pauses, resumes or cancels a schedule for the owner of its chat's
   * platform, with the checks and effects of the schedule tools. Returns
   * undefined when the schedule does not exist; throws a {@link ScheduleError}
   * when it cannot change.
   */
  async changeAsOwner(id: string, status: 'active' | 'cancelled' | 'paused') {
    const schedule = this.#deps.store.getSchedule(id);
    const userId = schedule && this.#deps.primaryOwner(schedule.adapterId);
    if (!schedule || userId === undefined) return;
    const { adapterId, chatId } = schedule;
    await this.#change(
      { chat: { adapterId, chatId }, principal: { adapterId, userId } },
      schedule.id,
      status,
    );
    return this.#deps.store.getSchedule(id);
  }

  #hideDestination(task: ScheduleActor, schedule: ScheduleRecord) {
    return (
      !this.#deps.isOwner({
        adapterId: schedule.adapterId,
        userId: task.principal.userId,
      }) && this.#crossChat(schedule)
    );
  }

  #result(
    task: ScheduleActor,
    schedule: ScheduleRecord,
    pending?: ScheduleChange,
  ) {
    return scheduleResult(
      this.#deps.store,
      schedule,
      this.#deps.settings().locale ?? 'en',
      this.#now(),
      pending
        ? 'pending_approval'
        : schedule.status === 'active'
          ? 'scheduled'
          : schedule.status,
      {
        chat: task.chat,
        mentionSyntax: this.#deps.mentionSyntax(schedule.adapterId),
        ownerId: this.#deps.primaryOwner(task.chat.adapterId),
        hideDestination:
          pending?.ownerReviewDestination ||
          this.#hideDestination(task, schedule),
      },
    ).result;
  }

  #newId(chat: ChatRef) {
    const used = new Set(this.#inChat(chat).map(({ id }) => scheduleRef(id)));
    let id = randomUUID();
    while (used.has(scheduleRef(id))) id = randomUUID();
    return id;
  }

  async #save(
    input: ScheduleInput,
    task: ToolContext,
    previous?: ScheduleRecord,
  ) {
    const { store } = this.#deps;
    const { principal, signal } = task;
    const chat = store.resolveChat(task.chat);
    const time = this.#now();
    const settings = this.#deps.settings();
    const timezone = input.timezone ?? settings.timezone;
    new Intl.DateTimeFormat('en', { timeZone: timezone });
    signal.throwIfAborted();
    const userId = principal.userId;
    // Owner cards go to the primary owner; any listed owner acts as the owner.
    const ownerId = this.#deps.primaryOwner(chat.adapterId);
    const isOwner = (id: null | string | undefined) =>
      id != null &&
      this.#deps.isOwner({ adapterId: chat.adapterId, userId: id });
    const requesterIsOwner = isOwner(userId);
    const grant = this.#operatorGrant(task, chat);
    const requestedChatId = input.targetChatId ?? chat.chatId;
    const foreignRequest = requestedChatId !== chat.chatId;
    const unavailable = () => new Error('Schedule destination is unavailable');
    if (foreignRequest && !this.#deps.canSchedule(chat, userId))
      throw unavailable();
    // Keep the owner approval flow identical for known and unknown IDs.
    const ownerReviewDestination =
      foreignRequest && !requesterIsOwner && Boolean(previous || grant);
    const address = store.deliveryAddress(chat);
    const targetScope = foreignRequest
      ? store.resolveChat({ ...chat, chatId: requestedChatId })
      : chat;
    const destination = store.deliveryAddress(targetScope);
    const target = destination ?? {
      chatId: requestedChatId,
      threadId: undefined,
      kind: undefined,
      userId: undefined,
    };
    if (!address || (!destination && !ownerReviewDestination))
      throw unavailable();
    const checkPush = () => {
      const failureReason = this.#deps.pushFailure?.(targetScope, {
        taskId: task.taskId,
      });
      if (failureReason) throw new Error(failureReason);
    };
    if (!ownerReviewDestination) checkPush();
    const { action, trigger } = input;
    const condition =
      trigger.kind === 'condition'
        ? (this.#deps.resolveCondition?.(chat, conditionOf(trigger)) ??
          conditionOf(trigger))
        : undefined;
    if (condition) {
      // A condition wake-up is a turn of this chat, like a reminder to oneself.
      if (action.kind !== 'agent')
        throw new Error(
          'A condition trigger needs an agent action whose prompt is the to-do',
        );
      if (
        foreignRequest ||
        input.mentions?.length ||
        input.targets?.length ||
        input.needsApproval
      )
        throw new Error(
          'A condition wake-up runs only in this chat, without mentions or approval',
        );
      if (action.linkPreview !== undefined)
        throw new Error(
          'A condition wake-up replies as a turn of this chat, so linkPreview does not apply',
        );
    }
    if (trigger.kind === 'once' && trigger.at <= time)
      throw new Error(
        `The one-time schedule's at time is in the past or due now. Current time is ${new Date(time).toISOString()} (${time} Unix milliseconds). Use a future at time.`,
      );
    if (
      trigger.kind === 'cron' &&
      trigger.from !== undefined &&
      trigger.until !== undefined &&
      trigger.from >= trigger.until
    )
      throw new Error('Cron from must be earlier than until');
    const due =
      trigger.kind === 'condition'
        ? null
        : occurrence({ trigger, timezone }, time);
    if (due !== null && (due === undefined || due <= time))
      throw new Error('Schedule must have a future occurrence');
    const ids = [
      ...new Set([...(input.mentions ?? []), ...(input.targets ?? [])]),
    ];
    const mentionSyntax = this.#deps.mentionSyntax(chat.adapterId);
    const reminder =
      action.kind === 'message'
        ? prepareReminder(
            action.text,
            ids,
            (userId) =>
              store.getUserDisplay({ adapterId: chat.adapterId, userId }),
            mentionSyntax,
          )
        : undefined;
    const mentions = reminder
      ? reminder.mentions.map(({ userId }) => userId)
      : ids;
    if (mentions.length > nativeUserIds.maxItems)
      throw new Error('Too many schedule mentions');
    const content =
      reminder?.text ??
      (action.kind === 'agent'
        ? action.prompt
        : action.kind === 'script'
          ? action.code
          : action.text);
    // Script code is not message text; its output's mentions are not checked.
    const ordinary = reminder
      ? unlinkedText(content, reminder.mentions)
      : action.kind === 'script'
        ? ''
        : content;
    const explicitMention = containsMention(ordinary, mentionSyntax);
    const self =
      target.kind === 'dm' &&
      target.userId === userId &&
      mentions.every((id) => id === userId) &&
      !explicitMention;
    const untargetedGroup =
      target.kind !== 'dm' &&
      (trigger.kind === 'once' || trigger.kind === 'condition') &&
      !mentions.length &&
      !explicitMention;
    const restricted = ownerReviewDestination || (!self && !untargetedGroup);
    const reasons: ScheduleApprovalReason[] = [];
    const minInterval = settings.minIntervalMinutes ?? 15;
    if (
      (trigger.kind === 'interval' || trigger.kind === 'cron') &&
      due !== null
    ) {
      if (
        trigger.kind === 'interval'
          ? trigger.minutes < minInterval
          : new Cron(trigger.expr, timezone, trigger.from).tooFrequent(
              due,
              minInterval,
              trigger.until,
            )
      )
        reasons.push('frequency');
    }
    const model =
      action.kind === 'agent'
        ? (action.model ?? this.#deps.model(chat))
        : undefined;
    if (model && settings.highCostModels?.includes(model))
      reasons.push('model');
    if (
      input.needsApproval ||
      (!restricted &&
        previous?.deliveryApprovedBy &&
        previous.action.kind === 'agent' &&
        action.kind === 'agent' &&
        previous.action.prompt !== action.prompt)
    )
      reasons.push('agent');
    if (targetScope.chatId !== chat.chatId && action.kind === 'agent')
      reasons.push('crossChat');
    const id = previous?.id ?? this.#newId(chat);
    // Only false is stored; an update that leaves the field out keeps it.
    const linkPreviewOff =
      action.linkPreview === false ||
      (action.linkPreview === undefined &&
        previous?.action.linkPreview === false);
    const stored: ScheduleAction =
      action.kind === 'agent'
        ? {
            kind: 'agent',
            prompt: action.prompt,
            ...(model && { model }),
          }
        : action.kind === 'script'
          ? {
              kind: 'script',
              interpreter: action.interpreter,
              code: action.code,
            }
          : {
              kind: 'message',
              text: reminder?.text ?? action.text,
              ...(reminder && { mentions: reminder.mentions }),
            };
    const schedule: ScheduleRecord = {
      ...chat,
      id,
      action: {
        ...stored,
        ...(linkPreviewOff && { linkPreview: false }),
      },
      trigger: condition
        ? { kind: 'condition', condition }
        : trigger.kind === 'cron'
          ? { ...trigger, firstDueAt: due ?? undefined }
          : (trigger as ScheduleTrigger),
      timezone,
      mentions,
      deliveryApprovedBy: null,
      address: { chatId: address.chatId, threadId: address.threadId },
      target: { chatId: target.chatId, threadId: target.threadId },
      createdBy: previous?.createdBy ?? userId,
      missed: input.missed ?? 'latest',
      status:
        previous?.status === 'paused' &&
        previous.operatorDeliveryApproval !== 'revoked'
          ? 'paused'
          : 'active',
      nextDueAt: due,
    };
    const payloadChanged =
      previous !== undefined &&
      (!isDeepStrictEqual(previous.action, schedule.action) ||
        !isDeepStrictEqual(previous.mentions, schedule.mentions) ||
        !sameAddress(previous.address, schedule.address) ||
        !sameAddress(previous.target, schedule.target));
    const editGrant = previous && grant;
    const revoked = previous?.operatorDeliveryApproval === 'revoked';
    if (
      editGrant &&
      !revoked &&
      !payloadChanged &&
      !input.needsApproval &&
      isDeepStrictEqual(previous.trigger, schedule.trigger) &&
      previous.timezone === schedule.timezone &&
      previous.missed === schedule.missed
    )
      return this.#result(task, previous);
    const previousMutation = previous?.operatorMutation;
    const { deliveryGrant, ...mutation } = previousMutation ?? {};
    if (editGrant) {
      mutation.editedBy = userId;
      mutation.editGrant = editGrant;
      delete mutation.editApprovedByOwner;
      delete mutation.editGrantUserId;
    } else if (payloadChanged) {
      if (mutation.editApprovedByOwner) delete mutation.editGrant;
      else if (mutation.editedBy) mutation.editGrantUserId = mutation.editedBy;
      delete mutation.editedBy;
      delete mutation.editApprovedByOwner;
    }
    schedule.operatorMutation = Object.keys(mutation).length
      ? mutation
      : undefined;
    // A delivery approval does not change the principal that supplied the action.
    // An explicit owner approval can adopt a delegated edit independently of its grant.
    const editor = schedule.operatorMutation?.editedBy;
    if (this.#revokedAuthority(schedule).edit && !requesterIsOwner)
      throw new Error('Schedule edit is no longer authorized');
    const limit = settings.maxActivePerUser ?? 20;
    const save = (approvedBy: string | null, deliveryGrant?: string) => {
      const next: ScheduleRecord = {
        ...schedule,
        deliveryApprovedBy: approvedBy,
        operatorDeliveryApproval: deliveryGrant ? 'approved' : undefined,
        ...(deliveryGrant && {
          operatorMutation: { ...schedule.operatorMutation, deliveryGrant },
        }),
      };
      const saved = previous
        ? store.updateSchedule(next, previous, limit)
        : store.createSchedule(next, limit);
      if (!saved) throw new Error('Schedule limit reached or schedule changed');
      return this.#result(task, next);
    };
    if ((restricted || reasons.length) && trigger.kind === 'condition')
      throw new Error(
        'A condition wake-up runs without approval; use a model that does not need approval',
      );
    if ((restricted || reasons.length) && due !== null) {
      const ownerOnly = ownerReviewDestination || reasons.length > 0;
      const deliveryApprover = explicitMention
        ? undefined
        : target.kind === 'dm' && mentions.every((id) => id === target.userId)
          ? target.userId
          : mentions.length === 1 && target.kind !== 'dm'
            ? mentions[0]
            : undefined;
      const approverId = ownerOnly ? undefined : deliveryApprover;
      const ownerAddress =
        ownerId && store.deliveryAddress({ ...chat, chatId: ownerId });
      const operatorApproval =
        !ownerOnly &&
        !approverId &&
        targetScope.chatId === chat.chatId &&
        (!previous || !this.#crossChat(previous)) &&
        this.#deps.supportsApprovalButtons?.(chat) === true;
      const promptAddress = approverId
        ? target
        : operatorApproval
          ? address
          : ownerAddress &&
              ownerAddress.kind === 'dm' &&
              ownerAddress.userId === ownerId
            ? ownerAddress
            : address;
      const agentReason = input.needsApproval ? input.reason : undefined;
      const key = deliveryKey(schedule, mentionSyntax);
      const priorApprover = previous?.deliveryApprovedBy;
      // A foreign reminder can bypass review only with its existing approval.
      const sameDelivery =
        previous !== undefined &&
        !editGrant &&
        !revoked &&
        reasons.length === 0 &&
        (!ownerReviewDestination ||
          (destination !== undefined && action.kind === 'message')) &&
        (previousMutation?.editedBy === editor ||
          (previousMutation?.editApprovedByOwner === true &&
            isOwner(priorApprover))) &&
        ((previous.action.kind === 'message' && action.kind === 'message') ||
          isDeepStrictEqual(previous.action, schedule.action)) &&
        sameAddress(previous.address, schedule.address) &&
        deliveryKey(previous, mentionSyntax) === key;
      const operatorApproved =
        previous?.operatorDeliveryApproval === 'approved';
      if (
        sameDelivery &&
        previous.trigger.kind !== 'once' &&
        priorApprover &&
        (operatorApproved
          ? deliveryGrant &&
            !approverId &&
            targetScope.chatId === chat.chatId &&
            this.#deps.operatorGrant?.(chat, priorApprover, deliveryGrant) ===
              deliveryGrant
          : priorApprover === deliveryApprover || isOwner(priorApprover))
      ) {
        signal.throwIfAborted();
        if (ownerReviewDestination) checkPush();
        return save(priorApprover, deliveryGrant);
      }
      // A requester who could approve this card applies it directly, unless
      // the agent asked for a review. Records match a card they approved.
      if (!input.needsApproval) {
        if (requesterIsOwner) {
          signal.throwIfAborted();
          schedule.operatorMutation = editor
            ? { editedBy: editor, editApprovedByOwner: true }
            : undefined;
          return save(userId);
        }
        if (
          grant &&
          !ownerOnly &&
          !approverId &&
          targetScope.chatId === chat.chatId &&
          (!previous || !this.#crossChat(previous))
        ) {
          signal.throwIfAborted();
          return save(userId, grant);
        }
      }
      if (ownerReviewDestination && !ownerId) throw unavailable();
      if (ownerReviewDestination && !reasons.includes('crossChat'))
        reasons.push('crossChat');
      if (restricted) reasons.push('delivery');
      const request: ScheduleApprovalRequest = {
        id,
        address: promptAddress,
        agentReason,
        ...(action.kind === 'script' && { interpreter: action.interpreter }),
        approverId,
        content,
        contentMentions: reminder && reminderEntities(reminder.mentions),
        deliveryKey: key,
        dueAt: due,
        kind: action.kind,
        recipients: [
          ...[
            ...new Set([
              ...mentions,
              ...(target.kind === 'dm' ? [target.userId] : []),
            ]),
          ].map((userId) => ({
            userId,
            name: reminder?.mentions.find(
              (mention) => mention.userId === userId,
            )?.displayName,
          })),
          ...[...new Set(ordinary.match(/@[\p{L}\p{N}_]+/gu))].map((name) => ({
            name,
          })),
        ],
        model,
        operation: previous ? 'update' : 'create',
        reasons,
        repeat:
          trigger.kind === 'once' || trigger.kind === 'condition'
            ? undefined
            : scheduleRepeat(trigger),
        reuseGrant: sameDelivery && !ownerReviewDestination,
        target: targetScope,
        targetUserId: target.kind === 'dm' ? target.userId : undefined,
        timezone,
        until:
          trigger.kind === 'once' || trigger.kind === 'condition'
            ? undefined
            : trigger.until,
      };
      const change = {
        schedule,
        previous,
        operatorApproval,
        ...(ownerReviewDestination && { ownerReviewDestination }),
      };
      const approval = await this.#deps.approve(task, request, change);
      if (!approval) throw new Error('The schedule could not be saved');
      if ('denied' in approval) throw new ToolFailure(approval.denied);
      if ('pending' in approval)
        return {
          ...this.#result(task, schedule, change),
          ...pendingApprovalResult,
        };
      if ('scheduleApplied' in approval) {
        if (!approval.scheduleApplied)
          throw new Error(
            approval.failureReason ??
              'Schedule limit reached or schedule changed',
          );
        return this.#result(task, schedule);
      }
      signal.throwIfAborted();
      return save(approval.approvedBy);
    }
    signal.throwIfAborted();
    if (revoked && requesterIsOwner)
      schedule.operatorMutation = editor
        ? { editedBy: editor, editApprovedByOwner: true }
        : undefined;
    return save(null);
  }

  async #fire(schedule: ScheduleRecord, now: number) {
    const { store } = this.#deps;
    const latest = occurrence(schedule, now, true);
    if (
      latest === undefined ||
      schedule.nextDueAt === null ||
      latest < schedule.nextDueAt
    )
      return;
    const failureReason = this.#deps.pushFailure?.(
      {
        adapterId: schedule.adapterId,
        chatId:
          schedule.target.threadId === undefined
            ? schedule.target.chatId
            : `${schedule.target.chatId}_${schedule.target.threadId}`,
      },
      { scheduleId: schedule.id, dueAt: latest },
    );
    const { trigger } = schedule;
    const next =
      failureReason || trigger.kind === 'once' || trigger.kind === 'condition'
        ? null
        : (occurrence(schedule, now) ?? null);
    const availableSince =
      this.#deps.adapterAvailableSince?.(schedule.adapterId) ?? this.#startedAt;
    // A condition's wake-up says when its condition held.
    const delayed =
      trigger.kind !== 'condition' &&
      (latest < this.#startedAt ||
        latest < availableSince ||
        latest > schedule.nextDueAt ||
        now - latest >= 2_000);
    const record: ScheduleRun = {
      scheduleId: schedule.id,
      dueAt: latest,
      startedAt: now,
      finishedAt: failureReason ? now : null,
      status: failureReason ? 'failed' : 'claimed',
    };
    if (
      !store.claimScheduleRun(
        schedule,
        record,
        next,
        failureReason,
        trigger.kind === 'condition' && this.#repeats(trigger.condition),
      ) ||
      failureReason
    )
      return;
    let outcome: Pick<ScheduleRun, 'script' | 'status'> = { status: 'failed' };
    try {
      const delivered =
        (delayed && schedule.missed === 'skip') || !this.canRun(schedule)
          ? 'skipped'
          : await this.#deps.deliver(schedule, record, delayed);
      outcome =
        typeof delivered === 'string' ? { status: delivered } : delivered;
    } finally {
      store.finishScheduleRun({
        ...record,
        ...outcome,
        finishedAt: this.#now(),
      });
    }
  }
}
