import type { Config } from '@tsugimori/config';
import type {
  AdminAgentRun,
  AdminChat,
  AdminChatDetails,
  AdminEvent,
  AdminOverview,
  AdminPerson,
  AdminPlatform,
  AdminReader,
  AdminSchedule,
  AdminStandingGrant,
  AdminTask,
  AdminToolCall,
  ChatRef,
  PrincipalRef,
  TaskEvent,
} from '@tsugimori/plugin-sdk';
import type {
  ApprovalRecord,
  ChatRecord,
  ScheduleRecord,
  StandingGrantRecord,
  Store,
  TaskRecord,
  ToolCallRecord,
  TraceSpan,
} from '@tsugimori/storage';

import { defaultRecordsMaxBytes } from '@tsugimori/config';
import { pathId } from '@tsugimori/plugin-sdk';
import { scheduleActionText, scheduleRecordTime } from '@tsugimori/scheduler';
import { isWorkChat, taskTraceLimit } from '@tsugimori/storage';

import type { Tasks } from './tasks.ts';

import { agentTiming } from './agent-timing.ts';
import {
  approvalActionLabel,
  scheduleSummaryText,
} from './approval-messages.ts';
import { cliAdditionsView } from './cli-additions.ts';
import { isConsoleMessage } from './console-adapter.ts';
import { reconstructContext } from './record-context.ts';
import { capToolDetail } from './tool-details.ts';
import { workspaceEditAction } from './workspace-edit.ts';

/** The standing grants and memory a chat's details column reads from workspace files. */
export interface ChatDetailSources {
  egress(chat: ChatRef): { chat: readonly string[]; global: readonly string[] };
  memory(
    chat: ChatRef,
    people: readonly string[],
  ): Promise<{
    chat: readonly string[];
    global: readonly string[];
    people: ReadonlyMap<string, readonly string[]>;
  }>;
  operators(chat: ChatRef): {
    chat: readonly OperatorGrantView[];
    global: readonly OperatorGrantView[];
  };
  packages(chat: ChatRef): {
    base: { apt: readonly string[]; pip: readonly string[] };
    chat: { apt: readonly string[]; pip: readonly string[] };
  };
}

/** An /operator grant: its holder (`chat` or a user key), items and whether it is a system grant. */
export interface OperatorGrantView {
  items: readonly string[];
  system?: boolean;
  target: string;
}

interface Dependencies {
  agentInfo(id: string): {
    failure?: string;
    implementation?: string;
    isDefault: boolean;
    login: 'signed-in' | 'required' | 'unknown';
    model?: string;
    state: 'ready' | 'disabled' | 'error';
  };
  config(): Config;
  details: ChatDetailSources;
  globalMemory(): Promise<readonly string[]>;
  ingress(): AdminOverview['ingress'];
  isOwner(principal: PrincipalRef): boolean;
  platforms(): readonly AdminPlatform[];
  redact?(text: string): string;
  reloadListeners: Set<(event: AdminEvent) => void>;
  route: Tasks['route'];
  store: Store;
  workspace: string;
}

function startOfDay(now: number, timezone: string) {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const day = formatter.format(now);
  let low = now - 36 * 60 * 60 * 1000;
  let high = now;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (formatter.format(middle) === day) high = middle;
    else low = middle + 1;
  }
  return low;
}

const usageKeys = [
  'inputTokens',
  'outputTokens',
  'cachedInputTokens',
  'cacheWriteTokens',
] as const;

function tokenTotals(spans: readonly TraceSpan[]) {
  const totals: Pick<AdminTask, (typeof usageKeys)[number]> = {};
  for (const { attrs } of spans) {
    for (const key of usageKeys) {
      const value = attrs[key];
      if (typeof value === 'number') totals[key] = (totals[key] ?? 0) + value;
    }
  }
  return totals;
}

