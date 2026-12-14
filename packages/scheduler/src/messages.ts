import type {
  ChatRef,
  MentionSyntax,
  ScheduleApprovalRequest,
  TextRange,
} from '@tsugimori/plugin-sdk';
import type {
  ScheduleRecord,
  ScheduleTrigger,
  Store,
} from '@tsugimori/storage';

import { userMentionLinks } from '@tsugimori/plugin-sdk';

import type { ScheduleLocale } from './cadence.ts';

import { cronCadence, intervalCadence } from './cadence.ts';
import {
  prepareReminder,
  reminderEntities,
  unlinkedText,
} from './reminders.ts';

export type ScheduleStatus =
  'scheduled' | 'pending_approval' | 'paused' | 'cancelled' | 'done' | 'failed';
type ScheduleRepeat = NonNullable<ScheduleApprovalRequest['repeat']>;

const messages = {
  en: {
    privateChat: 'Private chat',
    otherChat: 'Another chat',
    unnamedChat: 'Unnamed chat',
    unknownUser: 'the recipient',
    hiddenMention: 'a user',
    everyone: 'everyone',
    noSchedules: 'There are no schedules to manage in this chat.',
    paused: 'Paused',
    cancelled: 'Cancelled',
    done: 'Completed',
    failed: 'Failed',
    pending_approval: 'Being arranged',
    noLinkPreview: 'no link previews',
    today: 'Today',
    tomorrow: 'Tomorrow',
    once: 'once',
    from: (time: string, cadence: string) => `from ${time}, ${cadence}`,
    until: (time: string) => `, until ${time}`,
    next: (time: string) => ` · next due ${time}`,
    relative: (minutes: number, clock: string) =>
      `In ${minutes} min (${clock})`,
    scheduled: (time: string, chat: string, target: string, content: string) =>
      `${time} in ${chat}, remind ${target}: ${content}`,
    task: (time: string, chat: string, content: string) =>
      `${time} in ${chat}, run: ${content}`,
    script: (time: string, chat: string, interpreter: string, code: string) =>
      `${time} in ${chat}, run a ${interpreter} script: ${code}`,
    pending: 'To be scheduled once confirmed',
    condition: {
      startup: 'When the gateway has started',
      job_ended: (job: string) => `When job ${job} ends`,
      job_question: (job: string) => `When job ${job} asks a question`,
      job_stalled: (job: string) =>
        `Each time job ${job} stalls, until it ends`,
      job_no_progress: (job: string, minutes: number) =>
        `Each time job ${job} has no new progress for ${minutes} min, until it ends`,
      job_quota_resumed: (job: string) =>
        `Each time job ${job} resumes after its usage limit, until it ends`,
    },
    lastFired: (time: string) => ` · last woke ${time}`,
  },
  'zh-TW': {
    privateChat: '私人對話',
    otherChat: '其他聊天室',
    unnamedChat: '未命名的聊天室',
    unknownUser: '收件人',
    hiddenMention: '某位使用者',
    everyone: '大家',
    noSchedules: '這個聊天室目前沒有可管理的排程。',
    paused: '已暫停',
    cancelled: '已取消',
    done: '已完成',
    failed: '失敗',
    pending_approval: '安排中',
    noLinkPreview: '不顯示網址預覽',
    today: '今天',
    tomorrow: '明天',
    once: '一次',
    from: (time: string, cadence: string) => `${time} 起，${cadence}`,
    until: (time: string) => `，到${time} 為止`,
    next: (time: string) => ` · 下次執行 ${time}`,
    relative: (minutes: number, clock: string) =>
      `${minutes} 分鐘後（${clock}）`,
    scheduled: (time: string, chat: string, target: string, content: string) =>
      `${time}在 ${chat} 提醒 ${target}：${content}`,
    task: (time: string, chat: string, content: string) =>
      `${time}在 ${chat} 執行：${content}`,
    script: (time: string, chat: string, interpreter: string, code: string) =>
      `${time}在 ${chat} 執行 ${interpreter} 腳本：${code}`,
    pending: '確認後會排入',
    condition: {
      startup: 'gateway 啟動完成後',
      job_ended: (job: string) => `job ${job} 結束時`,
      job_question: (job: string) => `job ${job} 提問時`,
      job_stalled: (job: string) => `job ${job} 每次卡住時，直到結束`,
      job_no_progress: (job: string, minutes: number) =>
        `job ${job} 每次 ${minutes} 分鐘沒有新進度時，直到結束`,
      job_quota_resumed: (job: string) =>
        `job ${job} 每次額度恢復繼續時，直到結束`,
    },
    lastFired: (time: string) => ` · 上次叫醒 ${time}`,
  },
};

