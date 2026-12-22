import type {
  DevelopActivity,
  DevelopChat,
  DevelopJob,
  DevelopJobDetail,
  DevelopQuestion,
  DevelopReader,
  DevelopRunner,
  DevelopTicketDetail,
  DevelopTicketStatus,
  DevelopWriter,
} from '@tsugimori/plugin-sdk';

const minute = 60_000;
const hour = 60 * minute;

const chat: DevelopChat = {
  adapterId: 'chat-main',
  chatId: '-1001234567890',
  platform: 'telegram',
  platformName: 'Telegram',
  title: 'Product team',
  url: 'https://t.me/c/1234567890/1',
};

const requirementsV1 = [
  '**Pain point**: Owners wait several minutes for a CSV export and retry it (msg 101).',
  '**After this ships**: The export arrives within seconds as a file in the chat.',
  '**It adds**: A streaming export; a progress line while it runs.',
  '**It does not do**: Scheduled exports.',
  '',
  '## Scope',
  '',
  '- Stream rows instead of building the file in memory.',
  '- Keep the current column order.',
].join('\n');

const requirementsV2 = [
  '**Pain point**: Owners wait several minutes for a CSV export and retry it (msg 101).',
  '**After this ships**: The export arrives within seconds as a file in the chat, also for 1M rows.',
  '**It adds**: A streaming export; a progress line while it runs; JSON lines as a second format.',
  '**It does not do**: Scheduled exports.',
  '',
  '## Scope',
  '',
  '- Stream rows instead of building the file in memory.',
  '- Keep the current column order.',
  '- Offer JSON lines when the owner asks for it.',
  '',
  '```ts',
  'export async function* rows(query: Query): AsyncIterable<Row> {',
  '  for await (const page of query.pages({ size: 10_000 })) yield* page;',
  '}',
  '```',
].join('\n');

interface FixtureTicket {
  childIds?: number[];
  created: number;
  deployed?: { ago: number; sha: string };
  id: number;
  kind?: 'dev' | 'ops';
  merged?: { ago: number; sha: string };
  mergedInto?: number;
  parentId?: number;
  pr?: number;
  project: string | null;
  status: DevelopTicketStatus;
  title: string;
  updated: number;
}

