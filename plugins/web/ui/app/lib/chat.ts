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

/** How many more chats the list loads each time its end scrolls into view. */
export const chatPageSize = 20;

export const chatSorts = ['activity', 'name', 'pending'] as const;
export type ChatSort = (typeof chatSorts)[number];

export const chatStatuses = ['pending', 'in', 'out'] as const;
export type ChatStatus = (typeof chatStatuses)[number];

/** The chat list's filters and sort, as the URL keeps them. */
export interface ChatListFilters {
  /** A platform kind such as `line`; absent for every platform. */
  platform?: string;
  sort: ChatSort;
  /**
   * One status at a time, as the design's single menu: chats with pending
   * approvals, or chats in or out of the allowlist; absent for every chat.
   */
  status?: ChatStatus;
}

type QueryValue = null | string | readonly (null | string)[] | undefined;
const one = (value: QueryValue) =>
  typeof value === 'string' ? value : undefined;

/**
 * The list filters from URL query values: `platform`, `pending=1` or
 * `allow=in|out`, and `sort=name|pending`. Unknown values fall back to the
 * default.
 */
export function chatListFilters(
  query: Record<string, QueryValue>,
): ChatListFilters {
  const allow = one(query.allow);
  const sort = one(query.sort);
  const platform = one(query.platform);
  const status =
    one(query.pending) === '1'
      ? 'pending'
      : allow === 'in' || allow === 'out'
        ? allow
        : undefined;
  return {
    ...(platform && { platform }),
    ...(status && { status }),
    sort: chatSorts.includes(sort as ChatSort)
      ? (sort as ChatSort)
      : 'activity',
  };
}

/** The URL query of the list filters, leaving out the defaults. */
export function chatListQuery(filters: ChatListFilters) {
  const query: Record<string, string> = {};
  if (filters.platform) query.platform = filters.platform;
  if (filters.status === 'pending') query.pending = '1';
  else if (filters.status) query.allow = filters.status;
  if (filters.sort !== 'activity') query.sort = filters.sort;
  return query;
}

/** Whether any filter narrows the list; the sort does not. */
export function chatListFiltered(filters: ChatListFilters) {
  return Boolean(filters.platform || filters.status);
}

const chatName = (chat: AdminChat) => chat.title || chat.chatId;

function matchesFilters(chat: AdminChat, filters?: ChatListFilters) {
  if (!filters) return true;
  if (filters.platform && chat.platform !== filters.platform) return false;
  switch (filters.status) {
    case 'pending':
      return chat.pendingApprovals > 0;
    case 'in':
      return chat.allowlisted;
    case 'out':
      return !chat.allowlisted;
    default:
      return true;
  }
}

/**
 * The list order. `activity` keeps the API order (newest activity first);
 * `name` sorts by the shown name; `pending` puts the most pending approvals
 * first. Ties keep the activity order.
 */
function sortChats(
  chats: readonly AdminChat[],
  sort: ChatSort,
  locale?: string,
) {
  if (sort === 'activity') return [...chats];
  const rank = new Map(chats.map((chat, index) => [chat, index]));
  const collator = new Intl.Collator(locale, { numeric: true });
  return [...chats].sort(
    (a, b) =>
      (sort === 'name'
        ? collator.compare(chatName(a), chatName(b))
        : b.pendingApprovals - a.pendingApprovals) ||
      rank.get(a)! - rank.get(b)!,
  );
}

/**
 * The chats the list shows: those matching the search and filters in the
 * chosen order, the first `limit` of them, plus the selected chat when it
 * matches but falls beyond the limit.
 */
export function chatPage(
  chats: readonly AdminChat[],
  {
    filters,
    limit,
    locale,
    query,
    selected,
  }: {
    filters?: ChatListFilters;
    limit: number;
    locale?: string;
    query: string;
    selected?: string;
  },
) {
  const matches = sortChats(
    chats.filter(
      (chat) => matchesSearch(chat, query) && matchesFilters(chat, filters),
    ),
    filters?.sort ?? 'activity',
    locale,
  );
  const shown = matches.slice(0, limit);
  const extra = matches.find(
    (chat, index) => index >= limit && chatKey(chat) === selected,
  );
  return {
    shown: extra ? [...shown, extra] : shown,
    total: matches.length,
    rest: Math.max(0, matches.length - limit - (extra ? 1 : 0)),
  };
}

/**
 * Where a scroll container must scroll after older messages were added above
 * the ones in view, so the message the reader was looking at stays put.
 */
export function keptScrollTop(
  before: { scrollHeight: number; scrollTop: number },
  scrollHeight: number,
) {
  return before.scrollTop + (scrollHeight - before.scrollHeight);
}

/** Whether a message list scrolled this close to its end follows new messages. */
export function nearEnd(
  {
    clientHeight,
    scrollHeight,
    scrollTop,
  }: { clientHeight: number; scrollHeight: number; scrollTop: number },
  slack = 80,
) {
  return scrollHeight - scrollTop - clientHeight <= slack;
}

/** The decided card's result markers, as the gateway's `decidedConsoleCard` writes them. */
const resultMarkers = ['✅', '❌', '⌛', '🚫'];

/**
 * The last line of a decided console-only approval card, such as
 * `✅ 已同意 · 月太 · 2026-12-11 11:16`, so it shows while the card is
 * collapsed.
 */
export function resultLine(
  message: Pick<ChatMessage, 'console' | 'deleted' | 'direction' | 'text'>,
) {
  if (message.direction !== 'outbound' || !message.console || message.deleted)
    return;
  const last = message.text.trimEnd().split('\n').at(-1)?.trim() ?? '';
  return resultMarkers.some((marker) => last.startsWith(marker + ' '))
    ? last
    : undefined;
}

/** A member command sent from the console, as the page follows its reply. */
export interface SentCommand {
  /** The newest message sequence before the command was sent. */
  after: number;
  taskId?: string;
}

/**
 * Where a console member command stands: `sent` until the bot answers,
 * `replied` once a console-only reply arrives, `posted` when its task posted
 * in the chat as the command asked, `silent` when it ended without a reply, and
 * `failed` when the task failed. Without a task ID the next console-only
 * reply after the command counts.
 */
export function commandProgress(
  command: SentCommand,
  messages: readonly ChatMessage[],
  tasks: readonly AdminTask[],
): 'failed' | 'posted' | 'replied' | 'sent' | 'silent' {
  const task = command.taskId
    ? tasks.find(({ id }) => id === command.taskId)
    : undefined;
  if (task && ['delivery-unknown', 'failed'].includes(task.status))
    return 'failed';
  const later = messages.filter(
    (message) =>
      message.seq > command.after &&
      message.direction === 'outbound' &&
      !message.deleted,
  );
  // A post in the chat counts only while the command's own task ran.
  const posted =
    task !== undefined &&
    later.some(
      (message) =>
        !message.console &&
        message.recordedAt !== null &&
        message.recordedAt >= (task.startedAt ?? task.createdAt) &&
        message.recordedAt <= (task.finishedAt ?? Infinity),
    );
  if (posted) return 'posted';
  if (later.some((message) => message.console)) return 'replied';
  if (task && taskState(task) === 'silent') return 'silent';
  return 'sent';
}
