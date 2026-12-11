import type {
  AdminOverview,
  AgentQuotaWindow,
  ChatRef,
  TextEntity,
} from '@tsugimori/plugin-sdk';
import type { ScheduleAddress, Store } from '@tsugimori/storage';
import type { Tracer } from '@tsugimori/trace';

import { defaultCompactAt, linkPart } from '@tsugimori/plugin-sdk';
import { scheduleRef } from '@tsugimori/scheduler';

import type { PluginRegistry } from './registry.ts';
import type { AttachmentStatus, Runtime } from './runtime.ts';
import type { Tasks } from './tasks.ts';

import { formatServiceTier } from './agent-settings.ts';
import { firstLine } from './checks.ts';
import { gatewayBuild } from './version.ts';
import { webhookCheckItem } from './webhooks.ts';

const messages = {
  en: {
    uptime: (age: string, time: string) => `up ${age} (started ${time})`,
    chat: 'This chat',
    labelSeparator: ': ',
    model: 'Model',
    effort: 'Effort',
    fast: 'Fast',
    fastOn: 'on',
    fastOff: 'off',
    unset: 'default',
    context: 'Context',
    contextUsage: (counts: string, percent: number) =>
      `${counts} (${percent}%)`,
    quota: 'Quota',
    quotaDaily: 'daily ',
    quotaWeekly: 'weekly ',
    quotaHours: (hours: number) => `${hours}h `,
    quotaMinutes: (minutes: number) => `${minutes}m `,
    quotaLeft: (percent: number) => `${percent}% left`,
    quotaReset: (time: string) => `, resets ${time}`,
    quotaReached: 'limit reached',
    unknown: 'unknown',
    compaction: 'Last compaction',
    compactionCount: (count: number) => `${count} total`,
    session: 'Session',
    privacy: 'Privacy',
    incognitoSince: (seq: string) => `Incognito on since message #${seq}`,
    incognitoOff: 'Incognito off',
    sessionAge: (age: string) => `active for ${age}`,
    modes: {
      manual: 'manual',
      'post-turn': 'post-turn',
      async: 'auto (async)',
      native: 'auto',
    },
    summary: 'Summary',
    covered: (count: number, time: string) =>
      `${count} ${count === 1 ? 'message' : 'messages'}, updated ${time}`,
    work: 'Work',
    stages: {
      preparing: 'preparing',
      context: 'assembling context',
      agent: 'running agent',
      approval: 'waiting for approval',
      compaction: 'compacting',
      delivery: 'sending',
    },
    running: 'running',
    runningCount: (count: number) => `${count} running`,
    runningFor: (duration: string, stage: string) =>
      `running for ${duration} (${stage})`,
    queued: (count: number) => `${count} queued`,
    approvals: 'Approvals',
    requestsInProgress: 'Requests in progress',
    arranging: 'being arranged',
    pending: (chat: number, total: number) => `${chat} here / ${total} total`,
    expires: (time: string) => `, earliest expiry ${time}`,
    lastApproval: 'Last approval',
    decisions: { approved: 'approved', denied: 'denied', expired: 'expired' },
    schedules: 'Schedules',
    active: (count: number) => `${count} active`,
    failed: 'failed',
    due: (time: string) => `, next ${time}`,
    system: 'System',
    webhookProbe: 'Ingress · webhook probe',
    richMessages: (enabled: boolean) =>
      `rich messages ${enabled ? 'on' : 'off'}`,
    componentSeparator: ', ',
    disabled: 'disabled',
    unavailable: 'unavailable',
    starting: 'starting',
    retrying: (attempt: number) => `retrying (attempt ${attempt})`,
    nextRetry: (time: string) => `, next retry ${time}`,
    sandbox: (enabled: boolean) =>
      `Sandbox ${enabled ? 'enabled' : 'disabled'}`,
    healthy: 'checks passing',
    failing: (count: number) =>
      `${count} ${count === 1 ? 'check' : 'checks'} failing`,
    units: ['d', 'h', 'm', 's'],
  },
  'zh-TW': {
    uptime: (age: string, time: string) => `已運作 ${age}（${time} 啟動）`,
    chat: '此聊天室',
    labelSeparator: '：',
    model: '模型',
    effort: '推理',
    fast: '快速',
    fastOn: '開',
    fastOff: '關',
    unset: '預設',
    context: '上下文',
    contextUsage: (counts: string, percent: number) =>
      `${counts}（${percent}%）`,
    quota: '額度',
    quotaDaily: '每日',
    quotaWeekly: '每週',
    quotaHours: (hours: number) => `${hours} 小時 `,
    quotaMinutes: (minutes: number) => `${minutes} 分鐘 `,
    quotaLeft: (percent: number) => `剩 ${percent}%`,
    quotaReset: (time: string) => `，${time} 重置`,
    quotaReached: '已達上限',
    unknown: '未知',
    compaction: '上次壓縮',
    compactionCount: (count: number) => `共 ${count} 次`,
    session: '對話',
    privacy: '隱私',
    incognitoSince: (seq: string) => `自訊息 #${seq} 起開啟無痕模式`,
    incognitoOff: '無痕模式已關閉',
    sessionAge: (age: string) => `已持續 ${age}`,
    modes: {
      manual: '手動',
      'post-turn': '回合後',
      async: '自動（非同步）',
      native: '自動',
    },
    summary: '摘要',
    covered: (count: number, time: string) => `${count} 則訊息，${time} 更新`,
    work: '工作',
    stages: {
      preparing: '準備中',
      context: '組裝上下文',
      agent: '代理程式執行中',
      approval: '等待核准',
      compaction: '壓縮中',
      delivery: '傳送中',
    },
    running: '運作中',
    runningCount: (count: number) => `${count} 個任務執行中`,
    runningFor: (duration: string, stage: string) =>
      `執行中 ${duration}（${stage}）`,
    queued: (count: number) => `${count} 則排隊`,
    approvals: '待核准',
    requestsInProgress: '處理中的請求',
    arranging: '安排中',
    pending: (chat: number, total: number) =>
      `此聊天室 ${chat} 件／共 ${total} 件`,
    expires: (time: string) => `，最早 ${time} 到期`,
    lastApproval: '最近核准結果',
    decisions: { approved: '已核准', denied: '已拒絕', expired: '已逾時' },
    schedules: '排程',
    active: (count: number) => `${count} 項啟用`,
    failed: '失敗',
    due: (time: string) => `，下次 ${time}`,
    system: '系統',
    webhookProbe: '入口 · Webhook 探測',
    richMessages: (enabled: boolean) => `富文字訊息：${enabled ? '開' : '關'}`,
    componentSeparator: '、',
    disabled: '已停用',
    unavailable: '無法使用',
    starting: '啟動中',
    retrying: (attempt: number) => `重試中（第 ${attempt} 次）`,
    nextRetry: (time: string) => `，下次 ${time}`,
    sandbox: (enabled: boolean) => `沙箱${enabled ? '已啟用' : '已停用'}`,
    healthy: '環境檢查正常',
    failing: (count: number) => `環境檢查 ${count} 項未通過`,
    units: [' 天', ' 小時', ' 分鐘', ' 秒'],
  },
};

