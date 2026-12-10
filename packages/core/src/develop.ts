import type { Config } from '@tsugimori/config';
import type {
  ChatRef,
  DevelopActivity,
  DevelopChat,
  DevelopDelivery,
  DevelopJob,
  DevelopJobDetail,
  DevelopQuestion,
  DevelopReader,
  DevelopRunner,
  DevelopTicketDetail,
  DevelopTicketSummary,
  JobRecord,
  PlatformAdapter,
} from '@tsugimori/plugin-sdk';
import type { Store, TicketQuestion, TicketRecord } from '@tsugimori/storage';

import { activeJobStatuses } from '@tsugimori/plugin-sdk';
import { parseMirrorId } from '@tsugimori/storage';

import type { RunnerHub } from './runners.ts';

import { jobQuestion } from './jobs.ts';
import { ticketMessages } from './ticket-messages.ts';
import { decisionLog, questionId, reviewFindings } from './tickets.ts';
import { isWebMessage, workChat } from './work-adapter.ts';

interface Dependencies {
  adapter(id: string): PlatformAdapter | undefined;
  config(): Config;
  platformLabel(kind: string): string | undefined;
  runners: Pick<
    RunnerHub,
    'capabilities' | 'load' | 'offlineSince' | 'summaries'
  >;
  store: Store;
}

/** How many runner jobs the list pages read. */
const jobLimit = 200;
/** Failed jobs stay in the side column this long. */
const recentFailureMs = 24 * 60 * 60 * 1000;
/** Messages of a ticket's conversation the ticket page shows. */
const messageLimit = 500;

const failedStatuses = new Set(['failed', 'timed_out', 'interrupted']);
const active = new Set<string>(activeJobStatuses);

const number = (value: unknown) =>
  typeof value === 'number' && Number.isSafeInteger(value) ? value : null;
const strings = (value: unknown) =>
  Array.isArray(value) ? value.map(String) : [];

