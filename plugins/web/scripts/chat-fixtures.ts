import type {
  AdminChat,
  AdminChatDetails,
  AdminConversation,
  AdminPerson,
  AdminSchedule,
  AdminScheduleScriptRun,
  AdminTask,
  TriggerReason,
} from '@tsugimori/plugin-sdk';

/**
 * Chat page fixtures: a Telegram family group with every message state, a LINE
 * group that is not allowlisted, a new group without messages, a group with a
 * decided console-only approval card, and quiet groups that fill the list
 * beyond its first pages.
 */
const minute = 60_000;

type Approval = NonNullable<AdminConversation['recentApprovals']>[number];

export function chatFixtures(now: number) {
  const person = (
    userId: string,
    display: string,
    owner = false,
  ): AdminPerson => ({
    adapterId: 'telegram',
    userId,
    display,
    owner,
  });
  const people = {
    me: person('51234098', '月太', true),
    mom: person('60211873', '媽媽', false),
    dad: person('60211902', '爸爸', false),
    sis: person('71893340', '小晴', false),
    aunt: person('58830127', '阿姨', false),
  };
  const line = (userId: string, display: string): AdminPerson => ({
    adapterId: 'line',
    userId,
    display,
    owner: false,
  });
  const kob = line('U4b1e9c07d2a35f8e6b0c1d2e3f4a5b6c', '小林');
  const amy = line('U9d0c3b2a1f8e7d6c5b4a39281706f5e4', 'Amy');
  const joyce = line('U2a7f6e5d4c3b2a1908f7e6d5c4b3a291', 'Joyce');

  /** A decided, expired or withdrawn approval of a chat. */
  const decided = (
    room: Pick<AdminChat, 'adapterId' | 'chatId'>,
    action: string,
    actionLabel: string,
    requester: AdminPerson,
    fields: Partial<Approval> & Pick<Approval, 'status'>,
  ): Approval => ({
    adapterId: room.adapterId,
    chatId: room.chatId,
    id: `apr_done_${++decidedCount}`,
    action,
    actionLabel,
    requester: requester.userId,
    requesterDisplay: requester.display,
    requestedAt: (fields.decidedAt ?? now) - 3 * minute,
    expiresAt: null,
    decidedAt: null,
    decidedBy: null,
    decidedVia: null,
    taskId: `t_done_${decidedCount}`,
    resource: { type: 'chat', adapterId: room.adapterId, chatId: room.chatId },
    ...fields,
  });
  let decidedCount = 0;

  const base = {
    activeTasks: [],
    lastTaskStatus: 'sent',
    route: {
      agentId: 'miko',
      model: 'claude-sonnet-5-5',
      thinking: 'medium',
      serviceTier: 'fast',
      isDefault: true,
    },
    threadId: null,
    summary: null,
  } satisfies Partial<AdminChat>;
  const family: AdminChat = {
    ...base,
    adapterId: 'telegram',
    chatId: '-1001882736451',
    title: '家庭群組',
    kind: 'supergroup',
    platform: 'telegram',
    threadId: '412',
    allowlisted: true,
    activeTasks: [{ id: 't_5c1e7a3f', currentTool: 'schedule.create' }],
    lastTaskStatus: 'running',
    lastActivity: now - 4 * minute,
    latestSeq: 344,
    messageCount: 344,
    pendingApprovals: 1,
    preview: { sender: '媽媽', text: '今晚誰要去接妹妹？我七點才下班' },
    summary: { throughSeq: 320, updatedAt: now - 32 * minute },
  };
  const newcomers: AdminChat = {
    ...base,
    adapterId: 'line',
    chatId: 'C3d7f1a9e5b2c8d4f0a6e1b7c3d9f5a2',
    title: '公司-新人群組',
    kind: 'group',
    platform: 'line',
    allowlisted: false,
    lastTaskStatus: null,
    lastActivity: now - 3 * minute,
    latestSeq: 4,
    messageCount: 4,
    pendingApprovals: 0,
    preview: {
      sender: '小林',
      text: '@mikobot 請問報帳系統要去哪裡申請帳號？',
    },
  };
  const quiet: AdminChat = {
    ...base,
    adapterId: 'line',
    chatId: 'C0aa11bb22cc33dd44ee55ff66778899',
    title: '社區管委會',
    kind: 'group',
    platform: 'line',
    allowlisted: true,
    lastTaskStatus: null,
    lastActivity: null,
    latestSeq: 0,
    messageCount: 0,
    pendingApprovals: 0,
    preview: null,
  };
  /** A group whose owner decided a console-only approval card. */
  const office: AdminChat = {
    ...base,
    adapterId: 'telegram',
    chatId: '-1001550040021',
    title: '公司-採購群組',
    kind: 'supergroup',
    platform: 'telegram',
    allowlisted: true,
    lastActivity: now - 2 * 86_400_000,
    latestSeq: 2,
    messageCount: 2,
    pendingApprovals: 0,
    preview: { sender: '月太', text: '每週一 09:30 在群組提醒大家交採購單' },
  };
  /** Quiet chats that fill the list beyond its first pages. */
  const quietChats: AdminChat[] = [
    '羽球社',
    '大學同學會',
    '社區媽媽群',
    '登山小隊',
    '專案 Kappa',
    '鄰居互助',
    '咖啡同好',
    '前端讀書會',
    '週末農夫',
    '攝影交流',
    '舊同事',
    '家長會',
  ].map((title, index) => ({
    ...base,
    adapterId: 'telegram',
    chatId: `-10015500401${String(index).padStart(2, '0')}`,
    title,
    kind: 'group',
    platform: 'telegram',
    allowlisted: true,
    lastActivity: now - (3 + index) * 86_400_000,
    latestSeq: 0,
    messageCount: 0,
    pendingApprovals: 0,
    preview: null,
  }));

  /** A Taipei wall-clock time `offset` days ago. */
  const day = (offset: number, hour: number, min: number) => {
    const taipei = 8 * 60 * minute;
    const at = new Date(now + taipei - offset * 86_400_000);
    at.setUTCHours(hour, min, 0, 0);
    return Math.min(at.getTime() - taipei, now - minute);
  };
  const tasks: AdminTask[] = [];
  const task = (
    id: string,
    sourceSeq: number,
    at: number,
    status: string,
    ms: number | null,
    extra: Partial<AdminTask> = {},
  ) => {
    const value: AdminTask = {
      adapterId: family.adapterId,
      chatId: family.chatId,
      id,
      agentId: 'miko',
      model: 'claude-sonnet-5-5',
      status,
      createdAt: at,
      startedAt: at + 400,
      finishedAt: ms === null ? null : at + ms,
      sourceSeq,
      tools: [],
      ...extra,
    };
    tasks.push(value);
    return value;
  };
  const tool = (
    seq: number,
    name: string,
    argsPreview: string,
    at: number,
    ms: number | null,
    status: AdminTask['tools'][number]['status'],
  ) => ({
    seq,
    name,
    argsPreview,
    args: null,
    result: null,
    callId: null,
    startedAt: at,
    endedAt: ms === null ? null : at + ms,
    status,
  });
  /** Model turns as [start, end] offsets from the task's creation. */
  const timing = (at: number, gaps: [number, number][]) => ({
    agentMs: gaps.at(-1)![1],
    modelMs: gaps.reduce((sum, [from, to]) => sum + to - from, 0),
    toolMs: 0,
    modelGaps: gaps.map(([from, to]) => ({
      startedAt: at + from,
      endedAt: at + to,
    })),
  });
  const t1 = day(1, 21, 16);
  task('t_3f8b61e7', 327, t1, 'sent', 14_200, {
    agentTiming: timing(t1, [
      [400, 2000],
      [5500, 6000],
      [8800, 14_000],
    ]),
    inputTokens: 18_400,
    outputTokens: 512,
    cachedInputTokens: 14_900,
    tools: [
      tool(
        1,
        'web_fetch',
        'url: thsrc.com.tw 時刻表 12/12 南下',
        t1 + 2000,
        3100,
        'ok',
      ),
      tool(2, 'web_fetch', 'url: thsrc.com.tw 剩餘座位', t1 + 6000, 2400, 'ok'),
    ],
  });
  const t2 = now - 42 * minute;
  task('t_5c1e7a3f', 336, t2, 'running', null, {
    agentTiming: timing(t2, [
      [400, 3000],
      [3900, 5000],
      [7700, 60_000],
    ]),
    inputTokens: 24_100,
    outputTokens: 730,
    cachedInputTokens: 18_560,
    tools: [
      tool(
        1,
        'google_calendar.list_events',
        'calendar: 家庭',
        t2 + 3000,
        900,
        'ok',
      ),
      tool(
        2,
        'web_fetch',
        'url: dintaifung.com.tw 信義店訂位確認',
        t2 + 5000,
        2700,
        'ok',
      ),
      tool(
        3,
        'schedule.create',
        'text: 六點半了，準備出門去鼎泰豐信義店',
        t2 + 60_000,
        null,
        'pending-approval',
      ),
    ],
  });
  const t3 = now - 27 * minute;
  task('t_a0d94c12', 340, t3, 'completed', 3100, {
    silent: true,
    inputTokens: 9600,
    outputTokens: 48,
    cachedInputTokens: 8830,
  });
  const t4 = now - 15 * minute;
  task('t_6b2e90d4', 342, t4, 'sent', 8200, {
    agentTiming: timing(t4, [
      [400, 2000],
      [3800, 8000],
    ]),
    inputTokens: 11_200,
    outputTokens: 210,
    cachedInputTokens: 9860,
    tools: [
      tool(
        1,
        'weather.forecast',
        'place: 台北市信義區 今晚 18–22 時',
        t4 + 2000,
        1800,
        'ok',
      ),
    ],
  });
  const t5 = day(2, 19, 3);
  task('t_4a7e2c19', 300, t5, 'failed', 1400, {
    error: 'authentication_failed',
  });

  type Raw = {
    at: number;
    deleted?: boolean;
    long?: boolean;
    p?: AdminPerson;
    reason?: TriggerReason;
    replyTo?: number;
    /** When the owner re-triggered the message from the console. */
    retriggeredAt?: number;
    seq: number;
    taskId?: string;
    text: string;
  };
  const long =
    '我今天社團會比較晚結束，大概六點四十才能離開學校。\n如果要去信義店的話，我可以自己搭捷運過去，在市政府站等你們。\n另外我想先講好：\n1. 我不要吃辣的，上次喉嚨痛了一個禮拜\n2. 小籠包至少點兩籠，上次一籠根本不夠分\n3. 吃完想去誠品逛一下，要買下學期的參考書\n4. 週六要去外婆家，所以九點半前要回到家\n有人要一起去誠品的話跟我說～\n（爸你不要又在書店睡著）';
  const raw: Raw[] = [
    {
      seq: 325,
      at: day(1, 21, 12),
      p: people.mom,
      text: '週末要不要一起去看外婆？她說好久沒看到小晴了',
      reason: 'not-addressed',
    },
    {
      seq: 326,
      at: day(1, 21, 15),
      p: people.sis,
      text: '好啊 我週六下午才有空，早上要練琴',
      reason: 'not-addressed',
      retriggeredAt: day(1, 21, 40),
    },
    {
      seq: 327,
      at: t1 - 500,
      p: people.me,
      text: '@mikobot 幫我查週六（12/12）台北到台中的高鐵，下午兩點左右出發，四個人',
      reason: 'mention',
      taskId: 't_3f8b61e7',
    },
    {
      seq: 328,
      at: t1 + 14_000,
      text: '週六 12/12 台北 → 台中，下午兩點前後有三班：\n· 13:46 → 14:35（0837 車次，直達）\n· 14:11 → 15:12（0661 車次）\n· 14:31 → 15:20（0841 車次，直達）\n四人同車廂目前都還有位子，要訂哪一班再跟我說。',
    },
    {
      seq: 329,
      at: day(1, 21, 17) + 30_000,
      p: people.dad,
      text: '兩點十一分那班好，四點前就到外婆家',
      reason: 'not-addressed',
    },
    {
      seq: 330,
      at: day(1, 21, 20),
      p: people.aunt,
      text: '@mikobot 順便幫我訂一間台中車站附近的飯店，週六一晚',
      reason: 'not-allowlisted',
    },
    {
      seq: 331,
      at: day(1, 21, 22),
      p: people.mom,
      text: '週六晚上煮火鍋，大家早點到，路上小心',
      reason: 'forwarded',
    },
    {
      seq: 332,
      at: day(1, 21, 25),
      p: people.sis,
      text: '[貼圖]',
      reason: 'not-addressed',
    },
    {
      seq: 333,
      at: day(1, 21, 40),
      p: people.sis,
      text: '',
      deleted: true,
      reason: 'deleted',
    },
    {
      seq: 334,
      at: now - 57 * minute,
      p: people.dad,
      text: '今晚要不要去吃鼎泰豐？我下班順路',
      reason: 'not-addressed',
    },
    {
      seq: 335,
      at: now - 50 * minute,
      p: people.sis,
      text: long,
      long: true,
      reason: 'not-addressed',
    },
    {
      seq: 336,
      at: t2 - 500,
      p: people.dad,
      text: '@mikobot 幫我把今晚 7:30 鼎泰豐信義店的訂位加到家庭行事曆，四個人，順便六點半提醒大家出門',
      reason: 'mention',
      taskId: 't_5c1e7a3f',
    },
    {
      seq: 337,
      at: t2 + 90_000,
      text: '訂位資料確認了：鼎泰豐信義店，今晚 19:30，4 位。這個排程提醒需要核准，已送出核准卡，核准後我會加上，並在 18:30 提醒大家出門。',
    },
    {
      seq: 338,
      at: now - 38 * minute,
      p: people.dad,
      text: '@xiaoqing 社團結束傳訊息給我，我去學校接你',
      reason: 'addressed-to-other',
    },
    {
      seq: 339,
      at: now - 30 * minute,
      p: people.me,
      text: '好，我晚點再核准',
      reason: 'reply-to-bot',
      replyTo: 337,
    },
    {
      seq: 340,
      at: t3 - 500,
      p: people.sis,
      text: '謝謝 @mikobot～',
      reason: 'mention',
      taskId: 't_a0d94c12',
    },
    {
      seq: 341,
      at: now - 20 * minute,
      p: people.mom,
      text: '[照片] 公司發了鳳梨酥，晚上帶過去給外婆',
      reason: 'not-addressed',
    },
    {
      seq: 342,
      at: t4 - 500,
      p: people.me,
      text: '@mikobot 今晚台北會下雨嗎？',
      reason: 'mention',
      taskId: 't_6b2e90d4',
    },
    {
      seq: 343,
      at: t4 + 8000,
      text: '今晚台北市 18–22 時降雨機率 60%，信義區約 17°C，出門記得帶傘。',
    },
    {
      seq: 344,
      at: now - 4 * minute,
      p: people.mom,
      text: '今晚誰要去接妹妹？我七點才下班',
      reason: 'not-addressed',
    },
  ];
  const messages = (chat: AdminChat, rows: Raw[]) =>
    rows
      .map((row) => ({
        adapterId: chat.adapterId,
        chatId: chat.chatId,
        seq: row.seq,
        messageId: String(9480 + row.seq),
        replyTo: row.replyTo ? String(9480 + row.replyTo) : null,
        direction: row.p ? 'inbound' : 'outbound',
        recordedAt: row.at,
        text: row.text,
        userId: row.p?.userId ?? null,
        displayName: row.p?.display ?? null,
        deleted: Boolean(row.deleted),
        ...(row.reason &&
          (() => {
            const decision = {
              adapterId: chat.adapterId,
              chatId: chat.chatId,
              at: row.at,
              messageId: String(9480 + row.seq),
              reason: row.reason,
              triggered: Boolean(row.taskId),
              taskId: row.taskId ?? null,
            };
            const triggers = row.retriggeredAt
              ? [
                  decision,
                  {
                    ...decision,
                    at: row.retriggeredAt,
                    reason: 'manual' as const,
                    triggered: true,
                  },
                ]
              : [decision];
            return { trigger: triggers.at(-1), triggers };
          })()),
      }))
      .sort((a, b) => b.seq - a.seq);

  const lineRows: Raw[] = [
    {
      seq: 1,
      at: now - 10 * minute,
      p: joyce,
      text: '歡迎新同事加入！報到、設備、請假有問題都可以在這裡問',
      reason: 'not-allowlisted',
    },
    {
      seq: 2,
      at: now - 7 * minute,
      p: kob,
      text: '大家好，我是今天報到的小林，請多指教',
      reason: 'not-allowlisted',
    },
    {
      seq: 3,
      at: now - 5 * minute,
      p: amy,
      text: '歡迎～我是前端組的 Amy，有問題可以找我',
      reason: 'not-allowlisted',
    },
    {
      seq: 4,
      at: now - 3 * minute,
      p: kob,
      text: '@mikobot 請問報帳系統要去哪裡申請帳號？',
      reason: 'not-allowlisted',
    },
  ];

  const target = (chat: AdminChat) => ({
    chatId: chat.chatId,
    threadId: chat.threadId,
    title: chat.title,
  });
  const schedule = (
    id: string,
    title: string,
    status: AdminSchedule['status'],
    kind: AdminSchedule['kind'],
    when: string,
    extra: Partial<AdminSchedule> = {},
  ): AdminSchedule => ({
    adapterId: family.adapterId,
    chatId: family.chatId,
    id,
    title,
    status,
    kind,
    action: 'message',
    when,
    nextDueAt: null,
    lastRun: null,
    failureReason: null,
    createdBy: people.me,
    deliveryApproval: null,
    target: target(family),
    ...extra,
  });
  /** A script run `hours` ago that took 2.4 seconds. */
  const scriptRun = (
    hours: number,
    result: AdminScheduleScriptRun['result'],
    failures: number,
    extra: Partial<AdminScheduleScriptRun> = {},
  ): AdminScheduleScriptRun => ({
    dueAt: now - hours * 60 * minute,
    startedAt: now - hours * 60 * minute + 300,
    finishedAt: now - hours * 60 * minute + 2_700,
    exitCode: result === 'timeout' ? null : 0,
    failures,
    notice: null,
    result,
    stdout: '',
    stderr: '',
    ...extra,
  });
  const familySchedules: AdminSchedule[] = [
    schedule(
      'am',
      '每日早安天氣',
      'active',
      'cron',
      '每天 08:00（0 8 * * *）',
      {
        action: 'agent',
        nextDueAt: now + 17 * 60 * minute,
        lastRun: now - 7 * 60 * minute,
      },
    ),
    schedule(
      'rate',
      [
        'import json, urllib.request',
        "rates = json.load(urllib.request.urlopen('https://api.example.com/twd?symbols=JPY,USD'))",
        "if rates['JPY'] < 0.21:",
        "    print(f\"日圓匯率 **{rates['JPY']}**，比昨天低 {rates['change']}%\")",
      ].join('\n'),
      'active',
      'cron',
      '每天 10:00（0 10 * * *）',
      {
        action: 'script',
        nextDueAt: now + 19 * 60 * minute,
        lastRun: now - 5 * 60 * minute,
        scriptRuns: [
          scriptRun(5, 'sent', 0, {
            notice: 'recovery',
            stdout: '日圓匯率 **0.2087**，比昨天低 0.4%',
          }),
          scriptRun(29, 'exit', 2, {
            exitCode: 1,
            notice: 'failure',
            stderr: [
              'Traceback (most recent call last):',
              '  File "<string>", line 2, in <module>',
              'urllib.error.HTTPError: HTTP Error 503: Service Unavailable for url https://api.example.com/twd?symbols=JPY,USD&apikey=[redacted]',
            ].join('\n'),
          }),
          scriptRun(53, 'timeout', 1, {
            notice: 'pending',
            finishedAt: now - 53 * 60 * minute + 60_200,
          }),
          scriptRun(77, 'empty', 0),
          scriptRun(101, 'sent', 0, {
            stdout: '日圓匯率 **0.2093**，比昨天低 0.2%',
          }),
        ],
      },
    ),
    schedule(
      'trash',
      '週日倒垃圾提醒',
      'active',
      'cron',
      '每週日 20:00（0 20 * * 0）',
      {
        nextDueAt: now + 3 * 86_400_000,
        lastRun: now - 4 * 86_400_000,
        createdBy: people.dad,
        deliveryApproval: {
          by: people.me,
          at: now - 9 * 86_400_000,
          revoked: false,
        },
      },
    ),
    schedule(
      'bp',
      '提醒爸爸量血壓',
      'paused',
      'interval',
      '每 720 分鐘（12/01 08:00 起）',
      {
        lastRun: now - 19 * 60 * minute,
        createdBy: people.dad,
        deliveryApproval: {
          by: people.dad,
          at: now - 9 * 86_400_000,
          revoked: true,
        },
      },
    ),
    schedule('tree', '提醒買聖誕樹', 'done', 'once', '12/06 10:00', {
      lastRun: now - 4 * 86_400_000,
    }),
    schedule('bill', '繳費單截止提醒', 'failed', 'once', '12/08 19:00', {
      lastRun: now - 2 * 86_400_000,
      failureReason: '推播失敗',
    }),
    schedule('piano', '週六練琴接送提醒', 'cancelled', 'cron', '每週六 09:00', {
      lastRun: now - 12 * 86_400_000,
    }),
  ];

  const family_: AdminConversation = {
    chat: family,
    messages: messages(family, raw),
    older: 325,
    taskCount: tasks.length + 6,
    tasks,
    approvals: [
      {
        adapterId: family.adapterId,
        chatId: family.chatId,
        id: 'apr_family_1',
        action: 'schedule.create',
        actionLabel: '排程提醒',
        status: 'pending',
        requester: people.dad.userId,
        requesterDisplay: '爸爸',
        requestedAt: t2 + 60_000,
        expiresAt: now + 3 * 60 * minute,
        decidedAt: null,
        decidedBy: null,
        taskId: 't_5c1e7a3f',
        summary:
          '今晚 18:30 在這個聊天室提醒「六點半了，準備出門去鼎泰豐信義店（19:30，4 位）」（一次）',
        confirmSummary:
          '今晚 18:30 在這個聊天室提醒「六點半了，準備出門去鼎泰豐信義店（19:30，4 位）」',
        resource: { type: 'schedule', id: 'dinner', deliveryKey: 'k' },
        args: JSON.stringify(
          {
            trigger: { kind: 'once', at: '2026-12-10T18:30:00+08:00' },
            action: {
              kind: 'message',
              text: '六點半了，準備出門去鼎泰豐信義店（19:30，4 位）',
            },
          },
          null,
          2,
        ),
      },
    ],
    schedules: familySchedules,
    recentApprovals: [
      decided(family, 'rules.write', '變更聊天室規則或技能', people.mom, {
        status: 'approved',
        decidedVia: 'console',
        decidedBy: people.me.userId,
        decidedAt: now - 74 * minute,
      }),
      decided(family, 'schedule.create', '排程提醒', people.aunt, {
        status: 'denied',
        decidedVia: 'chat',
        decidedBy: people.dad.userId,
        decidedByDisplay: '爸爸',
        decidedAt: now - 167 * minute,
      }),
      decided(family, 'web.act.consequential', '操作瀏覽器控制項', people.sis, {
        status: 'expired',
        decidedAt: now - 242 * minute,
      }),
      decided(family, 'schedule.create', '排程提醒', people.mom, {
        status: 'approved',
        decidedVia: 'chat',
        decidedBy: people.dad.userId,
        decidedByDisplay: '爸爸',
        decidedAt: now - 20 * 60 * minute,
      }),
      decided(family, 'schedule.update', '修改排程提醒', people.dad, {
        status: 'cancelled',
        decidedAt: now - 12 * 86_400_000,
      }),
    ],
  };
  const recorded = (by: AdminPerson, ago: number) => ({
    by,
    at: now - ago,
  });
  const globalGrants: AdminChatDetails['grants'] = [
    {
      kind: 'egress',
      scope: 'global',
      name: 'api.github.com',
      granted: recorded(people.me, 20 * 86_400_000),
    },
    {
      kind: 'package',
      scope: 'global',
      manager: 'apt',
      name: 'ffmpeg',
      granted: null,
    },
    {
      kind: 'operator',
      scope: 'global',
      name: '12345',
      person: {
        adapterId: 'telegram',
        userId: '12345',
        display: null,
        owner: false,
      },
      items: ['schedules'],
      schedules: 2,
      granted: recorded(people.me, 30 * 86_400_000),
    },
  ];
  const details: Record<string, AdminChatDetails> = {
    [family.chatId]: {
      allowlisted: true,
      grants: [
        ...globalGrants,
        {
          kind: 'egress',
          scope: 'chat',
          name: 'www.cwa.gov.tw',
          granted: recorded(people.me, 6 * 86_400_000),
        },
        {
          kind: 'package',
          scope: 'chat',
          manager: 'pip',
          name: 'pandas',
          granted: recorded(people.me, 5 * 86_400_000),
        },
        {
          kind: 'operator',
          scope: 'chat',
          name: people.dad.userId,
          person: people.dad,
          items: ['approvals', 'memory'],
          granted: recorded(people.me, 12 * 86_400_000),
        },
      ],
      members: [
        {
          ...people.mom,
          lastSeen: now - 4 * minute,
          messages: 88,
          memory: ['下班時間大約 18:30，週五會晚一點。', '不吃牛肉。'],
        },
        {
          ...people.me,
          lastSeen: now - 15 * minute,
          messages: 120,
          memory: [
            '平日 8:30 前不要傳訊息給我。',
            '常用高鐵：台北 ↔ 台中，偏好靠窗。',
          ],
        },
        {
          ...people.sis,
          lastSeen: now - 27 * minute,
          messages: 64,
          memory: [],
        },
        {
          ...people.dad,
          lastSeen: now - 38 * minute,
          messages: 51,
          memory: ['對花生過敏。'],
        },
        {
          ...people.aunt,
          lastSeen: now - 86_400_000,
          messages: 9,
          memory: ['住在桃園，週末才會參加家庭聚餐。'],
        },
      ],
      memory: {
        global: [
          '回覆一律用繁體中文（台灣用語），時間用台北時區。',
          '家裡 NAS 的位址與帳號不要貼到任何群組。',
          '週末不要主動提醒工作相關的事，除非有人先問。',
        ],
        chat: [
          '爸爸對花生過敏，訂餐廳或推薦菜色時要避開。',
          '小晴週三有才藝課，17:30 下課。',
          '家庭行程一律加到 Google 日曆「家庭」。',
        ],
      },
      allowlistLog: [
        {
          added: true,
          at: day(1, 21, 31),
          by: people.me,
          cancelledApprovals: 0,
          source: 'chat',
        },
        {
          added: false,
          at: now - 12 * 86_400_000,
          by: people.me,
          cancelledApprovals: 2,
          source: 'console',
        },
        {
          added: true,
          at: now - 38 * 86_400_000,
          by: people.me,
          cancelledApprovals: 0,
          source: 'chat',
        },
      ],
      unreadable: [],
    },
    [newcomers.chatId]: {
      allowlisted: false,
      grants: globalGrants,
      members: [kob, amy, joyce].map((person, index) => ({
        ...person,
        lastSeen: now - (3 + index * 2) * minute,
        messages: index ? 1 : 2,
        memory: [],
      })),
      memory: { global: [], chat: [] },
      allowlistLog: [],
      unreadable: ['operators'],
    },
    [quiet.chatId]: {
      allowlisted: true,
      grants: [],
      members: [],
      memory: { global: [], chat: [] },
      allowlistLog: [],
      unreadable: [],
    },
  };
  const conversations: Record<string, AdminConversation> = {
    [family.chatId]: family_,
    [newcomers.chatId]: {
      chat: newcomers,
      messages: messages(newcomers, lineRows),
      taskCount: 0,
      tasks: [],
      approvals: [],
      schedules: [],
      recentApprovals: [
        decided(
          newcomers,
          'workspace.write',
          '寫入聊天室工作區的內容檔案',
          amy,
          {
            status: 'denied',
            decidedVia: 'console',
            decidedBy: people.me.userId,
            decidedAt: now - 38 * 60 * minute,
          },
        ),
        decided(newcomers, 'exec.request', '沙箱執行指令', kob, {
          summary: 'pnpm install && pnpm test',
          status: 'expired',
          decidedAt: now - 2 * 86_400_000,
        }),
      ],
    },
    [quiet.chatId]: {
      chat: quiet,
      messages: [],
      taskCount: 0,
      tasks: [],
      approvals: [],
      schedules: [],
    },
  };
  // A console command and the decided console-only card it led to, whose
  // result line ends a long message.
  const commandAt = now - 2 * 86_400_000;
  const officeMessages = messages(office, [
    {
      seq: 1,
      at: commandAt,
      p: people.me,
      text: '每週一 09:30 在群組提醒大家交採購單',
      reason: 'console-member',
      taskId: 't_office01',
    },
    {
      seq: 2,
      at: commandAt + 4 * minute,
      text: [
        '需要核准：排程提醒',
        '申請人：月太',
        '聊天室：公司-採購群組',
        '內容：每週一 09:30 提醒大家交採購單',
        '頻率：每週一次（0 30 9 * * 1）',
        '',
        '✅ 已同意 · 月太 · 2026-12-09 11:16',
      ].join('\n'),
    },
  ]).map((message) => ({ ...message, console: true }));
  for (const room of [office, ...quietChats]) {
    details[room.chatId] = {
      ...details[quiet.chatId]!,
      members:
        room === office
          ? [
              {
                ...people.me,
                lastSeen: commandAt,
                messages: 1,
                memory: [],
              },
            ]
          : [],
    };
    conversations[room.chatId] = {
      chat: room,
      messages: room === office ? officeMessages : [],
      tasks: [],
      taskCount: 0,
      approvals: [],
      schedules: [],
    };
  }
  return {
    chats: [family, newcomers, quiet, office, ...quietChats],
    tasks,
    conversation: (chatId: string, before?: number) => {
      const value = conversations[chatId];
      if (!value || before === undefined) return value;
      return {
        ...value,
        older: undefined,
        tasks: [],
        messages: [
          {
            adapterId: value.chat.adapterId,
            chatId,
            seq: before - 1,
            messageId: String(9480 + before - 1),
            replyTo: null,
            direction: 'inbound',
            recordedAt: now - 3 * 86_400_000,
            text: '較早的聊天室訊息。',
            userId: people.mom.userId,
            displayName: '媽媽',
            deleted: false,
          },
        ],
      };
    },
    details: (chatId: string) => details[chatId],
  };
}
