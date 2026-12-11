import type {
  AdminChat,
  AdminConversation,
  AdminTask,
  ChatRef,
} from '@tsugimori/plugin-sdk';

import type { ChatMessages } from './i18n-chat.ts';
import type { Tone } from './status.ts';

export type ChatMessage = AdminConversation['messages'][number];

/** The chat page route: `/chats/:adapter/:chat` with URL-encoded IDs. */
export function chatHref({ adapterId, chatId }: ChatRef) {
  return `/chats/${encodeURIComponent(adapterId)}/${encodeURIComponent(chatId)}`;
}

export function taskHref(id: string) {
  return `/task/${encodeURIComponent(id)}`;
}

/** The tasks page filtered to one chat. */
export function chatTasksHref({ adapterId, chatId }: ChatRef) {
  return (
    '/tasks?' + new URLSearchParams({ chat: chatKey({ adapterId, chatId }) })
  );
}

export function chatKey({ adapterId, chatId }: ChatRef) {
  return JSON.stringify([adapterId, chatId]);
}

export function platformName(kind: string) {
  switch (kind) {
    case 'telegram':
      return 'Telegram';
    case 'line':
      return 'LINE';
    default:
      return kind;
  }
}

/** Fresh (5 minutes), today (15 hours, as the design), stale, or no messages. */
export function activity(chat: AdminChat, now: number) {
  if (chat.lastActivity === null) return 'none' as const;
  const age = now - chat.lastActivity;
  if (age <= 5 * 60_000) return 'fresh' as const;
  if (age < 15 * 60 * 60_000) return 'today' as const;
  return 'stale' as const;
}

export function matchesSearch(chat: AdminChat, query: string) {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return [chat.title, chat.chatId, chat.threadId, chat.platform]
    .filter(Boolean)
    .some((value) => value!.toLowerCase().includes(q));
}

/** The status label key of a task: a running task with a pending tool awaits approval. */
export function taskState(
  task: Pick<AdminTask, 'silent' | 'status' | 'tools'>,
) {
  if (
    task.status === 'running' &&
    task.tools.some(({ status }) => status === 'pending-approval')
  )
    return 'approval';
  if (task.status === 'completed' && task.silent) return 'silent';
  return task.status;
}

export function taskTone(state: string): Tone {
  switch (state) {
    case 'sent':
    case 'completed':
      return 'ok';
    case 'running':
    case 'queued':
    case 'sending':
      return 'run';
    case 'approval':
      return 'warn';
    case 'failed':
    case 'delivery-unknown':
      return 'bad';
    case 'silent':
      return 'wait';
    default:
      return 'neutral';
  }
}

/** Seconds below a minute, such as `14.2 秒`; otherwise minutes. */
export function seconds(ms: number, locale: 'en' | 'zh-TW') {
  const zh = locale === 'zh-TW';
  if (ms < 60_000) {
    const value = (ms / 1000).toFixed(1);
    return zh ? `${value} 秒` : `${value}s`;
  }
  const minutes = Math.floor(ms / 60_000);
  const rest = Math.floor((ms % 60_000) / 1000);
  return zh ? `${minutes} 分 ${rest} 秒` : `${minutes}m ${rest}s`;
}

export function compact(value: number) {
  return value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(value);
}

export function cacheHit(
  task: Pick<AdminTask, 'cachedInputTokens' | 'inputTokens'>,
) {
  if (!task.inputTokens || task.cachedInputTokens == null) return;
  return `${Math.round((task.cachedInputTokens / task.inputTokens) * 100)}%`;
}

export interface TimelineItem {
  day?: number;
  message: ChatMessage;
  /** For a bot message: the task whose run sent it. */
  replyTask?: AdminTask;
  /** The tasks this message started. */
  tasks: AdminTask[];
}

/**
 * Messages oldest first, each with the tasks it started and, for a bot
 * message, the task whose run was active when it was sent. `day` marks the
 * first message of each day as a start-of-day time.
 */
