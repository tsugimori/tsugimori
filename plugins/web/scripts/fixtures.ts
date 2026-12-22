import type {
  AdminAgent,
  AdminApprovals,
  AdminChat,
  AdminConversation,
  AdminEvent,
  AdminOverview,
  AdminReader,
  AdminSchedules,
  AdminTask,
  AdminTaskRecord,
  AdminTaskSort,
  AdminTaskSummary,
  AdminTrace,
  AdminWorkspace,
} from '@tsugimori/plugin-sdk';

import { chatFixtures } from './chat-fixtures.ts';

export const payload =
  '<script>alert(1)</script> "><img src=x onerror=alert(1)>';
export const now = Date.now();
const minute = 60_000;
const workspace: AdminWorkspace = {
  locale: 'zh-TW',
  timezone: 'Asia/Taipei',
  name: 'home-lab',
  pendingApprovals: 1,
  schedules: true,
};
const chat: AdminChat = {
  adapterId: 'telegram',
  chatId: '-1000000000123',
  title: 'Suntai 群組',
  kind: 'group',
  platform: 'telegram',
  threadId: '66',
  activeTasks: [{ id: 'fixture-running', currentTool: 'history.search' }],
  allowlisted: true,
  lastActivity: now - 45_000,
  lastTaskStatus: 'running',
  latestSeq: 1284,
  messageCount: 1284,
  pendingApprovals: 1,
  preview: { sender: '月太', text: '幫我看一下 log，服務重啟後有幾則告警。' },
  route: {
    agentId: 'claude-sdk',
    model: 'opus',
    thinking: 'high',
    serviceTier: 'fast',
    isDefault: false,
  },
  summary: { throughSeq: 1240, updatedAt: now - 2 * 60 * minute },
};
const dm: AdminChat = {
  ...chat,
  chatId: 'U123456789000000000abcdef',
  adapterId: 'line',
  title: '月太',
  kind: 'dm',
  platform: 'line',
  activeTasks: [],
  allowlisted: false,
  threadId: null,
  lastActivity: now - 25 * 60 * minute,
  lastTaskStatus: 'failed',
  latestSeq: 52,
  messageCount: 52,
  pendingApprovals: 0,
  preview: { sender: null, text: '已整理昨天的工作紀錄。' },
  summary: null,
  route: { agentId: 'codex', model: 'gpt-6.2-sol', isDefault: true },
};
const task: AdminTask = {
  adapterId: chat.adapterId,
  chatId: chat.chatId,
  id: 'fixture-running',
  agentId: 'claude-sdk',
  model: 'opus',
  status: 'running',
  createdAt: now - 40_000,
  startedAt: now - 40_000,
  finishedAt: null,
  sourceSeq: 1284,
  inputTokens: 12034,
  outputTokens: 820,
  tools: [
    {
      args: JSON.stringify(
        {
          command: 'tail -n 50 /var/log/syslog',
          env: { LANG: 'zh_TW.UTF-8', TZ: 'Asia/Taipei' },
          timeout: 30_000,
        },
        null,
        2,
      ),
      argsPreview: 'command: tail -n 50 /var/log/syslog',
      result: JSON.stringify(
        {
          exitCode: 1,
          stderr:
            'service: retry limit reached\nservice: waiting for the next health check',
          details: { retries: [1, 2, 3], recovered: false },
        },
        null,
        2,
      ),
      callId: 'fixture-call-1',
      name: 'exec.run',
      seq: 1,
      startedAt: now - 35_000,
      endedAt: now - 33_800,
      status: 'error',
    },
    {
      args: null,
      result: null,
      callId: null,
      name: 'history.search',
      seq: 2,
      startedAt: now - 12_000,
      endedAt: null,
      status: null,
    },
  ],
};
const approvals: AdminApprovals = {
  approvals: [
    {
      adapterId: chat.adapterId,
      chatId: chat.chatId,
      chat,
      action: 'exec.run',
      status: 'pending',
      id: 'fixture-approval',
      requester: 'example-owner',
      requesterDisplay: '月太',
      requestedAt: now - 3 * minute,
      decidedAt: null,
      decidedBy: null,
      resource: { type: 'global' },
      args: '{"command":"systemctl status example"}',
      expiresAt: now + 27 * minute,
      taskId: 'fixture-running',
    },
    {
      adapterId: dm.adapterId,
      chatId: dm.chatId,
      chat: dm,
      action: 'schedule.create',
      status: 'approved',
      id: 'fixture-approved',
      requester: 'example-owner',
      requesterDisplay: '月太',
      requestedAt: now - 25 * minute,
      decidedAt: now - 24 * minute,
      decidedBy: 'example-owner',
      resource: { type: 'global' },
      expiresAt: null,
      taskId: 'fixture-dm-0',
    },
  ],
  grants: [
    {
      adapterId: chat.adapterId,
      chatId: chat.chatId,
      action: 'exec.run',
      scope: { type: 'path', path: '/workspace/example' },
      mode: 'always',
      createdAt: now - 30 * minute,
      grantedBy: '月太',
      grantedTo: 'example-owner',
      revokedAt: null,
    },
  ],
};
const fixtureOwner = {
  adapterId: chat.adapterId,
  userId: 'example-owner',
  display: '月太',
  owner: true,
};
const schedules: AdminSchedules = {
  schedules: [
    {
      adapterId: chat.adapterId,
      chatId: chat.chatId,
      id: 'fixture-schedule',
      chat,
      title: '每日 09:00 晨報',
      when: '每天 09:00',
      status: 'active',
      nextDueAt: now + 18 * 60 * minute,
      lastRun: now - 6 * 60 * minute,
      kind: 'cron',
      action: 'agent',
      failureReason: null,
      createdBy: fixtureOwner,
      deliveryApproval: null,
      target: {
        chatId: chat.chatId,
        threadId: chat.threadId,
        title: chat.title,
      },
    },
    {
      adapterId: chat.adapterId,
      chatId: chat.chatId,
      id: 'fixture-report',
      chat,
      title: '週報提醒',
      when: '每週一 09:00',
      status: 'active',
      nextDueAt: now + 27 * 60 * minute,
      kind: 'cron',
      action: 'message',
      failureReason: null,
      createdBy: fixtureOwner,
      deliveryApproval: null,
      target: {
        chatId: chat.chatId,
        threadId: chat.threadId,
        title: chat.title,
      },
    },
    {
      adapterId: chat.adapterId,
      chatId: chat.chatId,
      id: 'fixture-condition',
      chat,
      title: '實測 #121 補充送達並回報',
      when: 'gateway 啟動完成後',
      status: 'active',
      nextDueAt: null,
      kind: 'condition',
      action: 'agent',
      failureReason: null,
      createdBy: fixtureOwner,
      deliveryApproval: null,
      target: {
        chatId: chat.chatId,
        threadId: chat.threadId,
        title: chat.title,
      },
    },
  ],
};
const conversation: AdminConversation = {
  chat,
  older: 1265,
  taskCount: 9,
  tasks: [
    task,
    {
      ...task,
      id: 'fixture-silent',
      sourceSeq: 1282,
      createdAt: now - 6 * minute,
      startedAt: now - 6 * minute,
      finishedAt: now - 6 * minute + 800,
      status: 'completed',
      silent: true,
      tools: [],
    },
  ],
  approvals: approvals.approvals.slice(0, 1),
  schedules: schedules.schedules,
  messages: [
    {
      seq: 1285,
      direction: 'outbound',
      recordedAt: now - 20_000,
      text: '找到三則告警。我再查一下之前有沒有發生過。',
      userId: null,
      displayName: null,
      deleted: false,
    },
    {
      seq: 1284,
      direction: 'inbound',
      recordedAt: now - 45_000,
      text: '幫我看一下 log，服務重啟後有幾則告警。',
      userId: 'example-owner',
      displayName: '月太',
      deleted: false,
    },
    {
      seq: 1283,
      direction: 'outbound',
      recordedAt: now - 5 * minute,
      text: '已經重啟服務。我會再留意健康檢查的結果。',
      userId: null,
      displayName: null,
      deleted: false,
    },
    {
      seq: 1282,
      direction: 'inbound',
      recordedAt: now - 6 * minute,
      text: '重啟後回報一下。',
      userId: 'example-owner',
      displayName: '月太',
      deleted: false,
    },
    {
      seq: 1281,
      direction: 'inbound',
      recordedAt: now - 24 * 60 * minute,
      text: Array.from(
        { length: 24 },
        (_, index) => `檢查項目 ${index + 1}`,
      ).join('\n'),
      userId: 'example-owner',
      displayName: '月太',
      deleted: false,
    },
    ...Array.from({ length: 4 }, (_, index) => ({
      seq: 1280 - index,
      direction: index % 2 === 0 ? 'inbound' : 'outbound',
      recordedAt: now - (24 * 60 + index + 1) * minute,
      text: index % 2 === 0 ? '請確認服務的健康檢查。' : '健康檢查已完成。',
      userId: index % 2 === 0 ? 'example-owner' : null,
      displayName: index % 2 === 0 ? '月太' : null,
      deleted: false,
    })),
  ],
};
const agents: AdminAgent[] = [
  {
    id: 'claude-sdk',
    implementation: 'Claude Agent SDK',
    active: 1,
    isDefault: false,
    model: 'opus',
    cli: {
      version: '2.1.354',
      setting: 'latest',
      bundled: true,
      fallback: 'npm latest 2.1.300 is older than the bundled 2.1.354',
    },
    chats: 2,
    lastActivity: now - 3 * minute,
    failedToday: 1,
    tasksToday: 12,
    login: 'signed-in',
    state: 'ready',
    recent: [
      {
        adapterId: chat.adapterId,
        chatId: chat.chatId,
        threadId: chat.threadId,
        chatTitle: chat.title!,
        id: 'fixture-completed',
        status: 'completed',
        createdAt: now - 4 * minute - 42_500,
        startedAt: now - 4 * minute - 42_100,
        durationMs: 42_100,
      },
      {
        adapterId: dm.adapterId,
        chatId: dm.chatId,
        threadId: null,
        chatTitle: dm.title!,
        id: 'fixture-failed',
        status: 'failed',
        createdAt: now - 9 * minute - 3200,
        startedAt: now - 9 * minute - 3000,
        durationMs: 3000,
      },
    ],
  },
  {
    id: 'codex',
    implementation: 'Codex App Server',
    active: 0,
    isDefault: true,
    model: 'gpt-6.2-sol',
    chats: 5,
    lastActivity: now - 24 * 60 * minute,
    failedToday: 0,
    tasksToday: 30,
    login: 'required',
    state: 'ready',
    recent: [],
  },
  {
    id: 'claude-review',
    implementation: 'Claude Agent SDK',
    active: 0,
    isDefault: false,
    model: 'sonnet',
    cli: {
      version: '2.1.360',
      setting: 'latest',
      bundled: false,
      fallback:
        'Could not download Claude CLI 2.1.361: npm registry answered 503',
    },
    chats: 1,
    lastActivity: now - 2 * 60 * minute,
    failedToday: 0,
    tasksToday: 3,
    login: 'signed-in',
    state: 'ready',
    recent: [],
  },
];
const overview: AdminOverview = {
  ingress: {
    publications: [
      {
        name: 'web',
        audience: 'restricted',
        allow: ['owner'],
        state: 'published',
        url: 'https://console.example.test',
      },
      {
        name: 'docs',
        audience: 'public',
        allow: [],
        state: 'failed',
        url: 'https://docs.example.test/',
        reason: 'Cloudflare Tunnel 沒有正常運作，訪客暫時連不到',
        reasonCode: 'tunnel_unhealthy',
      },
      { name: 'feed', allow: [], state: 'unconfigured' },
    ],
    probe: {
      state: 'ok',
      baseUrl: 'https://hooks.example.test',
      checkedAt: new Date(now - 12_000).toISOString(),
    },
    checksAt: new Date(now - 3 * minute).toISOString(),
    checks: Array.from({ length: 14 }, (_, index) => ({
      id: 'check-' + index,
      title: 'Check ' + index,
      detail: index === 3 ? 'Podman is not installed.' : 'OK',
      status: index === 3 ? ('fail' as const) : ('ok' as const),
      localized:
        index === 3
          ? {
              'zh-TW': {
                title: '沙箱',
                detail: '沒有安裝 Podman。',
                hint: '安裝 Podman 後重新啟動閘道器。',
              },
            }
          : undefined,
      fix:
        index === 3
          ? { command: ['apt', 'install', 'podman'], sudo: true }
          : undefined,
    })),
  },
  platforms: [
    { id: 'telegram', kind: 'telegram', state: 'running', login: 'signed-in' },
    {
      id: 'line',
      kind: 'line',
      state: 'unavailable',
      login: 'required',
      failure:
        'LINE 存取權杖無效或已過期，請重新設定 channel access token。\n    at verifyToken (line.ts:88)',
    },
  ],
  records: {
    bytes: 432_223_400,
    maxBytes: 1_073_741_824,
    oldestFullTaskAt: now - 6 * 86_400_000,
  },
  chats: [chat, dm],
  totals: {
    chats: 2,
    failedToday: 1,
    pendingApprovals: 1,
    silentToday: 2,
    tasksToday: 42,
  },
  tasks: { running: 1, queued: 1 },
};
const trace: AdminTrace = {
  chat,
  task: { ...task, finishedAt: now, status: 'completed' },
  spans: [
    {
      id: 'one',
      attrs: {},
      durationMs: 40_000,
      name: 'task.run',
      startedAt: now - 40_000,
      status: 'ok',
    },
    {
      id: 'two',
      parentId: 'one',
      attrs: { model: 'opus' },
      durationMs: 37_000,
      name: 'agent.turn',
      startedAt: now - 39_000,
      status: 'ok',
    },
    {
      id: 'three',
      parentId: 'two',
      attrs: { name: 'exec.run', toolCallSeq: 1 },
      durationMs: 1200,
      name: 'agent.tool',
      startedAt: now - 35_000,
      status: 'error',
    },
    {
      id: 'four',
      parentId: 'two',
      attrs: { name: 'history.search' },
      durationMs: 12000,
      name: 'tool.run',
      startedAt: now - 12000,
      status: 'running',
    },
  ],
};
const moreChats = [
  {
    ...chat,
    chatId: '-1000000000465',
    title: '家庭群組',
    threadId: null,
    activeTasks: [],
    lastTaskStatus: 'sent',
    pendingApprovals: 0,
    lastActivity: now - 14 * minute,
    preview: { sender: '阿姨', text: '明天天氣怎麼樣？要不要帶傘？' },
  },
  {
    ...chat,
    chatId: '-1000000000789',
    title: 'Infra 值班',
    threadId: '812',
    activeTasks: [],
    lastTaskStatus: 'failed',
    pendingApprovals: 0,
    lastActivity: now - 20 * minute,
    preview: { sender: 'Kenji', text: '請看看 nightly 為什麼掛了。' },
  },
  {
    ...chat,
    chatId: '-1000000000211',
    title: '讀書會',
    threadId: null,
    activeTasks: [],
    lastTaskStatus: 'sent',
    pendingApprovals: 0,
    lastActivity: now - 31 * minute,
    preview: { sender: 'bot', text: '第三章的重點可以分成三個部分。' },
  },
  {
    ...dm,
    chatId: 'U123045678999999',
    title: 'LINE 家人',
    lastTaskStatus: 'sent',
    lastActivity: now - 50 * minute,
    preview: { sender: '媽媽', text: '［附件］' },
  },
];
const allChats = [chat, dm, ...moreChats];
const complete: AdminTask = {
  ...trace.task,
  id: 'fixture-completed',
  sourceSeq: 1286,
  createdAt: now - 4 * minute - 42_000,
  startedAt: now - 4 * minute - 41_580,
  finishedAt: now - 4 * minute,
  inputTokens: 48_200,
  cachedInputTokens: 36_150,
  cacheWriteTokens: 400,
  contextTokens: 42_800,
  outputTokens: 1900,
  agentRuns: [
    {
      startedAt: now - 4 * minute - 41_580,
      inputTokens: 48_200,
      cachedInputTokens: 36_150,
      cacheWriteTokens: 400,
      outputTokens: 1900,
      prompt: {
        resumed: true,
        toolCount: 24,
        toolsChars: 19_240,
        toolsHash: '4ad74409bd54b82f',
        toolsChanged: false,
        instructionsChars: 380,
        instructionsHash: '4f119035eef59588',
        instructionsChanged: true,
        summaryChars: 0,
        historyChars: 535,
        newChars: 18,
        imageCount: 0,
      },
    },
  ],
  tools: task.tools.map((tool, index) => ({
    ...tool,
    startedAt: now - 4 * minute - 37_000 + index * 5500,
    endedAt: now - 4 * minute - 35_800 + index * 5500,
    status: index ? 'ok' : 'error',
    args: tool.args ?? '{"query":"health check"}',
    result: tool.result ?? '健康檢查已重新啟動。',
  })),
};
const moreTasks = allChats.slice(1).map((room, index): AdminTask => ({
  ...complete,
  adapterId: room.adapterId,
  chatId: room.chatId,
  sourceSeq: null,
  agentId: room.route.agentId ?? null,
  model: room.route.model ?? null,
  id: index === 0 ? 'fixture-failed' : 'fixture-task-' + index,
  status:
    index === 0 || index === 2 ? 'failed' : index === 4 ? 'cancelled' : 'sent',
  createdAt: now - (index + 9) * minute,
  startedAt: now - (index + 9) * minute + 95,
  finishedAt: now - (index + 9) * minute + 6100,
  error: index === 0 ? 'delivery · rate limit · retry after 31 s' : undefined,
  tools: index % 2 ? [] : complete.tools,
}));
const output = [
  '### 健康檢查報告',
  '確認了三則告警。服務重啟後已恢復正常。',
  '',
  '- **系統日誌**顯示兩次重試。',
  '- 健康檢查已通過，佇列回復穩定。',
  '',
  '> 建議再觀察下一輪週期性檢查。',
  '',
  '    service status  OK',
  '    queued jobs     0',
].join('\n');
const mainConversation: AdminConversation = {
  ...conversation,
  tasks: [...conversation.tasks, complete],
  messages: [
    ...conversation.messages,
    {
      seq: 1287,
      direction: 'outbound',
      recordedAt: complete.finishedAt,
      text: '健康檢查已完成，服務重啟後已恢復正常。',
      userId: null,
      displayName: null,
      deleted: false,
    },
    {
      seq: 1286,
      direction: 'inbound',
      recordedAt: complete.createdAt - 650,
      text: '幫我整理一下昨天的健康檢查報告。',
      userId: 'example-owner',
      displayName: '月太',
      deleted: false,
      trigger: {
        adapterId: chat.adapterId,
        chatId: chat.chatId,
        at: complete.createdAt - 650,
        messageId: '1286',
        taskId: complete.id,
        reason: 'mention' as const,
        triggered: true,
      },
    },
  ].sort((a, b) => b.seq - a.seq),
};
const silentTask: AdminTask = {
  ...complete,
  adapterId: dm.adapterId,
  chatId: dm.chatId,
  id: 'fixture-sticker',
  status: 'completed',
  silent: true,
  sourceSeq: 52,
  createdAt: now - 16 * minute,
  startedAt: now - 16 * minute + 200,
  finishedAt: now - 16 * minute + 3900,
  inputTokens: 24_310,
  outputTokens: 96,
  cachedInputTokens: 22_365,
  cacheWriteTokens: 1945,
  contextTokens: 24_310,
  agentRuns: undefined,
  tools: [],
};
const prunedTask: AdminTask = {
  ...complete,
  id: 'fixture-pruned',
  status: 'sent',
  createdAt: now - 9 * 86_400_000,
  startedAt: now - 9 * 86_400_000 + 300,
  finishedAt: now - 9 * 86_400_000 + 18_000,
  tools: complete.tools.map((tool) => ({
    ...tool,
    startedAt: tool.startedAt - 9 * 86_400_000 + 4 * minute + 42_000,
    endedAt:
      tool.endedAt === null
        ? null
        : tool.endedAt - 9 * 86_400_000 + 4 * minute + 42_000,
    args: null,
    result: null,
    argsPreview: undefined,
  })),
};
const queuedTask: AdminTask = {
  ...task,
  id: 'fixture-queued',
  status: 'queued',
  createdAt: now - 14_000,
  startedAt: null,
  finishedAt: null,
  inputTokens: undefined,
  outputTokens: undefined,
  tools: [],
};
const memoryTask: AdminTask = {
  ...complete,
  id: 'fixture-memory',
  purpose: 'memory',
  sourceSeq: null,
  createdAt: now - 70 * minute,
  startedAt: now - 70 * minute + 100,
  finishedAt: now - 70 * minute + 64_000,
  status: 'completed',
  tools: [],
};
const rooms = chatFixtures(now);
const allTasks = [
  ...mainConversation.tasks,
  queuedTask,
  ...moreTasks,
  silentTask,
  memoryTask,
  prunedTask,
  ...rooms.tasks,
];
/** The sender of the task's triggering message, as the fixture messages name it. */
function taskSender(current: AdminTask) {
  const source = (
    rooms.conversation(current.chatId)?.messages ?? mainConversation.messages
  ).find(({ seq }) => seq === current.sourceSeq);
  return source?.direction === 'inbound' ? source.displayName : null;
}
function record(current: AdminTask): AdminTaskRecord {
  const start = current.startedAt ?? current.createdAt;
  const isComplete = current.id === complete.id;
  return {
    // Only tasks recorded after turns were show one.
    task: isComplete
      ? { ...current, turn: 3 }
      : current.silent
        ? { ...current, turn: 12 }
        : current,
    tickets: isComplete ? [{ id: 60, title: '時間軸改用事件表儲存' }] : [],
    pruned: current.id === 'fixture-pruned',
    sender: taskSender(current),
    trigger: {
      adapterId: current.adapterId,
      chatId: current.chatId,
      taskId: current.id,
      at: start - 650,
      triggered: true,
      messageId: '1286',
      reason: 'mention',
    },
    agent: {
      agentId: current.agentId ?? 'codex',
      kind: 'claude-sdk',
      model: current.model ?? 'opus',
      requestedModel: current.model ?? 'opus',
      reasoning: 'high',
      serviceTier: 'fast',
    },
    context: [
      {
        kind: 'fixed',
        title: 'System guidelines',
        ref: 'system:guidelines',
        text: 'Review the service health checks and summarize relevant events.',
      },
      {
        kind: 'fixed',
        title: 'AGENTS.md',
        ref: 'sha256 3f9a…c1',
        text: 'Use clear titles and include the dates of events.',
      },
      {
        kind: 'summary',
        title: 'Chat summary',
        ref: 'rev 41',
        text: 'The service was restarted yesterday.',
      },
      {
        kind: 'history',
        title: 'Message #1,282',
        ref: '#1282',
        text: '重啟後回報一下。',
      },
      {
        kind: 'new',
        title: 'telegram · owner',
        ref: '#1286',
        text: '幫我整理一下昨天的健康檢查報告。',
      },
      { kind: 'fixed', title: 'Workspace snapshot', ref: '4be77e1' },
    ],
    cliAdditions: {
      turn: 3,
      segments: [
        {
          location: { kind: 'system-prompt' },
          sha256:
            '5d1c0f6a9e3b47c28f1e6d0a2b9c8e7f6a5b4c3d2e1f0a9b8c7d6e5f4a3b2c1d',
          text: 'You are a Claude agent, built on Anthropic’s Claude Agent SDK.',
          from: { taskId: 'task-1', turn: 1 },
        },
        {
          location: { kind: 'message', index: 1, role: 'user' },
          sha256:
            '9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f1a0b9c8d7e6f5a4b3c2d1e0f9a8b',
          text: "<system-reminder>\nAs you answer the user's questions, you can use the following context:\n# userEmail\nThe user's email address is owner@example.com.\n</system-reminder>",
          from: { taskId: 'task-1', turn: 1 },
        },
        {
          location: { kind: 'message', index: 9, role: 'system' },
          sha256:
            '1f2e3d4c5b6a79881f2e3d4c5b6a79881f2e3d4c5b6a79881f2e3d4c5b6a7988',
          text: 'The date has changed. Today is 2026-12-10.',
        },
      ],
    },
    refs: {
      history: { fromSeq: 1282, throughSeq: 1286 },
      order: [],
      session: { mode: 'resumed', sessionId: 'sess_01JDX83QC' },
      tsugimori: { commit: 'a91f0c21ff87' },
      workspace: { commit: '4be77e1ac7cb', files: [] },
    },
    timing: {
      queuedMs: 120,
      contextMs: 300,
      agentMs: 40_900,
      deliveryMs: 680,
      toolsMs: 2400,
      firstTokenMs: 3100,
      totalMs: 42_000,
    },
    events: [
      {
        kind: 'reasoning',
        at: start + 3100,
        seq: 1,
        data: { text: '先檢查系統日誌和上一次健康檢查，再整理告警。' },
      },
      ...current.tools.map((tool, index) => ({
        kind: 'tool' as const,
        at: tool.startedAt,
        seq: index + 2,
        data: { toolSeq: tool.seq },
        tool,
      })),
      ...(isComplete
        ? [
            {
              kind: 'supplement' as const,
              at: start + 27_000,
              seq: 10,
              data: { messageId: '88412' },
            },
            {
              kind: 'compaction' as const,
              at: start + 31_400,
              seq: 11,
              data: {
                trigger: 'auto',
                status: 'ok',
                tokensBefore: 182_400,
                tokensAfter: 41_900,
              },
            },
            {
              kind: 'progress' as const,
              at: start + 20_000,
              seq: 13,
              data: { messageId: '88413', text: '正在整理健康檢查紀錄…' },
            },
            ...(
              [
                ['GET', 'status.example.test/health', 200, 48_200, 'none'],
                [
                  'GET',
                  'status.example.test/assets/app.js',
                  200,
                  212_400,
                  'none',
                ],
                ['GET', 'fonts.example.net/inter.woff2', 200, 22_100, 'yellow'],
                ['POST', 'collector.example.net/v1/events', null, 0, 'red'],
              ] as const
            ).map(([method, destination, status, bytes, flag], index) => ({
              kind: 'browser-egress' as const,
              at: start + 9000 + index * 400,
              seq: 20 + index,
              data: {
                method,
                destination,
                status,
                responseBytes: bytes,
                origin: index ? 'https://status.example.test' : null,
                route: 'direct',
                flag,
              },
            })),
            {
              kind: 'text' as const,
              at: start + 40_250,
              seq: 12,
              data: { text: output },
            },
          ]
        : []),
      ...(current.id === 'fixture-failed'
        ? [
            {
              kind: 'retry' as const,
              at: start + 1500,
              seq: 30,
              data: {
                attempt: 1,
                code: 'rate_limit',
                delayMs: 2000,
                message: '代理服務達到速率上限',
                detail:
                  'RateLimitError: 429 Too Many Requests\n    at send (client.ts:41)',
              },
            },
            {
              kind: 'rerun' as const,
              at: start + 3600,
              seq: 31,
              data: {
                attempt: 2,
                reason: 'source_edited' as const,
                summary: '先前的嘗試已讀取設定檔，沒有改動任何檔案。',
              },
            },
            {
              kind: 'error' as const,
              at: start + 5900,
              seq: 32,
              data: {
                stage: 'delivery' as const,
                code: 'rate_limit',
                message: 'retry after 31 s',
                detail:
                  'DeliveryError: rate limit\n    at deliver (delivery.ts:120)\nCaused by: HTTP 429',
              },
            },
          ]
        : []),
    ],
    output: isComplete ? output : null,
    outcome:
      isComplete || current.id === 'fixture-pruned'
        ? {
            kind: 'delivered',
            delivery: {
              adapterId: current.adapterId,
              parts: [{ messageId: '88415', ok: true }],
            },
          }
        : {
            kind: current.silent
              ? 'silent'
              : current.error
                ? 'failed'
                : 'cancelled',
            ...(current.error && {
              error: {
                stage: 'delivery' as const,
                code: 'rate_limit',
                message: current.error,
                detail:
                  'DeliveryError: rate limit\n    at deliver (delivery.ts:120)\nCaused by: HTTP 429',
              },
            }),
            silentReason: current.silent ? '只是貼圖，沒有問題' : undefined,
          },
    supplements: isComplete
      ? [{ at: start + 27_000, afterEventSeq: 3, messageId: '88412' }]
      : [],
  };
}
const chatKey = ({
  adapterId,
  chatId,
}: {
  adapterId: string;
  chatId: string;
}) => JSON.stringify([adapterId, chatId]);
const summaries = allTasks.map((current, index): AdminTaskSummary => {
  const room =
    [...rooms.chats, ...allChats].find(
      (room) => chatKey(room) === chatKey(current),
    ) ?? chat;
  const source = (
    rooms.conversation(current.chatId)?.messages ?? mainConversation.messages
  ).find(({ seq }) => seq === current.sourceSeq);
  return {
    adapterId: current.adapterId,
    chatId: current.chatId,
    id: current.id,
    agentId: current.agentId,
    model: current.model,
    status: current.status,
    createdAt: current.createdAt,
    startedAt: current.startedAt,
    finishedAt: current.finishedAt,
    chatKey: chatKey(current),
    chatTitle: room.title ?? room.chatId,
    platform: room.platform,
    durationMs:
      current.finishedAt === null
        ? null
        : current.finishedAt - (current.startedAt ?? current.createdAt),
    error: current.error ?? null,
    // The record's outcome code; the list shows its message and code.
    errorCode: current.error ? 'rate_limit' : null,
    sender: taskSender(current),
    cachedInputTokens: current.cachedInputTokens ?? null,
    cacheWriteTokens: current.cacheWriteTokens ?? null,
    contextTokens: current.contextTokens ?? null,
    inputTokens: current.inputTokens ?? null,
    outputTokens: current.outputTokens ?? null,
    silent: current.silent ?? false,
    purpose: current.purpose ?? null,
    toolCount: current.tools.length,
    triggerReason:
      current.purpose === 'memory'
        ? null
        : index % 3 === 0
          ? ('mention' as const)
          : index % 3 === 1
            ? ('reply-to-bot' as const)
            : ('dm-owner' as const),
    triggerText:
      current.purpose === 'memory'
        ? null
        : (source?.text ?? room.preview?.text ?? null),
  };
});