const separator = ' · ';
const maxStatusLength = 4_096;

export function contextCard(
  {
    store,
    trace,
  }: {
    store: Pick<Store, 'taskTrace'>;
    trace: Pick<Tracer, 'latestSessionSpan' | 'sessionHistory'>;
  },
  scope: string | undefined,
  locale: 'en' | 'zh-TW',
  incognitoId: number | null,
) {
  const zh = locale === 'zh-TW';
  const number = new Intl.NumberFormat(locale);
  const lines = [
    incognitoId === null
      ? messages[locale].incognitoOff
      : messages[locale].incognitoSince(number.format(incognitoId)),
  ];
  if (!scope)
    return [
      ...lines,
      zh
        ? '此聊天室目前沒有使用中的代理程式工作階段。'
        : 'There is no active agent session in this chat.',
    ].join('\n');
  const usage = trace.latestSessionSpan(scope, 'usage')?.attrs;
  const window = trace.latestSessionSpan(scope, 'contextWindow')?.attrs
    .contextWindow;
  const run = trace.latestSessionSpan(scope, 'run')?.attrs;
  const taskRuns =
    typeof run?.taskId === 'string'
      ? store
          .taskTrace(run.taskId)
          .filter(
            ({ name, attrs }) =>
              name === 'agent.run' && attrs.sessionScope === scope,
          )
      : [];
  const sumBlocks = (key: 'contextBlocks' | 'contextChars') => {
    if (!taskRuns.length) return run?.[key];
    let total = 0;
    for (const { attrs } of taskRuns) {
      const value = attrs[key];
      if (typeof value !== 'number') return;
      total += value;
    }
    return total;
  };
  const tasks = trace.sessionHistory(scope).tasks ?? 0;
  const count = (value: unknown) =>
    typeof value === 'number' ? number.format(value) : messages[locale].unknown;
  const taskMode = taskRuns.at(0)?.attrs.sessionMode ?? run?.sessionMode;
  const mode =
    taskMode === 'new'
      ? zh
        ? '新工作階段'
        : 'new'
      : taskMode === 'resume'
        ? zh
          ? '延續'
          : 'resume'
        : messages[locale].unknown;
  const context = count(usage?.contextTokens);
  const input = count(usage?.inputTokens);
  const blocks = count(sumBlocks('contextBlocks'));
  const blockChars = count(sumBlocks('contextChars'));
  const tools = count(run?.toolDefinitions);
  const toolChars = count(run?.toolDefinitionChars);
  return [
    ...lines,
    ...(zh
      ? [
          `工作階段：${mode} · ${number.format(tasks)} 個任務`,
          `Token：上下文 ${context} · 輸入 ${input} · 模型上限 ${count(window)}`,
          `上下文區塊：${blocks} 個 · ${blockChars} 字元`,
          `工具定義：${tools} 個 · ${toolChars} 字元（說明與結構描述）`,
        ]
      : [
          `Session: ${mode} · ${number.format(tasks)} ${tasks === 1 ? 'task' : 'tasks'}`,
          `Tokens: ${context} context · ${input} input · ${count(window)} model window`,
          `Context blocks: ${blocks} · ${blockChars} chars`,
          `Tool definitions: ${tools} · ${toolChars} description and schema chars`,
        ]),
  ].join('\n');
}