function taskDetails(
  store: Store,
  task: TaskRecord,
  calls: readonly AdminToolCall[],
  includeRuns = false,
  spans = store.taskTrace(task.id),
): AdminTask {
  const known = new Set(calls.map(({ seq }) => seq));
  const tools = [...calls];
  const toolSeqs = new Map<TraceSpan, number>();
  for (const [index, span] of spans.entries()) {
    if (span.name !== 'tool.run' && span.name !== 'agent.tool') continue;
    const { name, toolCallSeq } = span.attrs;
    if (typeof toolCallSeq === 'number' && known.has(toolCallSeq)) {
      toolSeqs.set(span, toolCallSeq);
      continue;
    }
    if (typeof name !== 'string') continue;
    const seq = -index - 1;
    toolSeqs.set(span, seq);
    tools.push({
      seq,
      name,
      startedAt: span.startedAt,
      endedAt: span.endedAt,
      status: span.status,
      args: null,
      callId: null,
      result: null,
    });
  }
  const agentSpans =
    spans.length === taskTraceLimit ? store.taskAgentSpans(task.id) : spans;
  const usages = agentSpans.filter(
    ({ attrs, name }) => name === 'agent.usage' && attrs.purpose == null,
  );
  const contextTokens = usages.findLast(
    ({ attrs }) => typeof attrs.contextTokens === 'number',
  )?.attrs.contextTokens;
  const error = spans.findLast(({ name }) => name === 'task.failed')?.attrs
    .error;
  return {
    ...task,
    ...(includeRuns && {
      agentRuns: agentSpans
        .filter(
          ({ attrs, name }) =>
            name === 'agent.run' &&
            (!attrs.purpose || attrs.purpose === 'memory'),
        )
        .map((run) => agentRunDetails(run, usages)),
    }),
    agentTiming: agentTiming(spans, toolSeqs),
    silent:
      task.status === 'completed' &&
      spans.some(
        ({ attrs, name }) =>
          name === 'outbound.silent' &&
          attrs.reply === 'silent' &&
          !attrs.fallback,
      ),
    tools: tools.sort(
      (a, b) =>
        a.startedAt - b.startedAt ||
        (a.seq < 0 && b.seq < 0 ? b.seq - a.seq : a.seq - b.seq),
    ),
    ...tokenTotals(usages),
    ...(typeof contextTokens === 'number' && { contextTokens }),
    error: typeof error === 'string' ? error : undefined,
  };
}

function agentRunDetails(
  { attrs, startedAt, endedAt }: TraceSpan,
  usages: readonly TraceSpan[],
): AdminAgentRun {
  const {
    historyChars,
    imageCount,
    instructionsChanged,
    instructionsChars,
    instructionsHash,
    newChars,
    resumed,
    summaryChars,
    toolCount,
    toolsChanged,
    toolsChars,
    toolsHash,
  } = attrs;
  return {
    startedAt,
    ...tokenTotals(
      usages.filter(
        (usage) => usage.startedAt >= startedAt && usage.startedAt <= endedAt,
      ),
    ),
    ...(typeof historyChars === 'number' &&
      typeof imageCount === 'number' &&
      typeof instructionsChars === 'number' &&
      typeof instructionsHash === 'string' &&
      typeof newChars === 'number' &&
      typeof resumed === 'boolean' &&
      typeof summaryChars === 'number' &&
      typeof toolCount === 'number' &&
      typeof toolsChars === 'number' &&
      typeof toolsHash === 'string' && {
        prompt: {
          historyChars,
          imageCount,
          instructionsChars,
          instructionsHash,
          newChars,
          resumed,
          summaryChars,
          toolCount,
          toolsChars,
          toolsHash,
          ...(typeof instructionsChanged === 'boolean' && {
            instructionsChanged,
          }),
          ...(typeof toolsChanged === 'boolean' && { toolsChanged }),
        },
      }),
  };
}

function groupCalls(calls: readonly ToolCallRecord[]) {
  const groups = new Map<string, ToolCallRecord[]>();
  for (const call of calls) {
    const group = groups.get(call.taskId);
    if (group) group.push(call);
    else groups.set(call.taskId, [call]);
  }
  return groups;
}