export const scheduleReplyStyle =
  'Confirm completed schedule changes in one sentence with when, where, and what. Use the human-readable summary. Leave pending feedback to the framework. Omit internal IDs, field names, and JSON. Mention a short reference only when the user asks to manage a schedule.';

export function scheduleChatName(
  store: Store,
  chat: ChatRef,
  locale: ScheduleLocale,
  userId?: string,
) {
  const record = store.getChat(chat);
  const m = messages[locale];
  if (record?.title) return record.title;
  if (record?.kind !== 'dm') return m.unnamedChat;
  const recipient = userId ?? store.deliveryAddress(chat)?.userId;
  return (
    (recipient && store.getUserDisplay({ ...chat, userId: recipient })) ||
    m.privateChat
  );
}

export function scheduleMentionAudience(
  store: Store,
  chat: ChatRef,
  locale: ScheduleLocale,
  mentionSyntax: MentionSyntax | undefined,
  ownerId?: string,
) {
  chat = store.resolveChat(chat);
  const dm =
    ownerId !== undefined && store.getChat(chat)?.kind === 'dm'
      ? store.deliveryAddress(chat)
      : undefined;
  const ownerDm = Boolean(
    dm && dm.threadId === undefined && dm.userId === ownerId,
  );
  const known = new Map<string, boolean>();
  const canShow = (userId: string) => {
    if (ownerDm) return true;
    if (!known.has(userId))
      known.set(userId, store.hasChatSender(chat, userId));
    return known.get(userId) === true;
  };
  const placeholder = messages[locale].hiddenMention;
  const content = (
    text: string,
    mentions: readonly (TextRange & { userId: string })[] = [],
  ) => {
    if (ownerDm) return text;
    const spans = [
      ...mentions.map(({ offset, length, userId }) => ({
        start: offset,
        end: offset + length,
        label: canShow(userId)
          ? text.slice(offset, offset + length)
          : placeholder,
      })),
      ...[...userMentionLinks(text, mentionSyntax)].map(
        ({ start, end, label, userId }) => ({
          start,
          end,
          label: canShow(userId) ? label : placeholder,
        }),
      ),
    ].sort((a, b) => a.start - b.start);
    let result = '';
    let end = 0;
    for (const span of spans) {
      if (span.start < end) continue;
      result += text.slice(end, span.start) + span.label;
      end = span.end;
    }
    return result + text.slice(end);
  };
  return { canShow, content, ownerDm, placeholder };
}

export function scheduleTime(
  timestamp: number,
  timezone: string,
  locale: ScheduleLocale,
  now: number,
  relative = false,
) {
  const m = messages[locale];
  const clock = new Intl.DateTimeFormat(locale, {
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZone: timezone,
  }).format(timestamp);
  const day = new Intl.DateTimeFormat('en-CA', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    timeZone: timezone,
  });
  const dueDay = day.format(timestamp);
  const today = day.format(now);
  const minutes = Math.ceil((timestamp - now) / 60_000);
  if (dueDay === today && relative && minutes >= 1 && minutes <= 60)
    return m.relative(minutes, clock);
  const tomorrow = new Date(today + 'T00:00:00Z');
  tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
  const label =
    dueDay === today
      ? m.today
      : dueDay === tomorrow.toISOString().slice(0, 10)
        ? m.tomorrow
        : new Intl.DateTimeFormat(locale, {
            dateStyle: 'medium',
            timeZone: timezone,
          }).format(timestamp);
  return `${label} ${clock}`;
}

function cadence(
  repeat: ScheduleRepeat,
  locale: ScheduleLocale,
  every = false,
) {
  return 'cron' in repeat
    ? cronCadence(repeat.cron, locale, { every })
    : intervalCadence(repeat.minutes, locale);
}

