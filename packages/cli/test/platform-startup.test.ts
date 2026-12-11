import type { Logger } from '@tsugimori/core';
import type { TelegramAdapter } from '@tsugimori/platform-telegram';

import { Gateway, PluginRegistry } from '@tsugimori/core';
import telegram from '@tsugimori/platform-telegram';
import { SqliteStore } from '@tsugimori/storage-sqlite';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';

import { namedCredentialStore } from '../../plugin-sdk/src/index.ts';
import { main } from '../src/index.ts';

/** Host programs count as installed, so checks do not depend on this machine. */
const present = async (program: string) => `/usr/bin/${program}`;

type AdapterContext = Parameters<TelegramAdapter['start']>[0];
type ScheduleRecord = Parameters<SqliteStore['createSchedule']>[0];

const adapterId = 'telegram-test';
const fallbackId = 'fake-owner';
const owner = '79';
const chat = { adapterId, chatId: owner };
const tokenEnv = 'TSUGIMORI_TEST_STARTUP_TOKEN';

const ok = (result: unknown) => Response.json({ ok: true, result });
const identity = () => ok({ id: 42, username: 'test_bot' });
const failure = (status: number, retryAfter?: number) =>
  Response.json(
    { ok: false, error_code: status, parameters: { retry_after: retryAfter } },
    { status },
  );

function waitForAbort(signal: AbortSignal) {
  return new Promise<Response>((_resolve, reject) => {
    signal.throwIfAborted();
    signal.addEventListener('abort', () => reject(signal.reason), {
      once: true,
    });
  });
}

async function fixture(
  t: TestContext,
  getMe: (attempt: number, signal: AbortSignal) => Response | Promise<Response>,
  locale: 'en' | 'zh-TW' = 'en',
) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  t.mock.method(Math, 'random', () => 0.5);
  process.env[tokenEnv] = '1:fake';
  const workspace = await mkdtemp(join(tmpdir(), 'tsugimori-platform-start-'));
  const store = new SqliteStore(':memory:');
  const attempts: Parameters<Logger>[0][] = [];
  const sent: string[] = [];
  const getMePaths: string[] = [];
  const notices: string[] = [];
  const spans: Parameters<SqliteStore['writeTraceSpans']>[0][number][] = [];
  const writeSpans = store.writeTraceSpans.bind(store);
  store.writeTraceSpans = (batch) => {
    spans.push(...batch);
    writeSpans(batch);
  };
  let requests = 0;
  let context: AdapterContext;
  let statusRequests = 0;
  const fallback = {
    id: fallbackId,
    kind: 'fake',
    capabilities: {},
    async start(ctx: AdapterContext) {
      context = ctx;
    },
    async stop() {},
    async send(message: Parameters<TelegramAdapter['send']>[0]) {
      assert.equal(message.chatId, owner);
      notices.push(message.text);
      return { messageId: `fallback-${notices.length}` };
    },
  };
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    switch (path.split('/').at(-1)) {
      case 'getMe':
        getMePaths.push(path);
        assert.ok(init?.signal);
        return getMe(++requests, init.signal);
      case 'getUpdates':
        assert.ok(init?.signal);
        return waitForAbort(init.signal);
      case 'sendMessage':
        sent.push(JSON.parse(String(init?.body)).text);
        return ok({ message_id: sent.length });
      case 'setMyCommands':
      case 'deleteMyCommands':
        return ok(true);
      default:
        assert.fail('Unexpected Telegram request');
    }
  };
  const deps = {
    fetch,
    findProgram: present,
    runCommand: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
  };
  const registry = new PluginRegistry([
    telegram,
    { name: 'test-fallback', adapters: { fake: () => fallback } },
  ]);
  const gateway = new Gateway({
    log: (entry) => {
      if (entry.event === 'platform.start_failed') attempts.push(entry);
    },
    registry,
    setup: deps,
    store,
    workspace,
  });
  const configure = (enabled: boolean, richMessages?: boolean) =>
    writeFile(
      join(workspace, 'tsugimori.json'),
      JSON.stringify({
        locale,
        owner: { [adapterId]: owner, [fallbackId]: owner },
        platforms: [
          { id: adapterId, kind: 'telegram', tokenEnv, enabled, richMessages },
          { id: fallbackId, kind: 'fake' },
        ],
      }),
    );
  t.after(async () => {
    try {
      await gateway.stop();
    } finally {
      delete process.env[tokenEnv];
      store.close();
      await rm(workspace, { force: true, recursive: true });
    }
  });
  await configure(true);
  return {
    advance: async (ms: number) => {
      t.mock.timers.tick(ms);
      await turn();
      await gateway.idle();
    },
    attempts,
    configure,
    deps,
    gateway,
    getMePaths,
    notices,
    /** Records the owner's DM on a platform, so owner notices can reach it. */
    ownerDm(id: string) {
      const dm = { adapterId: id, chatId: owner };
      store.recordInbound(
        { ...dm, kind: 'dm', title: null },
        { adapterId: id, userId: owner, display: null },
        {
          ...dm,
          direction: 'inbound',
          messageId: 'prior-dm',
          raw: null,
          replyTo: null,
          text: 'Earlier message',
          threadId: null,
          userId: owner,
        },
      );
    },
    registry,
    get requests() {
      return requests;
    },
    sent,
    spans,
    status: async () => {
      await context.emit({
        type: 'message',
        chatId: owner,
        chatKind: 'dm',
        userId: owner,
        messageId: `status-${++statusRequests}`,
        text: '/status',
      });
      return notices.at(-1);
    },
    store,
    workspace,
  };
}