function pullRequest(url: string) {
  const match = /\/(?:pull|merge_requests)\/(\d+)(?:[/?#]|$)/.exec(url);
  return { url, number: match ? Number(match[1]) : null };
}

/**
 * The admin console's development pages read tickets, their questions and
 * runner jobs straight from the store, so the pages cost no agent turn.
 */
export function developReader({
  adapter,
  config,
  platformLabel,
  runners,
  store,
}: Dependencies): DevelopReader {
  const platformOf = (adapterId: string) => {
    const kind =
      config().platforms.find(({ id }) => id === adapterId)?.kind ?? adapterId;
    return { kind, name: platformLabel(kind) ?? null };
  };

  /** A platform link to a chat, or to one of its messages. */
  const link = (chat: ChatRef, messageId?: string) => {
    const platform = adapter(chat.adapterId);
    const address = platform?.messageLink && store.deliveryAddress(chat);
    if (!address) return null;
    return (
      platform.messageLink!({
        chatId: address.chatId,
        ...(address.threadId !== undefined && { threadId: address.threadId }),
        ...(messageId !== undefined && { messageId }),
      }) ?? null
    );
  };

  const ticketChat = (ticket: TicketRecord): DevelopChat | null => {
    const adapterId = ticket.homeAdapterId ?? ticket.originAdapterId;
    const chatId = ticket.homeAdapterId
      ? ticket.homeChatId
      : ticket.originChatId;
    if (!adapterId || !chatId) return null;
    const ref = { adapterId, chatId };
    const platform = platformOf(adapterId);
    return {
      ...ref,
      platform: platform.kind,
      platformName: platform.name,
      title: store.getChat(ref)?.title ?? chatId,
      url: link(ref),
    };
  };

  const delivery = (ticketId: number): DevelopDelivery => {
    const latest: DevelopDelivery = { merged: null, deployed: null };
    for (const { at, data } of store.ticketEvents({
      ticketId,
      kind: 'delivery',
    })) {
      const stage = data?.stage;
      if (
        (stage === 'merged' || stage === 'deployed') &&
        typeof data?.sha === 'string' &&
        at >= (latest[stage]?.at ?? -Infinity)
      )
        latest[stage] = { at, sha: data.sha };
    }
    return latest;
  };

  const mergedInto = (ticketId: number) => {
    const merged = store
      .ticketEvents({ ticketId, kind: 'merged' })
      .findLast(({ data }) => number(data?.into) !== null);
    return number(merged?.data?.into);
  };

  const question = (
    item: TicketQuestion,
    ticket: TicketRecord,
    chat: DevelopChat | null,
  ): DevelopQuestion => {
    const origin = item.messageRef ? parseMirrorId(item.messageRef) : undefined;
    const messageLink = origin && link(origin, origin.messageId);
    return {
      id: questionId(item.ticketId, item.n),
      ticketId: item.ticketId,
      ticketTitle: ticket.title,
      n: item.n,
      text: item.text,
      proposal: item.proposal,
      options: item.options,
      category: item.category,
      checked: item.checked,
      status: item.status,
      answer: item.answer,
      createdAt: item.createdAt,
      closedAt: item.closedAt,
      link: messageLink ?? chat?.url ?? null,
      platformName: origin
        ? platformOf(origin.adapterId).name
        : (chat?.platformName ?? null),
    };
  };

  const job = (record: JobRecord, titles: Map<number, string>): DevelopJob => {
    const last = store.jobEvents(record.id, { kinds: ['progress'], limit: 1 });
    const asked =
      record.status === 'waiting_input'
        ? jobQuestion(store, record.id)
        : undefined;
    const askedAt = asked
      ? store.jobEvents(record.id, { kinds: ['question'], limit: 1 })[0]?.at
      : undefined;
    const escalated = asked
      ? store
          .jobEvents(record.id, { kinds: ['escalated'] })
          .findLast(({ data }) => data?.questionId === asked.questionId)?.data
      : undefined;
    const escalatedAdapter =
      typeof escalated?.adapterId === 'string' ? escalated.adapterId : null;
    const escalatedMessage = strings(escalated?.messageIds)[0];
    const platform = escalatedAdapter ? adapter(escalatedAdapter) : undefined;
    const questionLink =
      platform?.messageLink && typeof escalated?.chatId === 'string'
        ? (platform.messageLink({
            chatId: escalated.chatId,
            ...(typeof escalated.threadId === 'string' && {
              threadId: escalated.threadId,
            }),
            ...(escalatedMessage && { messageId: escalatedMessage }),
          }) ?? null)
        : null;
    const result = record.result;
    const delivered = result?.delivery;
    return {
      id: record.id,
      label: record.label,
      status: record.status,
      ticketId: record.ticketId,
      ticketTitle:
        record.ticketId === null
          ? null
          : (titles.get(record.ticketId) ??
            store.getTicket(record.ticketId)?.title ??
            null),
      runnerId: record.runnerId,
      startedAt: record.startedAt,
      endedAt: record.endedAt,
      activeMs: record.activeMs,
      branch: record.branch,
      headSha: record.headSha,
      stateReason: record.stateReason?.code ?? null,
      error:
        result?.error?.message ??
        (failedStatuses.has(record.status)
          ? record.output.trim().split('\n').at(-1) || null
          : null),
      lastProgress: last[0] ? { at: last[0].at, text: last[0].text } : null,
      question: asked
        ? {
            text: asked.text,
            options: asked.options ?? [],
            askedAt: askedAt ?? record.startedAt,
            link: questionLink,
            platformName: escalatedAdapter
              ? platformOf(escalatedAdapter).name
              : null,
          }
        : null,
      delivery: delivered
        ? {
            mode: delivered.mode,
            ref: delivered.ref,
            sha: delivered.sha,
            url: delivered.url ?? null,
            compareUrl: delivered.compareUrl ?? null,
            error: delivered.error ?? null,
          }
        : null,
    };
  };

  const summary = (
    ticket: TicketRecord,
    jobs: readonly JobRecord[],
    children: readonly TicketRecord[],
    openQuestions: number,
  ): DevelopTicketSummary => {
    const pr = jobs.find((item) => item.result?.delivery?.url)?.result?.delivery
      ?.url;
    return {
      id: ticket.id,
      title: ticket.title,
      kind: ticket.kind,
      status: ticket.status,
      project: ticket.project,
      parentId: ticket.parentId,
      childIds: children.map(({ id }) => id),
      createdAt: ticket.createdAt,
      updatedAt: ticket.updatedAt,
      chat: ticketChat(ticket),
      delivery: delivery(ticket.id),
      mergedInto: mergedInto(ticket.id),
      openQuestions,
      jobCounts: {
        active: jobs.filter(({ status }) => active.has(status)).length,
        failed: jobs.filter(({ status }) => failedStatuses.has(status)).length,
        waiting: jobs.filter(({ status }) => status === 'waiting_input').length,
      },
      pr: pr ? pullRequest(pr) : null,
      runners: [
        ...new Set(
          jobs.flatMap(({ runnerId }) => (runnerId ? [runnerId] : [])),
        ),
      ],
    };
  };

  const runnerList = (): DevelopRunner[] =>
    runners.summaries().map((runner) => {
      const load = runners.load(runner.id);
      return {
        id: runner.id,
        connected: runner.connected,
        used: load?.used ?? null,
        max: load?.max ?? null,
        offlineSince: runner.connected
          ? null
          : (runners.offlineSince(runner.id) ?? null),
        revision: runner.revision,
        loginExpiresAt:
          runners
            .capabilities(runner.id)
            ?.agents.find(({ loginExpiresAt }) => loginExpiresAt !== undefined)
            ?.loginExpiresAt ?? null,
      };
    });

  const openCounts = () => {
    const counts = new Map<number, number>();
    for (const { ticketId } of store.ticketQuestions({ status: 'open' }))
      counts.set(ticketId, (counts.get(ticketId) ?? 0) + 1);
    return counts;
  };

  return {
    runners: runnerList,

    overview() {
      const tickets = store.listTickets({});
      const titles = new Map(tickets.map(({ id, title }) => [id, title]));
      const jobs = store.listRunnerJobs(jobLimit);
      const byTicket = Map.groupBy(
        jobs.filter(({ ticketId }) => ticketId !== null),
        ({ ticketId }) => ticketId!,
      );
      const children = Map.groupBy(
        tickets.filter(({ parentId }) => parentId !== null),
        ({ parentId }) => parentId!,
      );
      const open = openCounts();
      const summaries = tickets.map((ticket) =>
        summary(
          ticket,
          byTicket.get(ticket.id) ?? [],
          children.get(ticket.id) ?? [],
          open.get(ticket.id) ?? 0,
        ),
      );
      const chats = new Map<string, DevelopTicketSummary['chat'] & {}>();
      for (const { chat } of summaries)
        if (chat)
          chats.set(JSON.stringify([chat.adapterId, chat.chatId]), chat);
      return {
        tickets: summaries,
        projects: [
          ...new Set(
            tickets.flatMap(({ project }) => (project ? [project] : [])),
          ),
        ].sort(),
        chats: [...chats.values()].map(({ adapterId, chatId, title }) => ({
          adapterId,
          chatId,
          title,
        })),
        unticketedJobs: jobs
          .filter(({ ticketId }) => ticketId === null)
          .map((record) => job(record, titles)),
      };
    },

    activity(now) {
      const tickets = store.listTickets({});
      const byId = new Map(tickets.map((ticket) => [ticket.id, ticket]));
      const titles = new Map(tickets.map(({ id, title }) => [id, title]));
      const chats = new Map<number, DevelopChat | null>();
      const chatOf = (ticket: TicketRecord) => {
        if (!chats.has(ticket.id)) chats.set(ticket.id, ticketChat(ticket));
        return chats.get(ticket.id)!;
      };
      const questions = store
        .ticketQuestions({ status: 'open' })
        .flatMap((item) => {
          const ticket = byId.get(item.ticketId);
          return ticket ? [question(item, ticket, chatOf(ticket))] : [];
        })
        .sort((a, b) => a.createdAt - b.createdAt);
      const jobs = store
        .listRunnerJobs(jobLimit)
        .filter(
          ({ status, endedAt }) =>
            active.has(status) ||
            (failedStatuses.has(status) &&
              endedAt !== null &&
              now - endedAt < recentFailureMs),
        )
        .map((record) => job(record, titles));
      const deliveries = tickets.flatMap((ticket) => {
        const stages = delivery(ticket.id);
        const pending =
          (stages.merged && !stages.deployed) ||
          (stages.deployed && ticket.status !== 'done');
        return pending
          ? [
              {
                ticketId: ticket.id,
                title: ticket.title,
                status: ticket.status,
                ...stages,
              },
            ]
          : [];
      });
      return {
        questions,
        jobs,
        deliveries,
        runners: runnerList(),
      } satisfies DevelopActivity;
    },

    ticket(id) {
      const ticket = store.getTicket(id);
      if (!ticket) {
        const latest = store
          .listTickets({})
          .reduce((max, { id: other }) => Math.max(max, other), 0);
        return { missing: { latestId: latest || null } };
      }
      const titles = new Map([[ticket.id, ticket.title]]);
      const records = store.listTicketJobs(ticket.id);
      const children = store.listTickets({ parentId: ticket.id });
      const questions = store.ticketQuestions({ ticketId: ticket.id });
      const chat = ticketChat(ticket);
      const m = ticketMessages(config().locale);
      const agentName = config().name ?? 'tsugimori';
      const parent =
        ticket.parentId === null ? undefined : store.getTicket(ticket.parentId);
      const jobs = records.map((record): DevelopJobDetail => {
        const view = job(record, titles);
        return {
          ...view,
          progress: store
            .jobEvents(record.id, { kinds: ['progress'] })
            .map(({ at, text }) => ({ at, text })),
          report:
            active.has(record.status) || !record.result
              ? null
              : record.result.summary || null,
        };
      });
      const messages = store
        .recentMessages(workChat(ticket.id), {
          limit: messageLimit,
          throughSeq: Number.MAX_SAFE_INTEGER,
          includeRaw: false,
        })
        .filter(({ deleted }) => !deleted)
        .map((message) => ({
          seq: message.seq,
          at: message.metadata?.at ?? message.recordedAt ?? 0,
          direction: message.direction,
          name:
            message.direction === 'outbound'
              ? agentName
              : (message.metadata?.userDisplay ??
                message.displayName ??
                message.userId ??
                ''),
          source: isWebMessage(message.messageId)
            ? ('web' as const)
            : ('platform' as const),
          text: message.text,
        }));
      return {
        ticket: {
          ...summary(
            ticket,
            records,
            children,
            questions.filter(({ status }) => status === 'open').length,
          ),
          closedAt: ticket.closedAt,
          parent: parent
            ? { id: parent.id, title: parent.title, status: parent.status }
            : null,
          children: children.map(({ id: child, title, status }) => ({
            id: child,
            title,
            status,
          })),
          questions: questions.map((item) => question(item, ticket, chat)),
          messages,
          artifacts: store
            .ticketArtifacts(ticket.id)
            .map(({ kind, version, title, body, createdAt }) => ({
              kind,
              version,
              title,
              body,
              createdAt,
            })),
          decisions: decisionLog(store, ticket.id).map(
            ({ autonomous, event, overriddenBy }) => ({
              id: event.seq,
              at: event.at,
              text: event.text,
              autonomous,
              overrides: number(event.data?.overrides),
              overriddenBy: overriddenBy ?? null,
              questions: strings(event.data?.questions),
              handles: strings(event.data?.handles),
            }),
          ),
          plan: store
            .ticketPlan(ticket.id)
            .map(({ position, status, text }) => ({ position, status, text })),
          jobs,
          events: store.ticketEvents({ ticketId: ticket.id }).map((event) => ({
            seq: event.seq,
            at: event.at,
            kind: event.kind,
            text: m.event(event),
          })),
          reviews: reviewFindings(store, ticket.id).map((finding) => ({
            ...finding,
            handledBy: finding.handledBy ?? null,
          })),
        } satisfies DevelopTicketDetail,
      };
    },
  };
}