export function timeline(
  messages: readonly ChatMessage[],
  tasks: readonly AdminTask[],
  dayOf: (at: number) => string,
) {
  const bySeq = new Map<number, AdminTask[]>();
  for (const task of tasks)
    if (task.sourceSeq != null)
      bySeq.set(task.sourceSeq, [...(bySeq.get(task.sourceSeq) ?? []), task]);
  for (const message of messages) {
    const id = message.trigger?.taskId;
    const task = id && tasks.find((item) => item.id === id);
    if (task && !bySeq.get(message.seq)?.includes(task))
      bySeq.set(message.seq, [...(bySeq.get(message.seq) ?? []), task]);
  }
  const runs = tasks.filter((task) => task.startedAt !== null);
  let lastDay = '';
  return [...messages]
    .sort((a, b) => a.seq - b.seq)
    .map((message): TimelineItem => {
      const at = message.recordedAt;
      const day = at === null ? '' : dayOf(at);
      const first = day !== '' && day !== lastDay;
      if (day) lastDay = day;
      // The latest run that was active when the bot sent the message.
      const replyTask =
        message.direction === 'outbound' && at !== null
          ? runs
              .filter(
                (task) =>
                  at >= task.startedAt! && at <= (task.finishedAt ?? Infinity),
              )
              .sort((a, b) => b.startedAt! - a.startedAt!)[0]
          : undefined;
      return {
        message,
        tasks: bySeq.get(message.seq) ?? [],
        ...(replyTask && { replyTask }),
        ...(first && { day: at! }),
      };
    });
}

/**
 * Whether the owner can re-trigger a message from the console, as the gateway
 * decides it: an inbound message that never triggered, or whose last task
 * failed. `running` while its task runs, `done` after a re-trigger succeeded.
 */
export function retriggerState(
  message: ChatMessage,
  tasks: readonly AdminTask[],
): 'done' | 'no' | 'ready' | 'running' {
  if (
    message.direction !== 'inbound' ||
    message.deleted ||
    message.console ||
    !message.userId
  )
    return 'no';
  const last = [...tasks].sort((a, b) => a.createdAt - b.createdAt).at(-1);
  if (last && ['queued', 'running', 'sending'].includes(last.status))
    return 'running';
  const trigger = message.trigger;
  if (!trigger?.triggered || last?.status === 'failed') return 'ready';
  return trigger.reason === 'manual' ? 'done' : 'no';
}

/** The re-trigger strings of a console catalog. */
type RetriggerMessages = ChatMessages['write']['retrigger'];

/**
 * The confirm dialog before a re-trigger: whose rights the run uses, the
 * `manual` reason (owner authorized outside the allowlist), that old
 * attachments may not download, and for LINE the paid push without a quote.
 */
export function retriggerConfirm(
  r: RetriggerMessages,
  {
    allowlisted,
    line,
    sender,
  }: { allowlisted: boolean; line: boolean; sender: string },
) {
  return {
    title: r.confirmTitle,
    ok: r.button,
    primary: true,
    body: [
      { text: r.who(sender) },
      {
        text: `${r.reason} manual${allowlisted ? '' : r.ownerNote}${r.end}`,
        muted: true,
      },
      { text: r.confirmAttachments, muted: true },
      ...(line ? [{ text: r.confirmLine }] : []),
    ],
  };
}

export interface LaneSegment {
  /** Start and width as percentages of the task's wall time. */
  at: number;
  tone: 'bad' | 'model' | 'ok' | 'run' | 'warn';
  width: number;
}

/**
 * The model and tool swim lanes of a task: each model turn and tool call as a
 * segment of the time from the task's start to its end (or now while it runs).
 */
export function taskLanes(
  task: Pick<
    AdminTask,
    'agentTiming' | 'createdAt' | 'finishedAt' | 'startedAt' | 'tools'
  >,
  now: number,
) {
  const start = task.startedAt ?? task.createdAt;
  const end = task.finishedAt ?? now;
  const wall = Math.max(0, end - start);
  const clamp = (at: number) => Math.min(wall, Math.max(0, at - start));
  const percent = (ms: number) => (wall ? (ms * 100) / wall : 0);
  const place = (from: number, to: number) => ({
    at: percent(clamp(from)),
    width: percent(Math.max(0, clamp(to) - clamp(from))),
  });
  return {
    model: (task.agentTiming?.modelGaps ?? []).map(
      ({ endedAt, startedAt }): LaneSegment => ({
        ...place(startedAt, endedAt),
        tone: 'model',
      }),
    ),
    tools: task.tools.map((tool): LaneSegment => ({
      ...place(tool.startedAt, tool.endedAt ?? end),
      tone:
        tool.status === 'ok'
          ? 'ok'
          : tool.status === 'pending-approval'
            ? 'warn'
            : tool.status === 'error' || tool.status === 'denied'
              ? 'bad'
              : 'run',
    })),
  };
}