interface StatusDependencies {
  build?: { revision?: string; version: string };
  ingress?: AdminOverview['ingress'];
  operator?: boolean;
  registry: Pick<PluginRegistry, 'supportsRichMessages'>;
  /** One line per registered runner, shown to the owner only. */
  runners?: readonly string[];
  runtime: Pick<Runtime, 'attachments' | 'config' | 'environmentReports'>;
  sandboxEnabled: boolean;
  showRecentApproval?: boolean;
  startedAt: number;
  store: Pick<
    Store,
    'approvalStatus' | 'getChat' | 'getSummaryStatus' | 'scheduleStatus'
  >;
  tasks: Pick<Tasks, 'status'>;
  trace: Pick<Tracer, 'latestSessionSpan' | 'sessionHistory'>;
}

export function statusCard(
  {
    build = gatewayBuild,
    runtime,
    sandboxEnabled,
    operator = false,
    registry,
    runners = [],
    showRecentApproval,
    startedAt,
    ingress = { publications: [], probe: { state: 'unconfigured' } },
    store,
    tasks,
    trace,
  }: StatusDependencies,
  chat: ChatRef,
  target: ScheduleAddress,
  now = Date.now(),
) {
  const { locale, timezone } = runtime.config;
  const m = messages[locale];
  const { format } = new Intl.DateTimeFormat('sv-SE', {
    dateStyle: 'short',
    timeStyle: 'short',
    timeZone: timezone,
    hourCycle: 'h23',
  });
  const today = format(now).slice(0, 10);
  const date = (timestamp: number) => {
    const local = format(timestamp);
    const clock = local.slice(-5);
    return local.startsWith(today)
      ? clock
      : `${local.slice(5, 10).replace('-', '/')} ${clock}`;
  };
  const elapsed = (from: number) => duration(now - from, m.units);
  const tokenCount = (value: unknown) =>
    typeof value === 'number' ? compactTokens(value) : m.unknown;
  const entities: TextEntity[] = [];
  let text = '';
  let hasChat = false;

  function bold(label: string) {
    entities.push({ type: 'bold', offset: text.length, length: label.length });
    text += label;
  }
  function section(icon: string, title: string) {
    text += `\n\n${icon} `;
    bold(title);
  }
  function field(label: string, ...details: string[]) {
    if (!hasChat) {
      section('💬', m.chat);
      hasChat = true;
    }
    text += '\n';
    inlineField(label, details.filter(Boolean).join(separator));
  }
  function inlineField(label: string, value: string) {
    bold(label);
    text += m.labelSeparator + value;
  }

  const { platforms, agents } = runtime.attachments;
  const components = [
    ...platforms.map((entry) => ({
      name: entry.label ? `${entry.id}${separator}${entry.label}` : entry.id,
      entry,
    })),
    ...agents.map((entry) => ({ name: agentName(entry), entry })),
  ];
  const probe = webhookCheckItem(ingress.probe);
  const failures = [
    probe,
    ...(ingress.checks ?? []),
    ...ingress.publications.map(({ state }) => ({
      status: state === 'failed' ? 'fail' : 'ok',
    })),
    ...runtime.environmentReports.filter(
      ({ capabilities }) => !capabilities?.includes('webhook'),
    ),
  ].filter(({ status }) => status === 'fail').length;
  const health = components.some(({ entry }) => entry.state === 'unavailable')
    ? '🔴'
    : failures ||
        components.some(
          ({ entry }) =>
            entry.state === 'starting' || entry.state === 'retrying',
        )
      ? '🟡'
      : '🟢';
  text = `${health} `;
  bold('tsugimori');
  if (build.version !== '0.0.0') text += ` v${build.version}`;
  if (build.revision) text += ` ${build.revision}`;
  text += separator + m.uptime(elapsed(startedAt), date(startedAt));

  const work = tasks.status(chat);
  const currentChat = store.getChat(chat);
  const incognitoId = currentChat?.incognitoId;
  const { agentId, defaults, quota, serviceTier, thinking } = work;
  if (agentId) {
    const agent = agents.find(({ id }) => id === agentId);
    field('Agent', agent ? agentName(agent) : agentId);
    const model = work.model === 'default' ? undefined : work.model;
    field(m.model, model ?? defaults?.model ?? m.unset);
    text += separator;
    inlineField(m.effort, thinking ?? defaults?.effort ?? m.unset);
    text += separator;
    inlineField(
      m.fast,
      formatServiceTier(
        serviceTier === undefined ? defaults?.serviceTier : serviceTier,
        m,
      ),
    );

    const scope = work.sessionScope;
    const usage = scope ? trace.latestSessionSpan(scope, 'context') : undefined;
    const used = usage?.attrs.contextTokens;
    const window = scope
      ? trace.latestSessionSpan(scope, 'contextWindow')?.attrs.contextWindow
      : undefined;
    const limit =
      typeof window === 'number' && window > 0
        ? window
        : (work.compactAt ?? defaultCompactAt);
    field(
      m.context,
      typeof used === 'number'
        ? m.contextUsage(
            `${tokenCount(used)} / ${tokenCount(limit)}`,
            Math.round((100 * used) / limit),
          )
        : m.unknown,
    );
    if (quota) {
      const details = [
        quotaWindow(quota.primary, m, date, now),
        quotaWindow(quota.secondary, m, date, now),
        quota.rateLimitReachedType ? m.quotaReached : '',
      ].filter(Boolean);
      if (details.length) field(m.quota, ...details);
    }
    const history = scope ? trace.sessionHistory(scope) : undefined;
    if (history) {
      const since = history.createdAt ?? history.firstActivityAt;
      field(
        m.session,
        since === undefined
          ? m.unknown
          : m.sessionAge(duration(now - since, m.units, true)),
      );
    }
    const compacted = scope
      ? trace.latestSessionSpan(scope, 'compaction')
      : undefined;
    if (compacted) {
      const { trigger, tokensBefore, tokensAfter } = compacted.attrs;
      const mode =
        typeof trigger === 'string' && Object.hasOwn(m.modes, trigger)
          ? m.modes[trigger as keyof typeof m.modes]
          : m.unknown;
      field(
        m.compaction,
        date(compacted.endedAt),
        mode,
        `${tokenCount(tokensBefore)} → ${tokenCount(tokensAfter)}`,
        history?.compactions ? m.compactionCount(history.compactions) : '',
      );
    }
  }
  if (currentChat)
    field(
      m.privacy,
      incognitoId == null
        ? m.incognitoOff
        : m.incognitoSince(new Intl.NumberFormat(locale).format(incognitoId)),
    );
  const summary =
    incognitoId == null ? store.getSummaryStatus(chat) : undefined;
  if (summary)
    field(
      m.summary,
      m.covered(
        summary.messages,
        summary.updatedAt === null ? m.unknown : date(summary.updatedAt),
      ),
    );

  const { running, queued } = work;
  if (running.length || queued) {
    field(
      m.work,
      running.length > 1 ? m.runningCount(running.length) : '',
      ...running.map(({ startedAt, stage }) =>
        m.runningFor(
          elapsed(startedAt),
          operator && stage === 'approval' ? m.arranging : m.stages[stage],
        ),
      ),
      queued ? m.queued(queued) : '',
    );
  }

  const approvals = store.approvalStatus(
    chat,
    now,
    showRecentApproval && !operator,
    operator,
  );
  if (approvals.total)
    field(
      operator ? m.requestsInProgress : m.approvals,
      m.pending(approvals.chat, approvals.total) +
        (approvals.nextExpiry === null
          ? ''
          : m.expires(date(approvals.nextExpiry))),
    );
  const latest = approvals.latest;
  if (
    latest &&
    (latest.status === 'approved' ||
      latest.status === 'denied' ||
      latest.status === 'expired')
  )
    field(
      m.lastApproval,
      m.decisions[latest.status],
      incognitoId == null ? (latest.failureReason ?? '') : '',
    );

  const { count, next, failed } = store.scheduleStatus(
    chat.adapterId,
    target,
    operator ? chat.chatId : undefined,
  );
  if (count || failed) {
    let details = m.active(count);
    if (next?.nextDueAt != null) {
      const { action } = next;
      const content = shortText(
        action.kind === 'message' ? action.text : action.prompt,
        30,
      );
      details += `${m.due(date(next.nextDueAt))} #${scheduleRef(next.id)}`;
      if (content && incognitoId == null) details += ` ${content}`;
    }
    field(
      m.schedules,
      details,
      failed ? `#${scheduleRef(failed.id)} ${m.failed}` : '',
      !operator && incognitoId == null ? (failed?.failureReason ?? '') : '',
    );
  }

  section('🖥', m.system);
  text += '\n';
  inlineField(
    m.webhookProbe,
    [
      locale === 'zh-TW'
        ? (probe.localized?.[locale]?.detail ?? probe.detail)
        : probe.detail,
      ingress.probe.baseUrl && linkPart(ingress.probe.baseUrl),
    ]
      .filter(Boolean)
      .join(separator),
  );
  if (!operator) {
    for (const { name, state, url, reason } of ingress.publications)
      if (state !== 'unconfigured')
        text +=
          '\n' +
          [name, state, url && linkPart(url), reason]
            .filter(Boolean)
            .join(separator);
    for (const { title, status, detail, localized } of ingress.checks ?? []) {
      if (status !== 'fail') continue;
      const translation = locale === 'zh-TW' ? localized?.[locale] : undefined;
      text +=
        '\n' +
        [translation?.title ?? title, translation?.detail ?? detail].join(
          separator,
        );
    }
  }
  if (!operator) for (const line of runners) text += `\n${line}`;
  const runningNames = components
    .filter(({ entry }) => entry.state === 'running')
    .map(({ name }) => name);
  if (runningNames.length)
    text += `\n${runningNames.join(m.componentSeparator)} ${m.running}`;
  for (const { name, entry } of components) {
    if (entry.state !== 'running')
      text += `\n${name} ${attachmentState(entry, m, locale, date, now, operator)}`;
  }
  for (const {
    target,
    startup,
    status,
    title,
    detail,
    fix,
    localized,
  } of runtime.environmentReports) {
    if (!target.startsWith('plugin/') || !startup || status !== 'fail')
      continue;
    const translation = locale === 'zh-TW' ? localized?.[locale] : undefined;
    text += `\n${[target.slice('plugin/'.length), translation?.title ?? title, translation?.detail ?? detail, fix?.command?.join(' ') ?? (translation ? translation.hint : fix?.hint)].filter(Boolean).join(separator)}`;
  }
  for (const platform of runtime.config.platforms) {
    if (registry.supportsRichMessages(platform.kind))
      text += `\n${platform.id}${separator}${m.richMessages(platform.richMessages === true)}`;
  }
  text += `\n${m.sandbox(sandboxEnabled)}${separator}${failures ? m.failing(failures) : m.healthy}`;

  if (text.length > maxStatusLength) {
    const prefix = text
      .slice(0, maxStatusLength - 1)
      .replace(/[\uD800-\uDBFF]$/u, '');
    return {
      text: prefix + '…',
      entities: entities.filter(
        ({ offset, length }) => offset + length <= prefix.length,
      ),
      parseTextMentions: false,
    };
  }
  return { text, entities, parseTextMentions: false };
}

