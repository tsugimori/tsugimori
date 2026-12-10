import type { AgentDefaults, AgentQuota } from '@tsugimori/plugin-sdk';
import type { ScheduleRecord, TraceSpan } from '@tsugimori/storage';

import { parseConfig } from '@tsugimori/config';
import { renderCodeMarks } from '@tsugimori/plugin-sdk';
import { SqliteStore } from '@tsugimori/storage-sqlite';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { messageParts as lineMessageParts } from '../../../plugins/platform-line/src/message-text.ts';
import { telegramMessageParts } from '../../../plugins/platform-telegram/src/message-text.ts';
import { failureText } from '../src/checks.ts';
import { statusCard } from '../src/status.ts';
import { systemMessages } from '../src/system-messages.ts';

type Dependencies = Parameters<typeof statusCard>[0];
type Work = ReturnType<Dependencies['tasks']['status']>;

const chat = { adapterId: 'telegram-main', chatId: 'room_9' };
const other = { ...chat, chatId: 'elsewhere' };
const target = { chatId: 'room', threadId: '9' };
const now = localTime(13, 33, 52);
const startedAt = localTime(13, 29, 12);
const compactedAt = localTime(13, 3, 45);

const fullSnapshots = {
  en: [
    '🟢 tsugimori c731004 · up 4m (started 13:29)',
    '',
    '💬 This chat',
    'Agent: Codex App Server',
    'Model: default · Effort: default · Fast: default',
    'Context: 24k / 250k (10%)',
    'Quota: weekly 86% left, resets 12/02 07:16',
    'Session: active for 31m',
    'Last compaction: 13:03 · post-turn · 48k → 12k · 3 total',
    'Privacy: Incognito off',
    'Summary: 60 messages, updated 13:03',
    'Work: running for 7s (running agent) · 1 queued',
    'Approvals: 1 here / 2 total, earliest expiry 13:40',
    'Schedules: 2 active, next 13:40 #abcdef *raw* 1234567890123456789012🙂…',
    '',
    '🖥 System',
    'Ingress · webhook probe: Unconfigured',
    'telegram-main, Codex App Server running',
    'Sandbox enabled · checks passing',
  ],
  'zh-TW': [
    '🟢 tsugimori c731004 · 已運作 4 分鐘（13:29 啟動）',
    '',
    '💬 此聊天室',
    'Agent：Codex App Server',
    '模型：預設 · 推理：預設 · 快速：預設',
    '上下文：24k / 250k（10%）',
    '額度：每週剩 86%，12/02 07:16 重置',
    '對話：已持續 31 分鐘',
    '上次壓縮：13:03 · 回合後 · 48k → 12k · 共 3 次',
    '隱私：無痕模式已關閉',
    '摘要：60 則訊息，13:03 更新',
    '工作：執行中 7 秒（代理程式執行中） · 1 則排隊',
    '待核准：此聊天室 1 件／共 2 件，最早 13:40 到期',
    '排程：2 項啟用，下次 13:40 #abcdef *raw* 1234567890123456789012🙂…',
    '',
    '🖥 系統',
    '入口 · Webhook 探測：未設定',
    'telegram-main、Codex App Server 運作中',
    '沙箱已啟用 · 環境檢查正常',
  ],
};

const labels = {
  en: [
    'tsugimori',
    'This chat',
    'Agent',
    'Model',
    'Effort',
    'Fast',
    'Context',
    'Quota',
    'Session',
    'Last compaction',
    'Privacy',
    'Summary',
    'Work',
    'Approvals',
    'Schedules',
    'System',
    'Ingress · webhook probe',
  ],
  'zh-TW': [
    'tsugimori',
    '此聊天室',
    'Agent',
    '模型',
    '推理',
    '快速',
    '上下文',
    '額度',
    '對話',
    '上次壓縮',
    '隱私',
    '摘要',
    '工作',
    '待核准',
    '排程',
    '系統',
    '入口 · Webhook 探測',
  ],
};

const codex = {
  id: 'codex',
  implementation: 'Codex App Server',
  kind: 'codex',
  state: 'running',
} as const;

const weekly: AgentQuota = {
  primary: {
    usedPercent: 14,
    windowDurationMins: 10_080,
    resetsAt: Date.UTC(2026, 11, 1, 23, 16) / 1_000,
  },
};