function summarizeCall({
  args,
  endedAt,
  name,
  seq,
  startedAt,
  status,
}: ToolCallRecord): AdminToolCall {
  let parsed: unknown;
  if (args !== null) {
    try {
      parsed = JSON.parse(args);
    } catch {
      // A recorded argument can be truncated in the middle of its JSON.
    }
  }
  const first =
    parsed && typeof parsed === 'object'
      ? Object.entries(parsed).find(
          ([, value]) => value === null || typeof value !== 'object',
        )
      : undefined;
  const preview =
    first && `${first[0]}: ${String(first[1])}`.replace(/\s+/g, ' ');
  return {
    args: null,
    callId: null,
    endedAt,
    name,
    result: null,
    seq,
    startedAt,
    status,
    ...(preview && {
      argsPreview: preview.length > 160 ? preview.slice(0, 159) + '…' : preview,
    }),
  };
}

/** Ticket references in recorded `ticket.*` arguments, which may be truncated. */
const ticketArgPattern = /"(?:ticket|from|into|parent)"\s*:\s*"?#?([1-9]\d*)/g;

/**
 * The tickets a task belongs to: its work chat, the runner jobs it started,
 * its triggering message, and the ticket references in its `ticket.*` calls.
 */
function taskTickets(
  store: Store,
  task: TaskRecord,
  calls: readonly ToolCallRecord[],
) {
  const ids = new Set<number>(store.taskJobTickets(task.id));
  if (isWorkChat(task) && /^[1-9]\d*$/.test(task.chatId))
    ids.add(Number(task.chatId));
  const source = store.getMessage(
    task,
    task.sourceMessageId,
    task.sourceChatId ?? '',
    false,
  );
  if (source?.ticketId != null) ids.add(source.ticketId);
  for (const { args, name } of calls) {
    if (!name.startsWith('ticket.') || args === null) continue;
    for (const [, id] of args.matchAll(ticketArgPattern)) ids.add(Number(id));
  }
  return [...ids]
    .sort((a, b) => a - b)
    .flatMap((id) => {
      const ticket = Number.isSafeInteger(id) ? store.getTicket(id) : undefined;
      return ticket ? [{ id, title: ticket.title }] : [];
    });
}

/** The display name of the person who sent the task's triggering message. */
function taskSender(store: Store, task: TaskRecord) {
  const source = store.getMessage(
    task,
    task.sourceMessageId,
    task.sourceChatId ?? '',
    false,
  );
  return source?.direction === 'inbound' && source.userId
    ? (store.getUserDisplay({
        adapterId: task.adapterId,
        userId: source.userId,
      }) ?? null)
    : null;
}