type StatusMessages = (typeof messages)[keyof typeof messages];

function agentName({
  id,
  implementation,
  kind,
}: Runtime['attachments']['agents'][number]) {
  const name = implementation || kind;
  return id === kind ? name : `${id}${separator}${name}`;
}

function attachmentState(
  entry: AttachmentStatus,
  m: StatusMessages,
  locale: Runtime['config']['locale'],
  date: (timestamp: number) => string,
  now: number,
  operator: boolean,
) {
  if (entry.state === 'retrying')
    return (
      m.retrying(entry.attempt) +
      (entry.retryAt >= now ? m.nextRetry(date(entry.retryAt)) : '')
    );
  if (entry.state === 'unavailable') {
    const { failure } = entry;
    const localized =
      locale === 'zh-TW' ? failure?.localized?.[locale] : undefined;
    // The state word already says it failed, so the cause leads.
    const reason = operator
      ? undefined
      : ((failure?.cause && firstLine(failure.cause)) ??
        localized?.detail ??
        localized?.hint ??
        failure?.detail);
    return reason
      ? `${m.unavailable}${separator}${shortText(reason, 72)}`
      : m.unavailable;
  }
  return m[entry.state];
}

function quotaWindow(
  window: AgentQuotaWindow | undefined,
  m: StatusMessages,
  date: (timestamp: number) => string,
  now: number,
) {
  if (!window) return '';
  const { windowDurationMins: minutes, resetsAt, usedPercent } = window;
  let label = '';
  if (minutes === 10_080) label = m.quotaWeekly;
  else if (minutes === 1_440) label = m.quotaDaily;
  else if (minutes !== undefined && minutes > 0)
    label =
      minutes % 60 === 0 ? m.quotaHours(minutes / 60) : m.quotaMinutes(minutes);

  const known = resetsAt !== undefined && Math.abs(resetsAt) <= 8.64e12;
  // Usage cached before a reset no longer describes the window.
  if (usedPercent === undefined || (known && resetsAt * 1_000 <= now))
    return label + m.unknown;
  const left = Math.max(0, Math.min(100, Math.round(100 - usedPercent)));
  const reset = known ? m.quotaReset(date(resetsAt * 1_000)) : '';
  return label + m.quotaLeft(left) + reset;
}

function compactTokens(tokens: number) {
  if (tokens < 1_000) return String(tokens);
  const millions = tokens >= 999_500;
  const scaled = tokens / (millions ? 1_000_000 : 1_000);
  const rounded =
    scaled < 10 ? Math.round(scaled * 10) / 10 : Math.round(scaled);
  return `${rounded}${millions ? 'M' : 'k'}`;
}

function duration(ms: number, units: string[], roundMinutes = false) {
  let seconds = Math.max(0, Math.floor(ms / 1_000));
  if (roundMinutes && seconds >= 60) seconds = Math.round(seconds / 60) * 60;
  const values = (
    seconds >= 60 ? [86_400, 3_600, 60] : [86_400, 3_600, 60, 1]
  ).map((unit, index) => {
    const value = Math.floor(seconds / unit);
    seconds %= unit;
    return value ? `${value}${units[index]}` : '';
  });
  return values.filter(Boolean).slice(0, 2).join(' ') || `0${units[3]}`;
}

function shortText(text: string, limit: number) {
  const compact = text.replace(/\s+/gu, ' ').trim();
  const characters = Array.from(compact);
  return characters.length > limit
    ? characters.slice(0, limit - 1).join('') + '…'
    : compact;
}
