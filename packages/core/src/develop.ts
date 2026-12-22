import type { Config } from '@tsugimori/config';
import type {
  ChatRef,
  DevelopActivity,
  DevelopChat,
  DevelopDelivery,
  DevelopJob,
  DevelopJobDetail,
  DevelopJobExchange,
  DevelopJobList,
  DevelopJobListItem,
  DevelopJobPage,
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
  /** The gateway's deployed revision; empty when unknown. */
  revision(): string;
  runners: Pick<
    RunnerHub,
    | 'activeMs'
    | 'capabilities'
    | 'claudeCliSent'
    | 'load'
    | 'offlineSince'
    | 'summaries'
  >;
  store: Store;
}

/** How many runner jobs the list pages read. */
const jobLimit = 200;
/** How many runner jobs the job list and runner page read. */
const jobListLimit = 1000;
/** Ended jobs the runner page lists per runner. */
const recentPerRunner = 10;
const day = 24 * 60 * 60 * 1000;
const rangeMs = { '1d': day, '7d': 7 * day, '30d': 30 * day, all: Infinity };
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
  revision,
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
    const escalation = asked
      ? store
          .jobEvents(record.id, { kinds: ['escalated'] })
          .findLast(({ data }) => data?.questionId === asked.questionId)
      : undefined;
    const escalated = escalation?.data;
    const escalatedText = escalation?.text;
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
    const reason = record.stateReason;
    const slots =
      record.status === 'queued' && reason?.code === 'runner_busy'
        ? /^(\d+)\/(\d+)$/u.exec(reason.detail ?? '')
        : null;
    const resetAt =
      record.status === 'waiting_quota' && reason?.code === 'quota'
        ? Number(reason.detail)
        : NaN;
    const ran = store
      .jobEvents(record.id, { kinds: ['state'] })
      .find(({ data }) => data?.to === 'running');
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
      ranAt: ran?.at ?? null,
      timeoutMs: record.timeoutMs,
      activeMs: runners.activeMs(record),
      branch: record.branch,
      headSha: record.headSha,
      stateReason: record.stateReason?.code ?? null,
      slots: slots ? { used: Number(slots[1]), max: Number(slots[2]) } : null,
      quotaResetAt: Number.isSafeInteger(resetAt) ? resetAt : null,
      deliveryMode: record.request?.delivery ?? delivered?.mode ?? null,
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
            proposal: escalatedText || null,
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

  const runnerList = (): DevelopRunner[] => {
    const quota = Map.groupBy(
      store
        .listRunnerJobs(jobLimit)
        .filter(({ status }) => status === 'waiting_quota'),
      ({ runnerId }) => runnerId,
    );
    return runners.summaries().map((runner) => {
      const load = runners.load(runner.id);
      const capabilities = runners.capabilities(runner.id);
      const claude = capabilities?.agents.find(({ kind }) => kind === 'claude');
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
        backend: capabilities?.backend ?? null,
        claude: claude
          ? {
              login: claude.login,
              account: claude.account ?? null,
              cliVersion: claude.version ?? null,
              cliError: claude.cliError ?? null,
              // A host runner keeps the host's claude: it has no target.
              cliTarget:
                capabilities?.backend === 'host'
                  ? null
                  : (runners.claudeCliSent(runner.id) ?? null),
            }
          : null,
        tools: capabilities
          ? capabilities.tools.map((name) => ({
              name,
              loggedIn: capabilities.loggedInTools.includes(name),
            }))
          : null,
        waitingQuota: quota.get(runner.id)?.length ?? 0,
      };
    });
  };

  const failure = (status: string) => failedStatuses.has(status);

  /** Waiting for an answer, then failures of the last day, then active, then the rest. */
  const listRank = (record: JobRecord, now: number) =>
    record.status === 'waiting_input'
      ? 0
      : failure(record.status) &&
          record.endedAt !== null &&
          now - record.endedAt < day
        ? 1
        : active.has(record.status)
          ? 2
          : 3;

  const exchanges = (record: JobRecord): DevelopJobExchange[] => {
    const events = store.jobEvents(record.id, {
      kinds: ['question', 'reply', 'escalated'],
    });
    const list: (DevelopJobExchange & { id: string })[] = [];
    for (const event of events) {
      const data = event.data ?? {};
      const questionId =
        typeof data.questionId === 'string' ? data.questionId : '';
      if (event.kind === 'question') {
        list.push({
          id: questionId || String(event.seq),
          askedAt: event.at,
          text: event.text,
          options: strings(data.options),
          proposal: null,
          answer: null,
        });
        continue;
      }
      const item = list.findLast(({ id }) => id === questionId);
      if (!item) continue;
      if (event.kind === 'escalated') item.proposal = event.text || null;
      else
        item.answer ??= {
          at: event.at,
          text: event.text,
          by: typeof data.by === 'string' ? data.by : 'owner',
          proposal:
            item.proposal === null
              ? null
              : event.text.trim() === item.proposal.trim()
                ? 'accepted'
                : 'changed',
        };
    }
    return list.map((item) => ({
      askedAt: item.askedAt,
      text: item.text,
      options: item.options,
      proposal: item.proposal,
      answer: item.answer,
    }));
  };

  const listItem = (
    record: JobRecord,
    titles: Map<number, string>,
    projects: Map<number, string | null>,
  ): DevelopJobListItem => ({
    ...job(record, titles),
    project:
      record.ticketId === null ? null : (projects.get(record.ticketId) ?? null),
    recentProgress: store
      .jobEvents(record.id, { kinds: ['progress'], limit: 3 })
      .map(({ at, text }) => ({ at, text })),
  });

  const openCounts = () => {
    const counts = new Map<number, number>();
    for (const { ticketId } of store.ticketQuestions({ status: 'open' }))
      counts.set(ticketId, (counts.get(ticketId) ?? 0) + 1);
    return counts;
  };

  return {
    runners: runnerList,

    jobs(filter, now) {
      const tickets = store.listTickets({});
      const titles = new Map(tickets.map(({ id, title }) => [id, title]));
      const projects = new Map(tickets.map(({ id, project }) => [id, project]));
      const all = store.listRunnerJobs(jobListLimit);
      const inRange = all.filter(
        (record) =>
          active.has(record.status) ||
          now - record.startedAt < rangeMs[filter.range],
      );
      const q = filter.q?.toLowerCase();
      const matches = inRange.filter(
        (record) =>
          (filter.status === undefined ||
            (filter.status === 'failures'
              ? failure(record.status)
              : record.status === filter.status)) &&
          (filter.runner === undefined || record.runnerId === filter.runner) &&
          (filter.ticket === undefined ||
            (filter.ticket === 'none'
              ? record.ticketId === null
              : record.ticketId === filter.ticket)) &&
          (filter.project === undefined ||
            (record.ticketId !== null &&
              projects.get(record.ticketId) === filter.project)) &&
          (q === undefined || record.label.toLowerCase().includes(q)),
      );
      const ranked = matches
        .map((record) => ({ record, rank: listRank(record, now) }))
        .sort(
          (a, b) =>
            a.rank - b.rank ||
            b.record.startedAt - a.record.startedAt ||
            (a.record.id < b.record.id ? 1 : -1),
        );
      const ticketCounts = Map.groupBy(
        inRange.filter(({ ticketId }) => ticketId !== null),
        ({ ticketId }) => ticketId!,
      );
      const count = (status: string) =>
        all.filter((record) => record.status === status).length;
      return {
        jobs: ranked.map(({ record }) => listItem(record, titles, projects)),
        total: inRange.length,
        summary: {
          running: count('running'),
          waitingInput: count('waiting_input'),
          queued: count('queued'),
          waitingQuota: count('waiting_quota'),
          failed: all.filter(
            (record) =>
              failure(record.status) &&
              record.endedAt !== null &&
              now - record.endedAt < day,
          ).length,
        },
        options: {
          runners: [
            ...new Set([
              ...runners.summaries().map(({ id }) => id),
              ...inRange.flatMap(({ runnerId }) =>
                runnerId ? [runnerId] : [],
              ),
            ]),
          ].sort(),
          projects: [
            ...new Set(
              [...ticketCounts.keys()].flatMap((id) => {
                const project = projects.get(id);
                return project ? [project] : [];
              }),
            ),
          ].sort(),
          tickets: [...ticketCounts]
            .map(([id, list]) => ({
              id,
              title: titles.get(id) ?? '',
              count: list.length,
            }))
            .sort((a, b) => b.id - a.id),
          unticketed: inRange.filter(({ ticketId }) => ticketId === null)
            .length,
        },
      } satisfies DevelopJobList;
    },

    job(id) {
      const record = store.getJob(id);
      if (!record || record.provider !== 'runner') return;
      const ticket =
        record.ticketId === null ? undefined : store.getTicket(record.ticketId);
      const titles = new Map(ticket ? [[ticket.id, ticket.title]] : []);
      const result = record.result;
      const delivered = result?.delivery;
      return {
        ...job(record, titles),
        baseSha: record.baseSha,
        progress: store
          .jobEvents(record.id, { kinds: ['progress'] })
          .map(({ at, text }) => ({ at, text })),
        report:
          active.has(record.status) || !result ? null : result.summary || null,
        exchanges: exchanges(record),
        states: store
          .jobEvents(record.id, { kinds: ['state'] })
          .flatMap(({ at, data }) => {
            const to = data?.to;
            if (typeof to !== 'string') return [];
            const reason = data?.reason as
              { code?: unknown; detail?: unknown } | undefined;
            return [
              {
                at,
                to: to as DevelopJobPage['status'],
                reason:
                  typeof reason?.code === 'string'
                    ? {
                        code: reason.code,
                        detail:
                          typeof reason.detail === 'string'
                            ? reason.detail
                            : null,
                      }
                    : null,
              },
            ];
          }),
        files: (result?.diffstat.perFile ?? []).map(
          ({ path, insertions, deletions }) => ({
            path,
            insertions,
            deletions,
          }),
        ),
        commits: (result?.commits ?? []).map(({ sha, subject }) => ({
          sha,
          subject,
        })),
        pr:
          delivered?.url || delivered?.compareUrl
            ? {
                url: delivered.url ?? null,
                number: delivered.url
                  ? pullRequest(delivered.url).number
                  : null,
                compareUrl: delivered.compareUrl ?? null,
              }
            : null,
        siblings:
          record.ticketId === null
            ? []
            : store
                .listTicketJobs(record.ticketId)
                .filter(
                  (other) =>
                    other.id !== record.id && other.provider === 'runner',
                )
                .sort((a, b) => b.startedAt - a.startedAt)
                .map(({ id: other, label, status }) => ({
                  id: other,
                  label,
                  status,
                })),
      } satisfies DevelopJobPage;
    },

    runnerJobs() {
      const titles = new Map(
        store.listTickets({}).map(({ id, title }) => [id, title]),
      );
      const byRunner = Map.groupBy(
        store.listRunnerJobs(jobListLimit),
        ({ runnerId }) => runnerId ?? '',
      );
      return {
        revision: revision(),
        runners: runners.summaries().map(({ id }) => {
          const list = byRunner.get(id) ?? [];
          return {
            runnerId: id,
            live: list
              .filter(({ status }) => active.has(status))
              .reverse()
              .map((record) => job(record, titles)),
            recent: list
              .filter(({ status }) => !active.has(status))
              .sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0))
              .slice(0, recentPerRunner)
              .map((record) => job(record, titles)),
          };
        }),
      };
    },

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