const ticketList: FixtureTicket[] = [
  {
    id: 42,
    title: 'Stream large CSV exports',
    status: 'in_progress',
    project: 'gateway',
    created: 50 * hour,
    updated: 4 * minute,
    pr: 318,
    childIds: [47],
  },
  {
    id: 45,
    title: 'Answer questions from the admin console',
    status: 'discussing',
    project: 'gateway',
    created: 6 * hour,
    updated: 20 * minute,
  },
  {
    id: 47,
    title: 'Restart the export worker after deploys',
    status: 'todo',
    kind: 'ops',
    project: 'gateway',
    parentId: 42,
    created: 3 * hour,
    updated: 2 * hour,
  },
  {
    id: 39,
    title: 'Retry failed webhook deliveries with backoff',
    status: 'in_progress',
    project: 'webhooks',
    created: 80 * hour,
    updated: 30 * minute,
    merged: { ago: 5 * hour, sha: '9f3c2a17b4e8d6c5a3f2e1d0c9b8a7f6e5d4c3b2' },
    pr: 311,
  },
  {
    id: 36,
    title: 'Show quota in the status command',
    status: 'done',
    project: 'gateway',
    created: 200 * hour,
    updated: 26 * hour,
    merged: { ago: 30 * hour, sha: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678' },
    deployed: {
      ago: 28 * hour,
      sha: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
    },
  },
  {
    id: 38,
    title: 'Keep tunnel rules across restarts',
    status: 'in_progress',
    project: 'tunnel',
    created: 120 * hour,
    updated: 3 * hour,
    merged: { ago: 9 * hour, sha: 'c0ffee1234567890abcdef1234567890abcdef12' },
    deployed: {
      ago: 7 * hour,
      sha: 'c0ffee1234567890abcdef1234567890abcdef12',
    },
  },
  ...Array.from({ length: 6 }, (_, index): FixtureTicket => ({
    id: 20 + index,
    title: `Earlier fix ${index + 1}: tidy chat history paging`,
    status: 'done',
    project: 'gateway',
    created: (300 + index * 20) * hour,
    updated: (40 + index * 10) * hour,
  })),
  {
    id: 31,
    title: 'Voice notes transcription',
    status: 'deferred',
    project: null,
    created: 400 * hour,
    updated: 100 * hour,
  },
  {
    id: 33,
    title: 'Duplicate of the export ticket',
    status: 'dropped',
    project: 'gateway',
    created: 90 * hour,
    updated: 60 * hour,
    mergedInto: 42,
  },
];

type JobBase = Omit<
  DevelopJob,
  'deliveryMode' | 'question' | 'quotaResetAt' | 'ranAt' | 'slots' | 'timeoutMs'
> & {
  question: Omit<NonNullable<DevelopJob['question']>, 'proposal'> | null;
};

/** The fields the job pages added, empty for the development pages' jobs. */
function jobDefaults<T extends JobBase>(job: T) {
  return {
    deliveryMode: null,
    quotaResetAt: null,
    ranAt: job.status === 'queued' ? null : job.startedAt,
    slots: null,
    timeoutMs: 6 * hour,
    ...job,
    question: job.question && { proposal: null, ...job.question },
  };
}

function runnerDefaults(
  runner: Omit<DevelopRunner, 'backend' | 'claude' | 'tools' | 'waitingQuota'>,
): DevelopRunner {
  return {
    backend: 'podman',
    claude: {
      login: 'ok',
      account: null,
      cliVersion: '2.1.354',
      cliTarget: '2.1.354',
      cliError: null,
    },
    tools: [{ name: 'gh', loggedIn: true }],
    waitingQuota: 0,
    ...runner,
  };
}

export function createFixtureDevelop(empty = false) {
  const now = Date.now();
  const at = (ago: number) => now - ago;
  const runners: DevelopRunner[] = (
    empty
      ? []
      : [
          {
            id: 'runner-a',
            connected: true,
            used: 1,
            max: 3,
            offlineSince: null,
            revision: 'b27458a0c1d2e3f4',
            loginExpiresAt: now + 3 * 24 * 60 * minute,
          },
          {
            id: 'runner-b',
            connected: false,
            used: null,
            max: 2,
            offlineSince: at(25 * minute),
            revision: '81ee66e0a1b2c3d4',
            loginExpiresAt: null,
          },
        ]
  ).map(runnerDefaults);
  const questions: DevelopQuestion[] = empty
    ? []
    : [
        {
          id: '#45-Q1',
          ticketId: 45,
          ticketTitle: 'Answer questions from the admin console',
          n: 1,
          options: null,
          text: 'Should a changed answer from the console wake the agent at once?',
          proposal:
            'Yes. It records the answer like a reply in the chat and starts the ticket turn, so the decision log stays the same as in the chat.',
          category: 'no_direction',
          checked: null,
          status: 'open',
          answer: null,
          createdAt: at(3 * hour + 12 * minute),
          closedAt: null,
          link: 'https://t.me/c/1234567890/880',
          platformName: 'Telegram',
        },
        {
          id: '#45-Q2',
          ticketId: 45,
          ticketTitle: 'Answer questions from the admin console',
          n: 2,
          options: [
            {
              label: 'a',
              short: 'Owner only',
              text: 'Only the **owner** identity from Access.',
            },
            {
              label: 'b',
              short: 'Owner + operators',
              text: 'The owner and every operator, who can already approve cards.',
            },
            {
              label: 'c',
              short: 'Anyone signed in',
              text: 'Anyone Access lets in; the console checks nothing else.',
            },
          ],
          text: 'Which owner identity may write?',
          proposal: [
            'Only the **owner** identity from Access. A long proposal still wraps:',
            '',
            '```',
            'curl -X POST https://console.example.test/api/develop/answer -H "content-type: application/json" -d \'{"ticketId":45,"n":2,"action":"accept"}\'',
            '```',
            '',
            'See https://developers.cloudflare.com/cloudflare-one/identity/authorization-cookie/validating-json/ for details.',
          ].join('\n'),
          category: 'security',
          checked: null,
          status: 'open',
          answer: null,
          createdAt: at(40 * minute),
          closedAt: null,
          link: 'https://t.me/c/1234567890/880',
          platformName: 'Telegram',
        },
        {
          id: '#45-Q3',
          ticketId: 45,
          ticketTitle: 'Answer questions from the admin console',
          n: 3,
          options: null,
          text: 'Keep the old pages until they are rebuilt?',
          proposal: 'No; rebuild them on the new console.',
          category: 'no_direction',
          checked: null,
          status: 'accepted',
          answer: null,
          createdAt: at(5 * hour),
          closedAt: at(4 * hour),
          link: null,
          platformName: 'Telegram',
        },
        {
          id: '#45-Q4',
          ticketId: 45,
          ticketTitle: 'Answer questions from the admin console',
          n: 4,
          options: null,
          text: 'Which time zone do labels use?',
          proposal: 'The workspace time zone.',
          category: 'no_direction',
          checked: null,
          status: 'answered',
          answer: 'The workspace zone, with its name.',
          createdAt: at(5 * hour),
          closedAt: null,
          link: null,
          platformName: 'Telegram',
        },
      ];
  const jobs: DevelopJobDetail[] = (
    empty
      ? []
      : ([
          {
            id: '7e624fda-1c2b-4d3e-9f80-a1b2c3d4e5f6',
            label: 'Stream rows from the export query',
            status: 'waiting_input',
            ticketId: 42,
            ticketTitle: 'Stream large CSV exports',
            runnerId: 'runner-a',
            startedAt: at(2 * hour),
            endedAt: null,
            activeMs: 70 * minute,
            branch: 'tsugimori/42-7e624fda',
            headSha: '5d4c3b2a19f8e7d6c5b4',
            stateReason: 'question',
            error: null,
            lastProgress: {
              at: at(18 * minute),
              text: 'Tests pass for 100k rows; asking about the 1M limit',
            },
            question: {
              text: 'The 1M-row export needs 900 MB of temporary disk on the runner. Should I:\n\n1. stream straight to the chat upload, or\n2. keep the temporary file and retry uploads from it?',
              options: ['Stream to the upload', 'Keep a temporary file'],
              askedAt: at(18 * minute),
              link: 'https://t.me/c/1234567890/901',
              platformName: 'Telegram',
            },
            delivery: null,
            progress: [
              {
                at: at(110 * minute),
                text: 'Read the export code and the tests',
              },
              {
                at: at(60 * minute),
                text: 'Rows stream through an async iterator',
              },
              {
                at: at(18 * minute),
                text: 'Tests pass for 100k rows; asking about the 1M limit',
              },
            ],
            report: null,
          },
          {
            id: '3a9b8c7d-0000-4000-8000-000000000001',
            label: 'Measure export memory',
            status: 'failed',
            ticketId: 42,
            ticketTitle: 'Stream large CSV exports',
            runnerId: 'runner-a',
            startedAt: at(9 * hour),
            endedAt: at(8 * hour),
            activeMs: 52 * minute,
            branch: 'tsugimori/42-3a9b8c7d',
            headSha: null,
            stateReason: null,
            error: 'The test database could not start: port 5432 is in use',
            lastProgress: {
              at: at(8 * hour + 5 * minute),
              text: 'Starting the test database',
            },
            question: null,
            delivery: null,
            progress: [
              {
                at: at(8 * hour + 5 * minute),
                text: 'Starting the test database',
              },
            ],
            report:
              '## Result\n\nFailed before the measurement: the test database could not start because **port 5432 is in use**.\n\n```\nError: listen EADDRINUSE: address already in use 127.0.0.1:5432\n    at Server.setupListenHandle [as _listen2] (node:net:1908:16)\n```',
          },
          {
            id: 'b1c2d3e4-0000-4000-8000-000000000002',
            label: 'Backoff for webhook retries',
            status: 'done',
            ticketId: 42,
            ticketTitle: 'Stream large CSV exports',
            runnerId: 'runner-a',
            startedAt: at(30 * hour),
            endedAt: at(27 * hour),
            activeMs: 2 * hour + 5 * minute,
            branch: 'tsugimori/42-b1c2d3e4',
            headSha: '9f3c2a17b4e8d6c5a3f2',
            stateReason: null,
            error: null,
            lastProgress: {
              at: at(27 * hour),
              text: 'Opened the pull request',
            },
            question: null,
            delivery: {
              mode: 'pr',
              ref: 'tsugimori/42-b1c2d3e4',
              sha: '9f3c2a17b4e8d6c5a3f2e1d0c9b8a7f6e5d4c3b2',
              url: 'https://github.com/example/gateway/pull/318',
              compareUrl: null,
              error: null,
            },
            progress: [
              { at: at(29 * hour), text: 'Wrote the retry schedule' },
              { at: at(27 * hour), text: 'Opened the pull request' },
            ],
            report:
              '## Summary\n\nRetries now back off exponentially (1 s, 2 s, 4 s … capped at 5 min).\n\n| Check | Result |\n| --- | --- |\n| Unit tests | 214 passed |\n| Lint | clean |\n\nA very long line to check wrapping: https://github.com/example/gateway/blob/9f3c2a17b4e8d6c5a3f2e1d0c9b8a7f6e5d4c3b2/packages/core/src/webhooks/retry-schedule.ts#L120-L180',
          },
          {
            id: 'c9d8e7f6-0000-4000-8000-000000000003',
            label: 'Check tunnel DNS records',
            status: 'running',
            ticketId: 38,
            ticketTitle: 'Keep tunnel rules across restarts',
            runnerId: 'runner-b',
            startedAt: at(70 * minute),
            endedAt: null,
            activeMs: 44 * minute,
            branch: null,
            headSha: null,
            stateReason: null,
            error: null,
            lastProgress: { at: at(26 * minute), text: 'Listing DNS records' },
            question: null,
            delivery: null,
            progress: [{ at: at(26 * minute), text: 'Listing DNS records' }],
            report: null,
          },
        ] satisfies (JobBase & Pick<DevelopJobDetail, 'progress' | 'report'>)[])
  ).map(jobDefaults);
  const loose: DevelopJob[] = (
    empty
      ? []
      : ([
          {
            id: 'd4e5f6a7-0000-4000-8000-000000000004',
            label: 'Which tables hold webhook state?',
            status: 'done',
            ticketId: null,
            ticketTitle: null,
            runnerId: 'runner-a',
            startedAt: at(6 * hour),
            endedAt: at(5 * hour + 40 * minute),
            activeMs: 18 * minute,
            branch: null,
            headSha: null,
            stateReason: null,
            error: null,
            lastProgress: null,
            question: null,
            delivery: null,
          },
          {
            id: 'e5f6a7b8-0000-4000-8000-000000000005',
            label: 'Disk usage report',
            status: 'running',
            ticketId: null,
            ticketTitle: null,
            runnerId: 'runner-a',
            startedAt: at(12 * minute),
            endedAt: null,
            activeMs: 12 * minute,
            branch: null,
            headSha: null,
            stateReason: null,
            error: null,
            lastProgress: { at: at(2 * minute), text: 'Scanning workspaces' },
            question: null,
            delivery: null,
          },
        ] satisfies JobBase[])
  ).map(jobDefaults);
  const messages = new Map<number, DevelopTicketDetail['messages']>();
  messages.set(45, [
    {
      seq: 1,
      at: at(6 * hour),
      direction: 'inbound',
      name: 'Mira',
      source: 'platform',
      text: 'Can I answer the ticket questions from the console instead of scrolling back in the chat?',
    },
    {
      seq: 2,
      at: at(6 * hour - minute),
      direction: 'outbound',
      name: 'Helper',
      source: 'platform',
      text: 'Opened **#45**. Two questions need you; I listed my proposal for each.',
    },
    {
      seq: 3,
      at: at(25 * minute),
      direction: 'inbound',
      name: 'Mira',
      source: 'web',
      text: 'For Q4: use the workspace zone, and show its name.',
    },
    {
      seq: 4,
      at: at(24 * minute),
      direction: 'outbound',
      name: 'Helper',
      source: 'web',
      text: 'Noted. I will record it as a decision once you answer Q1 and Q2.',
    },
  ]);
  messages.set(42, [
    {
      seq: 1,
      at: at(50 * hour),
      direction: 'inbound',
      name: 'Mira',
      source: 'platform',
      text: 'The CSV export takes forever for big tables.',
    },
    {
      seq: 2,
      at: at(50 * hour - minute),
      direction: 'outbound',
      name: 'Helper',
      source: 'platform',
      text: 'Opened #42 and wrote the requirements.',
    },
  ]);

  const state = { questions, jobs, messages, seq: 100 };
  const summaryOf = (ticket: FixtureTicket) => {
    const ticketJobs = state.jobs.filter(
      ({ ticketId }) => ticketId === ticket.id,
    );
    return {
      id: ticket.id,
      title: ticket.title,
      kind: ticket.kind ?? 'dev',
      status: ticket.status,
      project: ticket.project,
      parentId: ticket.parentId ?? null,
      childIds: ticket.childIds ?? [],
      createdAt: at(ticket.created),
      updatedAt: at(ticket.updated),
      chat,
      delivery: {
        merged: ticket.merged
          ? { at: at(ticket.merged.ago), sha: ticket.merged.sha }
          : null,
        deployed: ticket.deployed
          ? { at: at(ticket.deployed.ago), sha: ticket.deployed.sha }
          : null,
      },
      mergedInto: ticket.mergedInto ?? null,
      openQuestions: state.questions.filter(
        (item) => item.ticketId === ticket.id && item.status === 'open',
      ).length,
      jobCounts: {
        active: ticketJobs.filter(({ status }) =>
          ['queued', 'running', 'waiting_input', 'waiting_quota'].includes(
            status,
          ),
        ).length,
        failed: ticketJobs.filter(({ status }) => status === 'failed').length,
        waiting: ticketJobs.filter(({ status }) => status === 'waiting_input')
          .length,
      },
      pr: ticket.pr
        ? {
            number: ticket.pr,
            url: `https://github.com/example/gateway/pull/${ticket.pr}`,
          }
        : null,
      runners: [
        ...new Set(
          ticketJobs.flatMap(({ runnerId }) => (runnerId ? [runnerId] : [])),
        ),
      ],
    };
  };
  const list = () => (empty ? [] : ticketList);
  /** A job as the list pages get it, without its progress and report. */
  const strip = (job: DevelopJobDetail): DevelopJob => {
    const view: Partial<DevelopJobDetail> = { ...job };
    delete view.progress;
    delete view.report;
    return view as DevelopJob;
  };

  const develop: Omit<DevelopReader, 'job' | 'jobs' | 'runnerJobs'> &
    DevelopWriter = {
    runners: () => runners,
    overview: () => ({
      tickets: list()
        .map(summaryOf)
        .sort((a, b) => b.updatedAt - a.updatedAt),
      projects: empty ? [] : ['gateway', 'tunnel', 'webhooks'],
      chats: empty
        ? []
        : [
            {
              adapterId: chat.adapterId,
              chatId: chat.chatId,
              title: chat.title,
            },
          ],
      unticketedJobs: loose,
    }),
    activity: (): DevelopActivity => ({
      questions: state.questions.filter(({ status }) => status === 'open'),
      jobs: [
        ...state.jobs.filter(({ status }) => status !== 'done').map(strip),
        ...loose.filter(({ status }) => status === 'running'),
      ],
      deliveries: list().flatMap((ticket) => {
        const summary = summaryOf(ticket);
        const pending =
          (summary.delivery.merged && !summary.delivery.deployed) ||
          (summary.delivery.deployed && ticket.status !== 'done');
        return pending
          ? [
              {
                ticketId: ticket.id,
                title: ticket.title,
                status: ticket.status,
                ...summary.delivery,
              },
            ]
          : [];
      }),
      runners,
    }),
    ticket(id) {
      const ticket = list().find((item) => item.id === id);
      if (!ticket) return { missing: { latestId: empty ? null : 47 } };
      const parent =
        ticket.parentId === undefined
          ? undefined
          : list().find((item) => item.id === ticket.parentId);
      const rich = ticket.id === 42 || ticket.id === 45;
      return {
        ticket: {
          ...summaryOf(ticket),
          closedAt: null,
          parent: parent
            ? { id: parent.id, title: parent.title, status: parent.status }
            : null,
          children: (ticket.childIds ?? []).flatMap((child) => {
            const item = list().find(({ id: other }) => other === child);
            return item
              ? [{ id: item.id, title: item.title, status: item.status }]
              : [];
          }),
          questions: state.questions.filter((item) => item.ticketId === id),
          messages: state.messages.get(id) ?? [],
          artifacts: rich
            ? [
                {
                  kind: 'requirements',
                  version: 1,
                  title: `${ticket.title} v1`,
                  body: requirementsV1,
                  createdAt: at(48 * hour),
                },
                {
                  kind: 'requirements',
                  version: 2,
                  title: `${ticket.title} v2`,
                  body: requirementsV2,
                  createdAt: at(20 * hour),
                },
                {
                  kind: 'note',
                  version: 1,
                  title: 'Export sizes',
                  body: 'Largest table: **1.2M rows**, 380 MB as CSV.',
                  createdAt: at(30 * hour),
                },
              ]
            : [],
          decisions: rich
            ? [
                {
                  id: 11,
                  at: at(47 * hour),
                  text: 'Stream with an async iterator instead of building the file.',
                  autonomous: true,
                  overriddenBy: {
                    by: 14,
                    reason: 'The owner wants JSON lines too.',
                  },
                  overrides: null,
                  questions: [],
                  handles: [],
                },
                {
                  id: 14,
                  at: at(21 * hour),
                  text: 'Stream, and offer **JSON lines** as a second format.',
                  autonomous: false,
                  overriddenBy: null,
                  overrides: 11,
                  questions: ['#42-Q1'],
                  handles: ['R12.1'],
                },
                {
                  id: 16,
                  at: at(19 * hour),
                  text: 'Cap a single export at 2M rows.',
                  autonomous: true,
                  overriddenBy: null,
                  overrides: null,
                  questions: [],
                  handles: [],
                },
              ]
            : [],
          plan: rich
            ? [
                {
                  position: 1,
                  status: 'done',
                  text: 'Stream rows through an async iterator',
                },
                {
                  position: 2,
                  status: 'doing',
                  text: 'Upload while streaming',
                },
                { position: 3, status: 'pending', text: 'JSON lines format' },
                { position: 4, status: 'skipped', text: 'Gzip the file' },
              ]
            : [],
          jobs: state.jobs.filter(({ ticketId }) => ticketId === id),
          events: [
            {
              seq: 1,
              at: at(ticket.created),
              kind: 'opened',
              text: `Opened: ${ticket.title} (dev)`,
            },
            ...(rich
              ? [
                  {
                    seq: 5,
                    at: at(48 * hour),
                    kind: 'artifact',
                    text: 'Requirements v1',
                  },
                  {
                    seq: 9,
                    at: at(20 * hour),
                    kind: 'artifact',
                    text: 'Requirements v2',
                  },
                  {
                    seq: 12,
                    at: at(19 * hour),
                    kind: 'review',
                    text: 'Review of the new requirements: 1 finding',
                  },
                  {
                    seq: 15,
                    at: at(2 * hour),
                    kind: 'job_started',
                    text: 'Job started: Stream rows from the export query',
                  },
                ]
              : []),
          ],
          reviews: rich
            ? [
                {
                  id: 'R12.1',
                  problem: 'JSON lines was not discussed with the owner.',
                  blocking: false,
                  handledBy: 'decision: Stream, and offer JSON lines',
                },
                {
                  id: 'R12.2',
                  problem: 'The 2M cap has no source in the conversation.',
                  blocking: true,
                  handledBy: null,
                },
              ]
            : [],
        },
      };
    },
    async answerQuestion({ ticketId, n, action, option, text }) {
      const question = state.questions.find(
        (item) => item.ticketId === ticketId && item.n === n,
      );
      if (!question) return { ok: false, error: 'notFound' };
      if (question.status !== 'open') return { ok: false, error: 'notOpen' };
      const index =
        action === 'option'
          ? (question.options?.findIndex(({ label }) => label === option) ?? -1)
          : undefined;
      if (index === -1) return { ok: false, error: 'invalid' };
      const accepted = action === 'accept' || index === 0;
      question.status = accepted
        ? 'accepted'
        : index === undefined
          ? 'answered'
          : 'changed';
      question.answer =
        action === 'change'
          ? (text ?? null)
          : index
            ? question.options![index]!.text
            : null;
      question.closedAt = question.status === 'answered' ? null : Date.now();
      return { ok: true };
    },
    async replyJob({ jobId }) {
      const job = state.jobs.find(({ id }) => id === jobId);
      if (!job?.question) return { ok: false, error: 'notWaiting' };
      job.question = null;
      job.status = 'running';
      return { ok: true };
    },
    async sendMessage({ ticketId, text }) {
      const list = state.messages.get(ticketId) ?? [];
      list.push(
        {
          seq: ++state.seq,
          at: Date.now(),
          direction: 'inbound',
          name: 'Mira',
          source: 'web',
          text,
        },
        {
          seq: ++state.seq,
          at: Date.now() + 1000,
          direction: 'outbound',
          name: 'Helper',
          source: 'web',
          text: `Got it: “${text}”. I will update the plan.`,
        },
      );
      state.messages.set(ticketId, list);
      return { ok: true };
    },
  };
  return develop;
}