for (const locale of ['en', 'zh-TW'] as const) {
  const zh = locale === 'zh-TW';

  test(`renders the healthy status card in ${locale}`, (t) => {
    const store = new SqliteStore(':memory:');
    t.after(() => store.close());
    const deps = dependencies(store, locale, { quota: weekly });
    const card = statusCard(deps, chat, target, now);
    const expected = fullSnapshots[locale];
    assert.deepEqual(card.text.split('\n'), [
      ...expected.slice(0, 8),
      ...expected.slice(-5),
    ]);
  });

  test(`renders the full status card with chat activity in ${locale}`, (t) => {
    t.mock.method(Date, 'now', () => compactedAt);
    const store = new SqliteStore(':memory:');
    t.after(() => store.close());
    prepareStore(store);
    const deps = dependencies(store, locale, {
      quota: weekly,
      running: [{ startedAt: now - 7_000, stage: 'agent', taskId: 'active' }],
      queued: 1,
    });
    const context = deps.trace.latestSessionSpan;
    deps.trace = {
      latestSessionSpan: (scope, kind) =>
        kind === 'compaction'
          ? span('agent.compaction', compactedAt, {
              trigger: 'post-turn',
              tokensBefore: 48_000,
              tokensAfter: 12_000,
            })
          : context(scope, kind),
      sessionHistory: () => ({
        compactions: 3,
        createdAt: now - (30 * 60 + 54) * 1_000,
      }),
    };
    const card = statusCard(deps, chat, target, now);
    assert.deepEqual(card.text.split('\n'), fullSnapshots[locale]);
    assert.equal(card.parseTextMentions, false);
    assert.deepEqual(
      card.entities.map(({ type, offset, length }) => [
        type,
        card.text.slice(offset, offset + length),
      ]),
      labels[locale].map((label) => ['bold', label]),
    );

    const schedule = store.getSchedule('abcdef-next');
    assert.ok(schedule);
    assert.ok(
      store.updateSchedule(
        {
          ...schedule,
          timezone: 'UTC',
          trigger: {
            kind: 'cron',
            expr: '40 * * * *',
            firstDueAt: localTime(12, 40),
          },
        },
        schedule,
        10,
      ),
    );
    assert.deepEqual(
      statusCard(deps, chat, target, now).text.split('\n'),
      fullSnapshots[locale],
    );
  });

  test(`shows a runner ID in the status card as inline code on Telegram in ${locale}`, (t) => {
    const store = new SqliteStore(':memory:');
    t.after(() => store.close());
    const runners = systemMessages(locale).runners;
    const line = runners.line(
      'b9b707ac',
      [
        runners.status.connected,
        runners.status.version('c731004'),
        runners.status.git('Bot <bot@example.com>'),
      ].join(' · '),
    );
    const card = statusCard(
      { ...dependencies(store, locale), runners: [line] },
      chat,
      target,
      now,
    );
    const rendered = renderCodeMarks({ chatId: target.chatId, ...card });
    const plain = card.text.replace(/[]/gu, '');
    // The card keeps its text and bold labels; only the marks become code.
    assert.equal(rendered.text, plain);
    assert.equal('format' in rendered, false);
    assert.deepEqual(
      rendered.entities
        ?.filter(({ type }) => type === 'bold')
        .map(({ offset, length }) => plain.slice(offset, offset + length)),
      card.entities.map(({ offset, length }) =>
        card.text.slice(offset, offset + length),
      ),
    );

    const [part, ...rest] = telegramMessageParts(rendered);
    assert.equal(rest.length, 0);
    assert.ok(part);
    assert.doesNotMatch(part.text, /[]/u);
    assert.ok(part.text.split('\n').includes(line.replace(/[]/gu, '')));
    const spans = (part.entities ?? []).map(({ type, offset, length }) => [
      type,
      part.text.slice(offset, offset + length),
    ]);
    assert.deepEqual(
      spans.filter(([type]) => type === 'code'),
      [
        ['code', 'b9b707ac'],
        ['code', 'c731004'],
        ['code', 'Bot <bot@example.com>'],
      ],
    );
    assert.deepEqual(
      spans.filter(([type]) => type === 'bold'),
      card.entities.map(({ offset, length }) => [
        'bold',
        card.text.slice(offset, offset + length),
      ]),
    );

    // A platform without formatting gets the text without marks.
    assert.deepEqual(lineMessageParts(rendered), [plain]);
  });

  test(`a status card without code marks renders on Telegram as before in ${locale}`, (t) => {
    const store = new SqliteStore(':memory:');
    t.after(() => store.close());
    const card = statusCard(dependencies(store, locale), chat, target, now);
    const message = { chatId: target.chatId, ...card };
    assert.equal(renderCodeMarks(message), message);
    const [part] = telegramMessageParts(message);
    assert.equal(part?.text, card.text);
    assert.deepEqual(
      part?.entities,
      card.entities.map(({ type, offset, length }) => ({
        type,
        offset,
        length,
      })),
    );
  });

  test(`reports rich messages for platforms that declare the option in ${locale}`, (t) => {
    const store = new SqliteStore(':memory:');
    t.after(() => store.close());
    const deps = dependencies(store, locale);
    const config = parseConfig(
      JSON.stringify({
        locale,
        platforms: [
          {
            id: 'telegram-rich',
            kind: 'telegram',
            tokenEnv: 'TOKEN_A',
            richMessages: true,
          },
          { id: 'telegram-rich-off', kind: 'telegram', tokenEnv: 'TOKEN_B' },
          { id: 'other-plain', kind: 'other' },
        ],
      }),
      { agentKinds: new Set(), platformKinds: new Set(['telegram', 'other']) },
    );
    const lines = statusCard(
      {
        ...deps,
        registry: { supportsRichMessages: (kind) => kind === 'telegram' },
        runtime: { ...deps.runtime, config },
      },
      chat,
      target,
      now,
    ).text.split('\n');
    const rich = lines.filter((line) =>
      line.includes(zh ? '富文字' : 'rich messages'),
    );
    assert.deepEqual(
      rich.map((line) => line.split(/ · /u)[0]),
      ['telegram-rich', 'telegram-rich-off'],
    );
    assert.match(rich[0]!, zh ? /開$/u : /on$/iu);
    assert.match(rich[1]!, zh ? /關$/u : /off$/iu);
  });

  test(`shows degraded components and aliased agent names in ${locale}`, (t) => {
    const store = new SqliteStore(':memory:');
    t.after(() => store.close());
    const deps = dependencies(store, locale, { agentId: 'claude' });
    const attachments: Dependencies['runtime']['attachments'] = {
      platforms: [
        { id: 'telegram-main', state: 'running' },
        {
          id: 'telegram-backup',
          state: 'retrying',
          attempt: 2,
          retryAt: localTime(13, 40),
        },
        { id: 'telegram-new', state: 'starting' },
      ],
      agents: [
        { ...codex },
        {
          id: 'claude',
          kind: 'claude-sdk',
          implementation: 'Claude Agent SDK',
          state: 'running',
        },
        { id: 'custom', kind: 'other', state: 'disabled' },
      ],
    };
    const runtime = { ...deps.runtime, attachments };
    const render = () =>
      statusCard({ ...deps, runtime }, chat, target, now).text;
    assert.match(render(), /^🟡 tsugimori/u);
    assert.ok(
      render().includes(
        zh
          ? 'Agent：claude · Claude Agent SDK'
          : 'Agent: claude · Claude Agent SDK',
      ),
    );
    assert.deepEqual(
      render().split('\n').slice(-7),
      zh
        ? [
            '🖥 系統',
            '入口 · Webhook 探測：未設定',
            'telegram-main、Codex App Server、claude · Claude Agent SDK 運作中',
            'telegram-backup 重試中（第 2 次），下次 13:40',
            'telegram-new 啟動中',
            'custom · other 已停用',
            '沙箱已啟用 · 環境檢查正常',
          ]
        : [
            '🖥 System',
            'Ingress · webhook probe: Unconfigured',
            'telegram-main, Codex App Server, claude · Claude Agent SDK running',
            'telegram-backup retrying (attempt 2), next retry 13:40',
            'telegram-new starting',
            'custom · other disabled',
            'Sandbox enabled · checks passing',
          ],
    );

    attachments.platforms.splice(1);
    runtime.environmentReports = ['git', 'exec'].map((id) => ({
      detail: `${id} is unavailable.`,
      target: 'core',
      id,
      title: id,
      status: 'fail',
    }));
    assert.match(render(), /^🟡 tsugimori/u);
    assert.ok(
      render().endsWith(zh ? '環境檢查 2 項未通過' : '2 checks failing'),
    );
    attachments.agents[0] = { ...codex, state: 'unavailable' };
    assert.match(render(), /^🔴 tsugimori/u);
    assert.ok(
      render()
        .split('\n')
        .includes(
          zh ? 'Codex App Server 無法使用' : 'Codex App Server unavailable',
        ),
    );

    // A translation without a hint must not fall back to the English hint.
    const browser = {
      target: 'plugin/browser',
      startup: true,
      id: 'chromium',
      title: 'Chromium',
      status: 'fail',
      detail: 'Chromium is missing.',
      fix: { hint: 'Install Chromium.' },
      localized: {
        'zh-TW': { title: 'Chromium 瀏覽器', detail: '缺少 Chromium。' },
      },
    } as const;
    runtime.environmentReports = [browser];
    assert.ok(
      render()
        .split('\n')
        .includes(
          zh
            ? 'browser · Chromium 瀏覽器 · 缺少 Chromium。'
            : 'browser · Chromium · Chromium is missing. · Install Chromium.',
        ),
    );
    assert.equal(
      failureText([browser], locale),
      zh
        ? 'plugin/browser · Chromium 瀏覽器：缺少 Chromium。'
        : 'plugin/browser · Chromium: Install Chromium.',
    );
  });

  test(`labels known and unknown chat settings in ${locale}`, (t) => {
    const store = new SqliteStore(':memory:');
    t.after(() => store.close());
    const settings = (
      defaults: AgentDefaults | undefined,
      thinking?: string,
      serviceTier?: string | null,
      model = 'default',
    ) =>
      statusCard(
        dependencies(store, locale, { defaults, model, thinking, serviceTier }),
        chat,
        target,
        now,
      ).text.split('\n')[4];
    assert.equal(
      settings({ model: 'gpt-6.2-sol', effort: 'high', serviceTier: 'fast' }),
      zh
        ? '模型：gpt-6.2-sol · 推理：high · 快速：開'
        : 'Model: gpt-6.2-sol · Effort: high · Fast: on',
    );
    assert.equal(
      settings({ serviceTier: 'fast' }, undefined, null),
      zh
        ? '模型：預設 · 推理：預設 · 快速：預設'
        : 'Model: default · Effort: default · Fast: default',
    );
    assert.equal(
      settings({ model: 'gpt-6.2-sol' }, 'low', 'default'),
      zh
        ? '模型：gpt-6.2-sol · 推理：low · 快速：關'
        : 'Model: gpt-6.2-sol · Effort: low · Fast: off',
    );
    assert.equal(
      settings(undefined, 'raw effort', 'flex-tier', 'raw model'),
      zh
        ? '模型：raw model · 推理：raw effort · 快速：flex-tier'
        : 'Model: raw model · Effort: raw effort · Fast: flex-tier',
    );
  });

  test(`formats compact token counts and quota windows in ${locale}`, (t) => {
    const store = new SqliteStore(':memory:');
    t.after(() => store.close());
    const deps = dependencies(store, locale, {
      quota: {
        primary: {
          usedPercent: 10,
          windowDurationMins: 300,
          resetsAt: localTime(14, 15) / 1_000,
        },
        secondary: { usedPercent: 104, windowDurationMins: 1_440 },
        rateLimitReachedType: 'rate_limit_reached',
      },
    });
    const render = () => statusCard(deps, chat, target, now).text.split('\n');
    for (const [tokens, label] of [
      [999, '999'],
      [1_000, '1k'],
      [9_500, '9.5k'],
      [24_419, '24k'],
      [250_000, '250k'],
      [1_200_000, '1.2M'],
    ] as const) {
      deps.trace.latestSessionSpan = (_, kind) =>
        kind === 'context'
          ? span('agent.context', now, { contextTokens: tokens })
          : undefined;
      const percent = Math.round(tokens / 2_500);
      assert.equal(
        render()[5],
        zh
          ? `上下文：${label} / 250k（${percent}%）`
          : `Context: ${label} / 250k (${percent}%)`,
      );
    }
    assert.equal(
      render()[6],
      zh
        ? '額度：5 小時 剩 90%，14:15 重置 · 每日剩 0% · 已達上限'
        : 'Quota: 5h 90% left, resets 14:15 · daily 0% left · limit reached',
    );
    deps.trace.latestSessionSpan = () => undefined;
    assert.equal(render()[5], zh ? '上下文：未知' : 'Context: unknown');
  });

  test(`shows quota cached before its reset as unknown in ${locale}`, (t) => {
    const store = new SqliteStore(':memory:');
    t.after(() => store.close());
    const quota: AgentQuota = {
      secondary: {
        usedPercent: 99,
        windowDurationMins: 10_080,
        resetsAt: localTime(13, 0) / 1_000,
      },
      rateLimitReachedType: 'seven_day',
    };
    const deps = dependencies(store, locale, { quota });
    const line = (at: number) =>
      statusCard(deps, chat, target, at)
        .text.split('\n')
        .find((text) => text.startsWith(zh ? '額度' : 'Quota'));
    assert.equal(
      line(localTime(12, 59)),
      zh
        ? '額度：每週剩 1%，13:00 重置 · 已達上限'
        : 'Quota: weekly 1% left, resets 13:00 · limit reached',
    );
    assert.equal(
      line(now),
      zh
        ? '額度：每週未知 · 已達上限'
        : 'Quota: weekly unknown · limit reached',
    );
    delete quota.secondary!.usedPercent;
    assert.equal(
      line(localTime(12, 59)),
      zh
        ? '額度：每週未知 · 已達上限'
        : 'Quota: weekly unknown · limit reached',
    );
    quota.secondary = {
      usedPercent: 0,
      windowDurationMins: 10_080,
      resetsAt: localTime(14, 0) / 1_000,
    };
    delete quota.rateLimitReachedType;
    assert.equal(
      line(now),
      zh
        ? '額度：每週剩 100%，14:00 重置'
        : 'Quota: weekly 100% left, resets 14:00',
    );
  });

  test(`formats uptime, dates and build information in ${locale}`, (t) => {
    const store = new SqliteStore(':memory:');
    t.after(() => store.close());
    const deps = dependencies(store, locale);
    const header = () =>
      statusCard(deps, chat, target, now).text.split('\n')[0];
    assert.equal(header(), fullSnapshots[locale][0]);
    deps.build = { version: '1.2.3', revision: 'c731004' };
    deps.startedAt = now - (3 * 24 + 4) * 3_600_000 - 5 * 60_000;
    assert.equal(
      header(),
      zh
        ? '🟢 tsugimori v1.2.3 c731004 · 已運作 3 天 4 小時（11/23 09:28 啟動）'
        : '🟢 tsugimori v1.2.3 c731004 · up 3d 4h (started 11/23 09:28)',
    );
    deps.build = { version: '0.0.0' };
    deps.startedAt = now - (2 * 60 + 5) * 60_000 - 58_000;
    assert.equal(
      header(),
      zh
        ? '🟢 tsugimori · 已運作 2 小時 5 分鐘（11:27 啟動）'
        : '🟢 tsugimori · up 2h 5m (started 11:27)',
    );
    const midnight = localTime(0, 0);
    deps.startedAt = midnight - 1_000;
    assert.equal(
      statusCard(deps, chat, target, midnight).text.split('\n')[0],
      zh
        ? '🟢 tsugimori · 已運作 1 秒（11/25 23:59 啟動）'
        : '🟢 tsugimori · up 1s (started 11/25 23:59)',
    );
  });
}