function schedule(
  store: SqliteStore,
  at: number,
  missed: ScheduleRecord['missed'],
) {
  const { chatId } = chat;
  const row: ScheduleRecord = {
    ...chat,
    id: `reminder-${missed}`,
    action: { kind: 'message', text: `Reminder ${missed}` },
    address: { chatId },
    target: { chatId },
    createdBy: owner,
    deliveryApprovedBy: owner,
    mentions: [],
    missed,
    nextDueAt: at,
    status: 'active',
    timezone: 'UTC',
    trigger: { kind: 'once', at },
  };
  assert.ok(store.createSchedule(row, 20));
  return row.id;
}

test('Telegram uses saved credentials ahead of the process environment', async (t) => {
  const f = await fixture(t, identity);
  await namedCredentialStore(f.workspace, 'platform', adapterId).save({
    [tokenEnv]: '2:saved',
  });
  await writeFile(join(f.workspace, '.env'), 'invalid assignment');
  await f.gateway.start();
  assert.deepEqual(f.getMePaths, ['/bot2:saved/getMe']);
});

test('two Telegram startup 502s leave schedules due until the adapter recovers', async (t) => {
  const f = await fixture(t, (attempt) =>
    attempt <= 2 ? failure(502) : identity(),
  );
  f.store.recordInbound(
    { ...chat, kind: 'dm', title: null },
    { adapterId, userId: owner, display: null },
    {
      ...chat,
      direction: 'inbound',
      messageId: 'prior',
      raw: null,
      replyTo: null,
      text: 'Earlier message',
      threadId: null,
      userId: owner,
    },
  );
  const at = Date.now() + 100;
  const latest = schedule(f.store, at, 'latest');
  const skip = schedule(f.store, at, 'skip');
  await f.gateway.start();

  assert.deepEqual(f.getMePaths, ['/bot1:fake/getMe']);
  assert.match(
    (await f.status())!,
    /^🟡 tsugimori.*\n[\s\S]*telegram-test · Telegram retrying \(attempt 1\), next retry /u,
  );
  const doctorOutput = t.mock.method(console, 'log', () => {});
  assert.equal(
    await main(['doctor', f.workspace], f.registry, {
      ...f.deps,
      fetch: async () => failure(502),
    }),
    1,
  );
  assert.match(
    String(doctorOutput.mock.calls[0]?.arguments[0]),
    /Telegram is unavailable/,
  );

  await f.advance(875);
  assert.equal(f.requests, 2);
  assert.deepEqual(
    f.attempts.map(({ attempt, nextDelayMs }) => [attempt, nextDelayMs]),
    [
      [1, 875],
      [2, 1750],
    ],
  );
  assert.equal(f.sent.length, 0);
  assert.equal(f.store.getSchedule(latest)?.nextDueAt, at);
  assert.equal(f.store.getSchedule(skip)?.nextDueAt, at);
  await f.advance(1750);
  assert.equal(f.requests, 3);
  assert.equal(f.sent.length, 2);
  assert.ok(
    f.sent.some((text) =>
      /^Gateway started(?: \(version .+\))?\.$/u.test(text),
    ),
  );
  assert.ok(
    f.sent.includes(
      `[Delayed schedule, originally due ${new Date(at).toISOString()}]\n\nReminder latest`,
    ),
  );
  assert.equal(f.store.getSchedule(latest)?.status, 'done');
  assert.equal(f.store.getSchedule(skip)?.status, 'done');
  assert.match(
    (await f.status())!,
    /^telegram-test · Telegram, fake-owner running$/m,
  );
  await f.gateway.stop();
  assert.deepEqual(
    f.spans
      .filter(
        ({ name, attrs }) =>
          name === 'platform.start' && attrs.adapterId === adapterId,
      )
      .map(({ status }) => status),
    ['error', 'error', 'ok'],
  );
});