type TaskKey = Pick<AdminTaskSummary, 'createdAt' | 'id'> & {
  durationMs?: number | null;
};

function compareTasks(a: TaskKey, b: TaskKey, sort: AdminTaskSort = 'newest') {
  if (sort === 'duration') {
    if (a.durationMs == null && b.durationMs != null) return 1;
    if (a.durationMs != null && b.durationMs == null) return -1;
    if (
      a.durationMs != null &&
      b.durationMs != null &&
      a.durationMs !== b.durationMs
    )
      return b.durationMs - a.durationMs;
  }
  const creation =
    a.createdAt - b.createdAt || (a.id < b.id ? -1 : Number(a.id > b.id));
  return sort === 'oldest' ? creation : -creation;
}

export function createFixtureReader(empty = false) {
  const listeners = new Set<(event: AdminEvent) => void>();
  const reader: AdminReader = {
    globalMemory: async () =>
      empty
        ? []
        : [
            'Agent birthday is January 22 (2026-12-02, msg 1, chat telegram-main/room)',
          ],
    agents: () => (empty ? [] : agents),
    approvals: () => (empty ? { approvals: [], grants: [] } : approvals),
    chat(ref, before) {
      const designed = empty
        ? undefined
        : rooms.conversation(ref.chatId, before);
      if (designed) return designed;
      const room = empty
        ? undefined
        : allChats.find((item) => chatKey(item) === chatKey(ref));
      if (!room) return;
      if (room.chatId !== chat.chatId) {
        const tasks = allTasks.filter(
          (item) => chatKey(item) === chatKey(room),
        );
        return { chat: room, messages: [], taskCount: tasks.length, tasks };
      }
      if (before !== undefined)
        return {
          ...mainConversation,
          older: undefined,
          tasks: [],
          messages: [
            {
              ...mainConversation.messages[0]!,
              seq: before - 1,
              text: '較早的聊天室訊息。',
              recordedAt: now - 2 * 86_400_000,
            },
          ],
        };
      return mainConversation;
    },
    chats: () =>
      empty
        ? []
        : [...rooms.chats, ...allChats].sort(
            (a, b) => (b.lastActivity ?? 0) - (a.lastActivity ?? 0),
          ),
    chatDetails: async (ref) => {
      if (empty) return;
      const designed = rooms.details(ref.chatId);
      if (designed) return designed;
      if (!allChats.some((room) => chatKey(room) === chatKey(ref))) return;
      return {
        allowlisted: true,
        grants: [],
        members: [],
        memory: { chat: [], global: [] },
        allowlistLog: [],
        unreadable: [],
      };
    },
    messageRaw: () => ({
      payload,
      message: {
        id: 1284,
        text: '請確認服務的健康檢查。',
        entities: [{ type: 'mention' }],
      },
    }),
    overview: (_, agent) => {
      const chats = empty
        ? []
        : allChats.filter(({ route }) => !agent || route.agentId === agent);
      return {
        ...overview,
        chats,
        totals: empty
          ? {
              chats: 0,
              failedToday: 0,
              pendingApprovals: 0,
              silentToday: 0,
              tasksToday: 0,
            }
          : // The overview lists at most 200 chats; the total counts all of them.
            { ...overview.totals, chats: chats.length + (agent ? 0 : 214) },
        tasks: empty ? { running: 0, queued: 0 } : overview.tasks,
      };
    },
    pendingApprovals: () => (empty ? 0 : 1),
    schedules: () => (empty ? { schedules: [] } : schedules),
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    task: async (id) => {
      const current = empty
        ? undefined
        : allTasks.find((item) => item.id === id);
      if (!current) return;
      const full = record(current);
      // Record retention removed the input, output, log and tool details.
      return current.id === prunedTask.id
        ? {
            ...full,
            events: [],
            output: null,
            cliAdditions: undefined,
            context: full.context.map((block) => ({
              ...block,
              text: undefined,
            })),
          }
        : full;
    },
    tasks: (filter) =>
      empty
        ? []
        : summaries
            .filter(
              (row) =>
                // The chat page's rooms list their tasks only in their own tab.
                (filter.chat !== undefined ||
                  !rooms.tasks.some(({ id }) => id === row.id)) &&
                (!filter.agent || row.agentId === filter.agent) &&
                (!filter.chat || row.chatKey === chatKey(filter.chat)) &&
                (!filter.platform || row.platform === filter.platform) &&
                (!filter.status || row.status === filter.status) &&
                (filter.since === undefined || row.createdAt >= filter.since) &&
                (filter.before === undefined ||
                  row.createdAt < filter.before) &&
                (!filter.q ||
                  row.triggerText
                    ?.toLowerCase()
                    .includes(filter.q.toLowerCase())) &&
                (!filter.cursor ||
                  compareTasks(row, filter.cursor, filter.sort) > 0),
            )
            .sort((a, b) => compareTasks(a, b, filter.sort))
            .slice(0, filter.limit + 1),
    toolCall: (id, seq) =>
      allTasks
        .find((item) => item.id === id)
        ?.tools.find((tool) => tool.seq === seq),
    trace: (id) => {
      const current = empty
        ? undefined
        : allTasks.find((item) => item.id === id);
      if (!current) return;
      return {
        chat:
          allChats.find((room) => chatKey(room) === chatKey(current)) ?? chat,
        task: current,
        spans: trace.spans.map((span) => ({
          ...span,
          startedAt: current.createdAt + span.startedAt - task.createdAt,
        })),
      };
    },
    workspace: () => workspace,
  };
  return {
    reader,
    rooms,
    emit: (event: AdminEvent) => {
      for (const listener of listeners) listener(event);
    },
  };
}