/** How often a schedule repeats, worded to lead a sentence: "every Monday at 09:30". */
export function repeatingCadence(
  repeat: ScheduleRepeat,
  locale: ScheduleLocale,
) {
  return cadence(repeat, locale, true);
}

export function scheduleCadence(
  repeat: ScheduleRepeat | undefined,
  locale: ScheduleLocale,
) {
  const label = repeat ? cadence(repeat, locale) : messages[locale].once;
  return locale === 'zh-TW' ? `（${label}）` : ` (${label})`;
}

export function scheduleRepeat(
  trigger: Extract<ScheduleTrigger, { kind: 'cron' | 'interval' }>,
): ScheduleRepeat {
  return trigger.kind === 'cron'
    ? { cron: trigger.expr }
    : { minutes: trigger.minutes };
}

function dateInSentence(
  timestamp: number,
  timezone: string,
  locale: ScheduleLocale,
  now: number,
) {
  return scheduleTime(timestamp, timezone, locale, now).replace(
    /^(Today|Tomorrow)\b/,
    (day) => day.toLowerCase(),
  );
}

export function recurringScheduleTime(
  {
    dueAt,
    repeat,
    timezone,
    until,
  }: {
    dueAt?: number;
    repeat: ScheduleRepeat;
    timezone: string;
    until?: number;
  },
  locale: ScheduleLocale,
  now: number,
) {
  const m = messages[locale];
  const date = (timestamp: number) =>
    dateInSentence(timestamp, timezone, locale, now);
  const label = cadence(repeat, locale);
  return (
    (dueAt === undefined ? label : m.from(date(dueAt), label)) +
    (until === undefined ? '' : m.until(date(until)))
  );
}

export function scheduleRecordTime(
  schedule: Pick<ScheduleRecord, 'nextDueAt' | 'timezone' | 'trigger'>,
  locale: ScheduleLocale,
  now: number,
  relative = false,
) {
  const { nextDueAt, trigger, timezone } = schedule;
  if (trigger.kind === 'condition') {
    const m = messages[locale].condition;
    const { condition, fired } = trigger;
    const when =
      condition.event === 'startup'
        ? m.startup
        : condition.event === 'job_no_progress'
          ? m.job_no_progress(condition.jobId, condition.minutes)
          : m[condition.event](condition.jobId);
    return fired
      ? when +
          messages[locale].lastFired(
            dateInSentence(fired.at, timezone, locale, now),
          )
      : when;
  }
  if (trigger.kind === 'once')
    return scheduleTime(
      nextDueAt ?? trigger.at,
      timezone,
      locale,
      now,
      relative,
    );
  const firstDueAt = trigger.kind === 'cron' ? trigger.firstDueAt : trigger.at;
  const timing = recurringScheduleTime(
    {
      dueAt: firstDueAt,
      repeat: scheduleRepeat(trigger),
      timezone,
      until: trigger.until,
    },
    locale,
    now,
  );
  return nextDueAt !== null && nextDueAt !== firstDueAt
    ? timing +
        messages[locale].next(dateInSentence(nextDueAt, timezone, locale, now))
    : timing;
}

export function scheduleRef(id: string) {
  return id.slice(0, 6);
}