test('omits the empty chat section when running with no plugins', (t) => {
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  const deps = dependencies(store, 'en', { agentId: undefined });
  const runtime = {
    ...deps.runtime,
    attachments: { agents: [], platforms: [] },
  };
  assert.equal(
    statusCard({ ...deps, runtime, sandboxEnabled: false }, chat, target, now)
      .text,
    '🟢 tsugimori c731004 · up 4m (started 13:29)\n\n🖥 System\nIngress · webhook probe: Unconfigured\nSandbox disabled · checks passing',
  );
});

test('fits within a Telegram message and keeps valid UTF-16 entity offsets', (t) => {
  const store = new SqliteStore(':memory:');
  t.after(() => store.close());
  const deps = dependencies(store, 'en', { model: '🙂'.repeat(3_000) });
  const { text, entities } = statusCard(deps, chat, target, now);
  assert.ok(text.length <= 4_096);
  assert.ok(text.endsWith('…'));
  assert.ok(text.isWellFormed());
  assert.ok(
    entities.every(({ offset, length }) => offset + length < text.length),
  );
});

function dependencies(
  store: SqliteStore,
  locale: 'en' | 'zh-TW',
  work: Partial<Work> = {},
): Dependencies {
  return {
    build: { version: '0.0.0', revision: 'c731004' },
    registry: { supportsRichMessages: () => false },
    runtime: {
      config: parseConfig(JSON.stringify({ locale })),
      environmentReports: [],
      attachments: {
        platforms: [{ id: 'telegram-main', state: 'running' }],
        agents: [codex],
      },
    },
    startedAt,
    sandboxEnabled: true,
    store,
    tasks: {
      status: () => ({
        agentId: 'codex',
        model: 'default',
        thinking: undefined,
        defaults: undefined,
        compactAt: undefined,
        serviceTier: undefined,
        quota: undefined,
        sessionScope: 'test-session',
        running: [],
        queued: 0,
        ...work,
      }),
    },
    trace: {
      latestSessionSpan: (_, kind) =>
        kind === 'context'
          ? span('agent.context', now, { contextTokens: 24_419 })
          : undefined,
      sessionHistory: () => ({
        compactions: 0,
        createdAt: now - (30 * 60 + 54) * 1_000,
      }),
    },
  };
}