export function adminReader({
  agentInfo,
  config,
  details,
  globalMemory,
  isOwner,
  reloadListeners,
  platforms,
  redact,
  ingress,
  route,
  store,
  workspace,
}: Dependencies): AdminReader {
  function showTool({
    approvalId,
    args,
    result,
    ...tool
  }: AdminToolCall & { approvalId?: string | null }): AdminToolCall {
    const limit = config().web?.toolDetails?.maxChars ?? 4000;
    const continuation =
      tool.name === workspaceEditAction && approvalId
        ? store.getApproval(approvalId)?.continuation
        : undefined;
    const diff =
      continuation?.kind === 'tool'
        ? continuation.workspaceEdit?.diffs.join('\n\n')
        : undefined;
    return {
      ...tool,
      args: args === null ? null : capToolDetail(args, limit),
      ...(diff !== undefined && { diff: redact?.(diff) ?? diff }),
      result: result === null ? null : capToolDetail(result, limit),
    };
  }

  const chatDetails = (
    chat: ChatRecord,
    now: number,
    currentRoute = route(chat, chat),
  ): AdminChat => {
    const {
      activeTasks,
      preview,
      lastTask,
      latestSeq,
      messageCount,
      messageTime,
      pendingApprovals,
      threadId,
    } = store.adminChatActivity(chat, now);
    const { agentId, isDefault, model, thinking, serviceTier, selected } =
      currentRoute;
    const summary = store.getSummary(chat);
    const lastActivity = Math.max(
      messageTime ?? 0,
      lastTask?.finishedAt ?? 0,
      lastTask?.startedAt ?? 0,
      lastTask?.createdAt ?? 0,
    );
    return {
      ...chat,
      platform:
        config().platforms.find(({ id }) => id === chat.adapterId)?.kind ??
        chat.adapterId,
      threadId,
      activeTasks,
      preview: preview && {
        sender: preview.sender,
        text: (() => {
          const text = [...preview.text.replace(/\s+/g, ' ').trim()];
          return text.length > 80
            ? text.slice(0, 79).join('') + '…'
            : text.join('');
        })(),
      },
      lastTaskStatus: lastTask?.status ?? null,
      lastActivity: lastActivity || null,
      latestSeq,
      messageCount,
      pendingApprovals,
      route: {
        agentId,
        model: model.value ?? selected?.defaults?.model,
        thinking: thinking.value,
        serviceTier: serviceTier.value,
        isDefault,
      },
      summary: summary?.throughSeq
        ? { throughSeq: summary.throughSeq, updatedAt: summary.updatedAt }
        : null,
    };
  };
  const getChat = (ref: ChatRef, now: number) => {
    const chat = store.getChat(ref);
    return chat && chatDetails(chat, now);
  };
  const person = ({ adapterId, userId }: PrincipalRef): AdminPerson => ({
    adapterId,
    userId,
    display: store.getUserDisplay({ adapterId, userId }) ?? null,
    owner: isOwner({ adapterId, userId }),
  });
  const scheduleDetails = (
    schedule: ScheduleRecord,
    approvedAt: ReadonlyMap<string, number>,
  ): AdminSchedule => ({
    id: schedule.id,
    adapterId: schedule.adapterId,
    chatId: schedule.chatId,
    action: schedule.action.kind,
    title: scheduleActionText(schedule.action),
    ...(schedule.action.kind === 'script' && {
      scriptRuns: store
        .adminScheduleScriptRuns(schedule.id, 10)
        .map(({ dueAt, finishedAt, script, startedAt }) => ({
          dueAt,
          exitCode: script.exitCode,
          failures: script.failures,
          finishedAt,
          notice: script.notice ?? null,
          result: script.result,
          startedAt,
          stderr: script.stderr,
          stdout: script.stdout,
        })),
    }),
    kind: schedule.trigger.kind,
    nextDueAt: schedule.nextDueAt,
    when: scheduleRecordTime(schedule, config().locale, Date.now()),
    lastRun: store.adminLastScheduleRun(schedule.id),
    status: schedule.status,
    failureReason: schedule.failureReason ?? null,
    createdBy: person({
      adapterId: schedule.adapterId,
      userId: schedule.createdBy,
    }),
    deliveryApproval: schedule.deliveryApprovedBy
      ? {
          by: person({
            adapterId: schedule.adapterId,
            userId: schedule.deliveryApprovedBy,
          }),
          at: approvedAt.get(schedule.id) ?? null,
          revoked: schedule.operatorDeliveryApproval === 'revoked',
        }
      : null,
    target: {
      chatId: schedule.target.chatId,
      threadId: schedule.target.threadId ?? null,
      title:
        store.getChat({
          adapterId: schedule.adapterId,
          chatId: schedule.target.chatId,
        })?.title ?? null,
    },
  });
  const schedulesDetails = (records: readonly ScheduleRecord[]) => {
    const approvedAt = store.adminScheduleApprovals(
      records.flatMap(({ deliveryApprovedBy, id }) =>
        deliveryApprovedBy ? [id] : [],
      ),
    );
    return records.map((record) => scheduleDetails(record, approvedAt));
  };
  /** Matches a user key, such as `telegram:123`, to a configured platform. */
  const keyPerson = (key: string) => {
    for (const { id } of config().platforms) {
      const prefix = pathId(id) + ':';
      if (key.startsWith(prefix))
        return person({ adapterId: id, userId: key.slice(prefix.length) });
    }
  };
  const standingGrants = (chat: ChatRef) => {
    const grants: AdminStandingGrant[] = [];
    const unreadable: AdminChatDetails['unreadable'][number][] = [];
    const records = new Map<string, StandingGrantRecord>();
    for (const record of store.listStandingGrantRecords([null, chat]))
      records.set(
        JSON.stringify([
          record.kind,
          record.scope ? 'chat' : 'global',
          record.subject,
        ]),
        record,
      );
    const granted = (
      kind: AdminStandingGrant['kind'],
      scope: AdminStandingGrant['scope'],
      subject: string,
    ) => {
      const record = records.get(JSON.stringify([kind, scope, subject]));
      return record
        ? { at: record.grantedAt, by: person(record.grantedBy) }
        : null;
    };
    const read = <T>(
      source: AdminChatDetails['unreadable'][number],
      load: () => T,
    ) => {
      try {
        return load();
      } catch {
        unreadable.push(source);
      }
    };
    const domains = read('egress', () => details.egress(chat));
    const packages = read('packages', () => details.packages(chat));
    const operators = read('operators', () => details.operators(chat));
    let scheduleApprovals: ScheduleRecord[] | undefined;
    for (const scope of ['global', 'chat'] as const) {
      for (const name of domains?.[scope] ?? [])
        grants.push({
          kind: 'egress',
          scope,
          name,
          granted: granted('egress', scope, name),
        });
      const manifest = packages?.[scope === 'global' ? 'base' : 'chat'];
      for (const manager of ['apt', 'pip'] as const)
        for (const name of manifest?.[manager] ?? [])
          grants.push({
            kind: 'package',
            scope,
            manager,
            name,
            granted: granted('package', scope, `${manager}:${name}`),
          });
      for (const grant of operators?.[scope] ?? []) {
        const holder =
          grant.target === 'chat' ? undefined : keyPerson(grant.target);
        const schedules =
          !grant.system &&
          grant.items.some((item) => item === 'schedules' || item === '*') &&
          !grant.items.includes('-schedules')
            ? (scheduleApprovals ??= store.listOperatorSchedules()).filter(
                (schedule) =>
                  schedule.status === 'active' &&
                  schedule.operatorDeliveryApproval === 'approved' &&
                  schedule.deliveryApprovedBy &&
                  (scope === 'global' ||
                    (schedule.adapterId === chat.adapterId &&
                      schedule.chatId === chat.chatId)) &&
                  (holder
                    ? holder.adapterId === schedule.adapterId &&
                      holder.userId === schedule.deliveryApprovedBy
                    : grant.target === 'chat'),
              ).length
            : undefined;
        grants.push({
          kind: 'operator',
          scope,
          name: holder?.userId ?? grant.target,
          ...(holder && { person: holder }),
          items: [...grant.items].sort(),
          ...(grant.system && { system: true }),
          ...(schedules !== undefined && { schedules }),
          granted: granted(
            'operator',
            scope,
            (grant.system ? 'system:' : '') + grant.target,
          ),
        });
      }
    }
    return { grants, unreadable };
  };
  /**
   * What an approval asks for as the console shows it. A pending schedule
   * approval is worded now, with times relative to now, and with the reject
   * confirmation's wording; an ended one shows the sentence written when it
   * ended. Until the sweep marks one that is past its expiry, it reads with
   * dates as that sentence will.
   */
  const approvalSummaries = (approval: ApprovalRecord, now: number) => {
    const parts = approval.scheduleSummary;
    const pending =
      approval.status === 'pending' &&
      (approval.expiresAt === null || approval.expiresAt > now);
    if (!parts || (!pending && approval.summary))
      return { summary: approval.summary ?? null };
    const { locale, timezone } = config();
    if (!pending)
      return {
        summary: scheduleSummaryText(parts, {
          absolute: true,
          locale,
          now: approval.expiresAt ?? now,
          timezone,
        }),
      };
    const options = { locale, now, timezone };
    return {
      summary: scheduleSummaryText(parts, options),
      confirmSummary: scheduleSummaryText(parts, { ...options, confirm: true }),
    };
  };
  /** A chat's current approvals with their expiry, arguments and task. */
  const approvalDetails = (records: readonly ApprovalRecord[], now: number) => {
    const calls = store.taskToolCalls([
      ...new Set(records.map(({ taskId }) => taskId)),
    ]);
    const byApproval = new Map(
      calls
        .filter(({ approvalId }) => approvalId !== null)
        .map((call) => [call.approvalId, call]),
    );
    return records.map((approval) => {
      const call = byApproval.get(approval.id);
      return {
        adapterId: approval.adapterId,
        chatId: approval.chatId,
        id: approval.id,
        action: approval.action,
        actionLabel: approvalActionLabel(approval, config().locale),
        status:
          approval.status === 'pending' &&
          approval.expiresAt !== null &&
          approval.expiresAt <= now
            ? 'expired'
            : approval.status,
        requestedAt: approval.requestedAt,
        requester: approval.requester,
        requesterDisplay:
          store.getUserDisplay({
            adapterId: approval.adapterId,
            userId: approval.requester,
          }) ?? null,
        resource: approval.resource,
        decidedAt: approval.decidedAt,
        decidedBy: approval.decidedBy,
        decidedByDisplay: approval.decidedBy
          ? (store.getUserDisplay({
              adapterId: approval.adapterId,
              userId: approval.decidedBy,
            }) ?? null)
          : null,
        decidedVia: approval.decidedVia ?? null,
        expiresAt: approval.expiresAt,
        failureReason: approval.failureReason ?? null,
        imagePath: approval.imagePath ?? null,
        ...approvalSummaries(approval, now),
        taskId: approval.taskId,
        args: call ? showTool(call).args : null,
      };
    });
  };
  return {
    globalMemory,
    chatDetails: async (ref) => {
      ref = store.resolveChat(ref);
      const chat = store.getChat(ref);
      if (!chat) return;
      const members = store.adminChatMembers(ref);
      const { grants, unreadable } = standingGrants(ref);
      let memory: Awaited<ReturnType<ChatDetailSources['memory']>> | undefined;
      try {
        memory = await details.memory(
          ref,
          members.map(({ userId }) => userId),
        );
      } catch {
        unreadable.push('memory');
      }
      return {
        allowlisted: chat.allowlisted,
        grants,
        members: members.map((member) => ({
          ...person({ adapterId: ref.adapterId, userId: member.userId }),
          display: member.display,
          lastSeen: member.lastSeen,
          messages: member.messages,
          memory: memory?.people.get(member.userId) ?? [],
        })),
        memory: { chat: memory?.chat ?? [], global: memory?.global ?? [] },
        allowlistLog: store
          .listAllowlistChanges(ref, 50)
          .map(({ added, at, by, cancelledApprovals, source }) => ({
            added,
            at,
            by: person(by),
            cancelledApprovals,
            source,
          })),
        unreadable,
      };
    },
    subscribe: (listener) => {
      const unsubscribe = store.subscribeAdmin?.(listener);
      reloadListeners.add(listener);
      return () => {
        reloadListeners.delete(listener);
        unsubscribe?.();
      };
    },
    agents: (now) => {
      const { agents, timezone } = config();
      const since = startOfDay(now, timezone);
      const chatCounts = new Map<string, number>();
      for (const chat of store.listPlatformChats()) {
        if (chat.migratedToChatId !== null) continue;
        const { agentId } = route(chat, chat);
        if (agentId)
          chatCounts.set(agentId, (chatCounts.get(agentId) ?? 0) + 1);
      }
      return agents
        .map(({ id, kind }) => {
          const info = agentInfo(id);
          const activity = store.adminAgentActivity(id, since, now);
          return {
            ...info,
            ...activity,
            id,
            implementation: info.implementation ?? kind,
            chats: chatCounts.get(id) ?? 0,
            recent: activity.recent.map((task) => {
              const chat = getChat(task, now);
              return {
                adapterId: task.adapterId,
                chatId: task.chatId,
                chatTitle: chat?.title ?? task.chatId,
                threadId: chat?.threadId ?? null,
                status: task.status,
                id: task.id,
                createdAt: task.createdAt,
                startedAt: task.startedAt,
                durationMs:
                  task.startedAt !== null && task.finishedAt !== null
                    ? task.finishedAt - task.startedAt
                    : null,
              };
            }),
          };
        })
        .sort(
          (a, b) =>
            Number(b.active > 0) - Number(a.active > 0) ||
            (b.lastActivity ?? 0) - (a.lastActivity ?? 0),
        );
    },
    workspace: () => {
      const { locale, name, timezone } = config();
      return { locale, name, timezone };
    },
    chats: () => {
      const now = Date.now();
      // Sorted by the same `lastActivity` the list shows, newest first, across
      // platforms; chats without activity go last.
      return store
        .listPlatformChats()
        .map((chat) => chatDetails(chat, now))
        .sort(
          (a, b) =>
            (b.lastActivity ?? 0) - (a.lastActivity ?? 0) ||
            a.adapterId.localeCompare(b.adapterId) ||
            a.chatId.localeCompare(b.chatId),
        );
    },
    pendingApprovals: (now) => store.countPendingApprovals(now),
    overview: (now, agentId) => {
      const chats = store
        .listAdminOverviewChats()
        .map((chat) => ({ chat, currentRoute: route(chat, chat) }))
        .filter(
          ({ currentRoute }) => !agentId || currentRoute.agentId === agentId,
        );
      return {
        chats: chats
          .slice(0, 200)
          .map(({ chat, currentRoute }) =>
            chatDetails(chat, now, currentRoute),
          ),
        platforms: platforms(),
        ingress: ingress(),
        tasks: store.adminTaskStates(),
        records: {
          ...store.recordUsage(),
          maxBytes: config().records?.maxBytes ?? defaultRecordsMaxBytes,
        },
        totals: {
          chats: chats.length,
          ...store.adminTaskCounts(startOfDay(now, config().timezone), now),
        },
      };
    },
    chat: (ref, before) => {
      ref = store.resolveChat(ref);
      const now = Date.now();
      const chat = getChat(ref, now);
      if (!chat) return;
      const window = store.listChatMessages(ref, before);
      const decisions = store.triggerHistory(window.map(({ seq }) => seq));
      const oldest = window.length === 100 ? window.at(-1) : undefined;
      const page = store.adminChatTasks(ref, {
        before,
        oldestSeq: oldest?.seq,
        oldestTime: oldest?.recordedAt,
      });
      const calls = groupCalls(
        store.taskToolCalls(
          page.map(({ id }) => id),
          'args',
        ),
      );
      const approvals = approvalDetails(
        store.adminChatApprovals(ref, now, 20),
        now,
      );
      return {
        chat,
        messages: window.map((message) => {
          const triggers = decisions.get(message.seq);
          return {
            ...message,
            ...(isConsoleMessage(message.messageId) && { console: true }),
            trigger: triggers?.at(-1),
            ...(triggers && { triggers }),
          };
        }),
        older: oldest?.seq,
        approvals: approvals.filter(({ status }) => status === 'pending'),
        recentApprovals: approvals.filter(({ status }) => status !== 'pending'),
        schedules: schedulesDetails(store.adminChatSchedules(ref, 20)),
        taskCount: store.adminChatTaskCount(ref),
        tasks: page.map((task) => ({
          ...taskDetails(
            store,
            task,
            (calls.get(task.id) ?? []).map(summarizeCall),
          ),
          sourceSeq: task.sourceSeq,
        })),
      };
    },
    approvals: (recentLimit) => {
      const now = Date.now();
      const records = store.listApprovals(now, recentLimit);
      const calls = store.taskToolCalls([
        ...new Set(records.map(({ taskId }) => taskId)),
      ]);
      const byApproval = new Map(
        calls
          .filter(({ approvalId }) => approvalId !== null)
          .map((call) => [call.approvalId, call]),
      );
      return {
        approvals: records.map((approval) => ({
          action: approval.action,
          adapterId: approval.adapterId,
          approverId: approval.approverId,
          chatId: approval.chatId,
          decidedAt: approval.decidedAt,
          decidedBy: approval.decidedBy,
          expiresAt: approval.expiresAt,
          failureReason: approval.failureReason,
          id: approval.id,
          imagePath: approval.imagePath,
          promptMessageId: approval.promptMessageId,
          requestedAt: approval.requestedAt,
          requester: approval.requester,
          resource: approval.resource,
          summary: approvalSummaries(approval, now).summary,
          taskId: approval.taskId,
          status:
            approval.status === 'pending' &&
            approval.expiresAt !== null &&
            approval.expiresAt <= now
              ? 'expired'
              : approval.status,
          args: byApproval.has(approval.id)
            ? showTool(byApproval.get(approval.id)!).args
            : undefined,
          chat: getChat(approval, now),
          requesterDisplay: store.getUserDisplay({
            ...approval,
            userId: approval.requester,
          }),
        })),
        grants: store.listGrants(),
      };
    },
    tasks: (filter) =>
      store.adminTasks(
        filter,
        new Map(config().platforms.map(({ id, kind }) => [id, kind])),
      ),
    toolCall: (taskId, seq) => {
      const record = store.adminToolCall(taskId, seq);
      if (!record) return;
      const {
        name,
        args,
        result,
        status,
        callId,
        startedAt,
        endedAt,
        approvalId,
      } = record;
      return showTool({
        name,
        approvalId,
        args,
        result,
        status,
        callId,
        startedAt,
        endedAt,
        seq,
      });
    },
    messageRaw: (ref, seq) => store.messageRaw(ref, seq),
    task: async (taskId) => {
      const task = store.getTask(taskId);
      if (!task) return;
      const execution = store.getTaskExecution(taskId);
      const calls = store.taskToolCalls([taskId]);
      const turn = store.taskTurn(taskId);
      const detailedTask = {
        ...taskDetails(store, task, calls.map(showTool), true),
        ...(turn !== undefined && { turn }),
      };
      const bySeq = new Map(detailedTask.tools.map((call) => [call.seq, call]));
      const events: TaskEvent[] = [];
      const stored = store.getTaskEvents(taskId);
      let lastSeq = 0;
      for (const event of stored) {
        lastSeq = event.seq;
        // Shown in its own section.
        if (event.kind === 'cli-additions') continue;
        if (event.kind === 'tool') {
          events.push({ ...event, tool: bySeq.get(event.data.toolSeq) });
          bySeq.delete(event.data.toolSeq);
        } else events.push(event);
      }
      // Calls created by older builds or by a post-task approval still belong in the transcript.
      for (const tool of bySeq.values()) {
        events.push({
          kind: 'tool',
          at: tool.startedAt,
          seq: ++lastSeq,
          data: { toolSeq: tool.seq },
          tool,
        });
      }
      events.sort((a, b) => a.at - b.at || a.seq - b.seq);
      const cliAdditions = cliAdditionsView(store, stored);
      return {
        ...execution,
        task: detailedTask,
        pruned: execution?.pruned ?? false,
        tickets: taskTickets(store, task, calls),
        sender: taskSender(store, task),
        events,
        trigger:
          task.purpose === 'memory' ? undefined : store.triggerForTask(task),
        context: execution
          ? await reconstructContext(store, workspace, task, execution)
          : [],
        ...(cliAdditions && { cliAdditions }),
      };
    },
    trace: (taskId) => {
      const task = store.getTask(taskId);
      const chat = task && getChat(task, Date.now());
      if (!task || !chat) return;
      const own = store.taskTrace(taskId);
      return {
        chat,
        task: taskDetails(
          store,
          task,
          store.taskToolCalls([taskId]).map(showTool),
          true,
          own,
        ),
        // With the spans of the runner jobs the task started, such as each
        // send, edit, and deletion of their progress messages.
        spans: [...own, ...store.taskJobTrace(taskId)].sort(
          (a, b) => a.startedAt - b.startedAt,
        ),
      };
    },
    schedules: () => {
      const now = Date.now();
      return {
        schedules: schedulesDetails(store.listAdminSchedules()).map(
          (schedule) => ({ ...schedule, chat: getChat(schedule, now) }),
        ),
      };
    },
  };
}