export function scheduleResult(
  store: Store,
  schedule: ScheduleRecord,
  locale: ScheduleLocale,
  now: number,
  status: ScheduleStatus,
  {
    chat: shownIn,
    hideDestination,
    mentionSyntax,
    ownerId,
  }: {
    chat: ChatRef;
    hideDestination?: boolean;
    mentionSyntax: MentionSyntax | undefined;
    ownerId?: string;
  },
) {
  const m = messages[locale];
  const ref = scheduleRef(schedule.id);
  const listTime = scheduleRecordTime(schedule, locale, now);
  const separator = locale === 'zh-TW' ? '：' : ': ';
  if (hideDestination) {
    const statusText = status === 'scheduled' ? '' : ` (${m[status]})`;
    const details = `${listTime} · ${m.otherChat}`;
    const summary =
      status === 'pending_approval'
        ? m.pending + separator + details
        : details + statusText;
    return {
      line: `#${ref} ${details}${statusText}`,
      result: { ok: true, summary, status, ref },
    };
  }
  const { action, adapterId, target } = schedule;
  const audience = scheduleMentionAudience(
    store,
    shownIn,
    locale,
    mentionSyntax,
    ownerId,
  );
  const chat = {
    adapterId,
    chatId:
      target.threadId === undefined
        ? target.chatId
        : `${target.chatId}_${target.threadId}`,
  };
  const recipient = store.deliveryAddress(chat);
  const where = compact(
    scheduleChatName(store, chat, locale, recipient?.userId),
  );
  const display = (userId: string) =>
    store.getUserDisplay({ adapterId, userId });
  const reminder =
    action.kind === 'message'
      ? action.mentions
        ? { text: action.text, mentions: action.mentions }
        : prepareReminder(
            action.text,
            schedule.mentions,
            display,
            mentionSyntax,
          )
      : undefined;
  const ids =
    recipient?.kind === 'dm'
      ? [recipient.userId, ...schedule.mentions]
      : schedule.mentions;
  const labels = reminder?.mentions ?? [];
  const names = new Map(
    ids.map((id) => [
      id,
      audience.canShow(id) ? display(id) : audience.placeholder,
    ]),
  );
  for (const { userId, displayName } of labels)
    names.set(
      userId,
      audience.canShow(userId) ? displayName : audience.placeholder,
    );
  const ordinary = reminder ? unlinkedText(reminder.text, labels) : '';
  const handles = ordinary.match(/@[\p{L}\p{N}_]+/gu) ?? [];
  const targets =
    [
      ...new Set([
        ...[...names.values()].map((name) => compact(name || m.unknownUser)),
        ...handles,
      ]),
    ].join(locale === 'zh-TW' ? '、' : ', ') || m.everyone;
  const ranges = reminderEntities(labels);
  const visibleText = audience.content(
    reminder?.text ??
      (action.kind === 'agent'
        ? action.prompt
        : action.kind === 'script'
          ? action.code
          : action.text),
    ranges,
  );
  let content = compact(visibleText);
  if (reminder) {
    const first = ranges[0];
    if (first && !reminder.text.slice(0, first.offset).trim()) {
      const length = audience.canShow(first.userId)
        ? first.length
        : audience.placeholder.length;
      const remainder = visibleText.slice(first.offset + length);
      if (/^[\s:：,，、]+/u.test(remainder))
        content = compact(remainder.replace(/^[\s:：,，、]+/u, '')) || content;
    }
  }
  const time =
    schedule.trigger.kind === 'once'
      ? scheduleRecordTime(schedule, locale, now, true)
      : listTime;
  const description =
    action.kind === 'message'
      ? m.scheduled(time, where, targets, content)
      : action.kind === 'script'
        ? m.script(time, where, action.interpreter, content)
        : m.task(time, where, content);
  let summary = description;
  if (status === 'pending_approval')
    summary =
      m.pending + separator + description.replace(/@(?=[\p{L}\p{N}_])/gu, '＠');
  else if (status !== 'scheduled')
    summary = m[status] + separator + description;
  const line = [
    `#${ref}`,
    listTime,
    targets,
    content,
    action.linkPreview === false ? `(${m.noLinkPreview})` : '',
    status === 'scheduled' ? '' : `(${m[status]})`,
    schedule.failureReason,
  ]
    .filter(Boolean)
    .join(' ');
  return { line, result: { ok: true, summary, status, ref } };
}

/** The text a schedule's action carries: the reminder, the agent prompt or the script code. */
export function scheduleActionText(action: ScheduleRecord['action']) {
  return action.kind === 'message'
    ? action.text
    : action.kind === 'agent'
      ? action.prompt
      : action.code;
}

export function emptyScheduleList(locale: ScheduleLocale) {
  return messages[locale].noSchedules;
}

function compact(text: string) {
  const line = text.replace(/\s+/gu, ' ').trim();
  const characters = Array.from(line);
  return characters.length > 100
    ? characters.slice(0, 100).join('') + '…'
    : line;
}