function span(
  name: string,
  endedAt: number,
  attrs: TraceSpan['attrs'],
): TraceSpan {
  return {
    name,
    attrs,
    durationMs: 300,
    startedAt: endedAt - 300,
    endedAt,
    status: 'ok',
  };
}

function localTime(hour: number, minute: number, second = 0) {
  return Date.UTC(2026, 10, 26, hour - 8, minute, second);
}

function prepareStore(store: SqliteStore) {
  for (let index = 0; index <= 60; index++) {
    const ref = index === 1 ? other : chat;
    const result = store.recordInbound(
      { ...ref, kind: 'group', title: null },
      { adapterId: ref.adapterId, userId: 'owner', display: null },
      {
        ...ref,
        direction: 'inbound',
        messageId: String(index),
        raw: null,
        replyTo: null,
        text: 'message',
        threadId: null,
        userId: 'owner',
      },
    );
    if (index === 60) {
      assert.ok(result);
      store.saveSummary({
        ...store.beginSummary(chat),
        text: 'Summary',
        throughSeq: result.seq,
      });
    }
  }
  const taskId = 'test-task';
  store.createTask({
    ...chat,
    id: taskId,
    sourceMessageId: '0',
    agentId: 'codex',
    model: 'test-model',
    createdAt: now,
    startedAt: now,
    finishedAt: null,
    status: 'running',
  });
  for (const [index, [ref, expiresAt]] of (
    [
      [chat, localTime(13, 42)],
      [other, localTime(13, 40)],
      [chat, now - 1],
    ] as const
  ).entries()) {
    store.createApproval({
      ...ref,
      id: String(index),
      taskId,
      action: 'test.use',
      resource: { type: 'global' },
      requester: 'owner',
      approverId: 'owner',
      continuation: null,
      promptMessageId: null,
      promptFormat: null,
      decidedBy: null,
      decidedAt: null,
      status: 'pending',
      expiresAt,
    });
  }
  const schedule: ScheduleRecord = {
    ...other,
    id: 'abcdef-next',
    action: { kind: 'message', text: '*raw* 1234567890123456789012🙂\nmore' },
    address: { chatId: other.chatId },
    target,
    createdBy: 'owner',
    deliveryApprovedBy: null,
    mentions: [],
    missed: 'latest',
    nextDueAt: localTime(13, 40),
    status: 'active',
    timezone: 'Asia/Taipei',
    trigger: { kind: 'once', at: localTime(13, 40) },
  };
  assert.ok(store.createSchedule(schedule, 10));
  assert.ok(
    store.createSchedule(
      { ...schedule, id: 'later', nextDueAt: localTime(13, 42) },
      10,
    ),
  );
  assert.ok(
    store.createSchedule(
      { ...schedule, id: 'paused', nextDueAt: now + 10_000, status: 'paused' },
      10,
    ),
  );
  assert.ok(
    store.createSchedule(
      {
        ...schedule,
        id: 'main-thread',
        nextDueAt: now + 1,
        target: { chatId: 'room' },
      },
      10,
    ),
  );
}

test('failure text adds the cause only for owner-only surfaces', () => {
  const report = {
    target: 'agent/test',
    id: 'attach',
    title: 'Plugin startup',
    status: 'fail' as const,
    detail:
      'The plugin could not start. Check its configuration and try again.',
    cause: 'Error: connect ECONNREFUSED 10.0.3.7:8443',
    localized: {
      'zh-TW': { title: '插件啟動', hint: '請檢查插件設定後重試。' },
    },
  };
  assert.equal(
    failureText([report], 'en'),
    'agent/test · Plugin startup: The plugin could not start. Check its configuration and try again.',
  );
  assert.equal(
    failureText([report], 'en', { withCause: true }),
    'agent/test · Plugin startup: The plugin could not start. Check its configuration and try again. Cause: Error: connect ECONNREFUSED 10.0.3.7:8443',
  );
  assert.equal(
    failureText([report], 'zh-TW', { withCause: true }),
    'agent/test · 插件啟動：請檢查插件設定後重試。原因：Error: connect ECONNREFUSED 10.0.3.7:8443',
  );
});