test('Telegram 401 stops startup retries and sends a localized owner notice once', async (t) => {
  const f = await fixture(t, () => failure(401), 'zh-TW');
  f.ownerDm(fallbackId);
  await f.gateway.start();
  await f.gateway.idle();
  assert.equal(f.requests, 1);
  // Telegram is the primary platform but is down, so notices fall back to the next one.
  assert.deepEqual(
    f.notices.filter((text) => !text.startsWith('已啟動')),
    [
      '環境檢查有問題：\nplatform/telegram-test · Telegram 機器人權杖：請檢查機器人權杖以及與 Telegram 的連線。',
    ],
  );
  assert.deepEqual(
    f.attempts.map(({ attempt, nextDelayMs }) => [attempt, nextDelayMs]),
    [[1, null]],
  );
  const before = f.notices.length;
  await f.advance(10 * 60_000);
  assert.equal(f.requests, 1);
  assert.equal(f.notices.length, before);
  assert.match(
    (await f.status())!,
    /telegram-test · Telegram 無法使用 · 請檢查機器人權杖/,
  );
});

test('Telegram retry-after delays the next attempt and the owner gets one outage and recovery notice', async (t) => {
  const f = await fixture(
    t,
    (attempt) => (attempt === 1 ? failure(429, 360) : identity()),
    'zh-TW',
  );
  f.ownerDm(adapterId);
  f.ownerDm(fallbackId);
  // The startup notice falls back to the fake platform while Telegram is down.
  const notices = () => f.notices.filter((text) => !text.startsWith('已啟動'));
  await f.gateway.start();
  assert.equal(f.attempts[0]?.nextDelayMs, 360_000);
  await f.advance(300_000 - 1);
  assert.equal(notices().length, 0);
  await f.advance(1);
  // Telegram is the primary platform, so the outage notice falls back.
  assert.deepEqual(notices(), [
    'telegram-test 已有五分鐘無法啟動，閘道器將繼續重試。',
  ]);
  await f.advance(59_999);
  assert.equal(f.requests, 1);
  assert.equal(notices().length, 1);
  await f.advance(1);
  assert.equal(f.requests, 2);
  // Once Telegram recovers, the recovery notice goes through it again.
  assert.deepEqual(f.sent, ['telegram-test 已恢復運作。']);
  await f.advance(360_000);
  assert.equal(f.sent.length, 1);
  assert.equal(notices().length, 1);
});

test(
  'detaching an adapter aborts an in-flight startup retry and leaves it detached',
  { timeout: 4_000 },
  async (t) => {
    let aborted = false;
    const f = await fixture(t, (attempt, signal) => {
      if (attempt === 1) return failure(502);
      signal.addEventListener(
        'abort',
        () => {
          aborted = true;
        },
        { once: true },
      );
      return waitForAbort(signal);
    });
    await f.gateway.start();
    await f.advance(875);
    assert.equal(f.requests, 2);
    await f.configure(false);
    while (!aborted && !t.signal.aborted) await f.advance(75);
    assert.ok(aborted);
    await f.advance(600_000);
    assert.equal(f.requests, 2);
    assert.match(
      (await f.status())!,
      /^fake-owner running\ntelegram-test · Telegram disabled$/m,
    );
  },
);

test(
  'reloads the Telegram rich message setting without restarting the gateway',
  { timeout: 4_000 },
  async (t) => {
    const f = await fixture(t, identity);
    await f.gateway.start();
    assert.match(
      (await f.status()) ?? '',
      /^telegram-test · rich messages off$/m,
    );
    await f.configure(true, true);
    while (f.requests < 2 && !t.signal.aborted) await f.advance(75);
    assert.match(
      (await f.status()) ?? '',
      /^telegram-test · rich messages on$/m,
    );
    await f.configure(true, false);
    while (f.requests < 3 && !t.signal.aborted) await f.advance(75);
    assert.match(
      (await f.status()) ?? '',
      /^telegram-test · rich messages off$/m,
    );
  },
);
