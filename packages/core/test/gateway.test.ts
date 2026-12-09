import type { Config, SandboxNetworkMode } from '@tsugimori/config';
import type {
  AdminEvent,
  AgentConnector,
  AgentRequest,
  ChatRef,
  ChoiceUpdate,
  ContextBlock,
  ImageUpload,
  InboundMessage,
  IngressProvider,
  OutboundMessage,
  PlatformAdapter,
  PluginDefinition,
  SandboxCapabilities,
  SandboxImageSpec,
  SandboxRun,
  SandboxSpec,
  ToolDefinition,
} from '@tsugimori/plugin-sdk';
import type { ScheduleRecord, TraceSpan } from '@tsugimori/storage';

import { Auth } from '@tsugimori/auth';
import {
  AgentFailure,
  isStableInstruction,
  pendingApprovalResult,
  renderContextLine,
  renderMarkdown,
  SendFailure,
  ToolFailure,
} from '@tsugimori/plugin-sdk';
import { taskTraceLimit } from '@tsugimori/storage';
import { SqliteStore } from '@tsugimori/storage-sqlite';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import net, { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { text as streamText } from 'node:stream/consumers';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay, setImmediate } from 'node:timers/promises';

import type { WebImageNetwork } from '../src/web-image.ts';

import { LocalSandbox } from '../../../plugins/exec-local-sandbox/src/index.ts';
import { LineApi } from '../../../plugins/platform-line/src/api.ts';
import { LineAdapter } from '../../../plugins/platform-line/src/index.ts';
import { messageParts as lineMessageParts } from '../../../plugins/platform-line/src/message-text.ts';
import { mapEvent } from '../../../plugins/platform-line/src/updates.ts';
import { telegramAttachments } from '../../../plugins/platform-telegram/src/inbound-media.ts';
import { TelegramAdapter } from '../../../plugins/platform-telegram/src/index.ts';
import {
  telegramMentionSyntax,
  telegramMessageParts,
} from '../../../plugins/platform-telegram/src/message-text.ts';
import { mapUpdate } from '../../../plugins/platform-telegram/src/updates.ts';
import { connectWebSocket } from '../../egress/test/fixtures/public-web.ts';
import { sessionScope } from '../src/agent-run.ts';
import {
  approvalContentLimit,
  approvalMessages,
  approvalPrompt,
  sandboxApprovalOptions,
} from '../src/approval-messages.ts';
import { changeCard } from '../src/change-card.ts';
import {
  decideTrigger,
  Gateway,
  PluginRegistry,
  shouldTrigger,
} from '../src/index.ts';
import { OutboundRate } from '../src/outbound-rate.ts';
import { noActionsSummary } from '../src/rerun-summary.ts';
import { requestedPackages } from '../src/sandbox-packages.ts';
import { secretRedactor } from '../src/tool-details.ts';
import {
  adapterId,
  chat,
  createPlatform,
  fixture,
  inbound,
  migratedStore,
  staticStickerPng,
  testRerunSummary,
  until,
} from './fixtures/gateway.ts';

/** Give a fake adapter the sticker hooks and capability the LINE adapter declares. */
function useLineStickers(platform: PlatformAdapter) {
  platform.capabilities.stickerDownloadById = true;
  platform.publicStickerId = LineAdapter.prototype.publicStickerId;
}

/** Give a fake adapter the sticker set hooks the Telegram adapter declares. */
function useTelegramStickers(platform: PlatformAdapter) {
  platform.stickerSetName = TelegramAdapter.prototype.stickerSetName;
  platform.publicStickerId = TelegramAdapter.prototype.publicStickerId;
}

function sdkTool(name: string): ToolDefinition {
  return {
    name,
    description: 'Plugin fixture tool',
    schema: { type: 'object' },
    run: async () => ({}),
  };
}

test('disabled plugins contribute no tools, checks, extractors, services or hooks', async (t) => {
  const unexpected = t.mock.fn(() => []);
  const { gateway, platform } = await fixture(
    t,
    async function* ({ tools }) {
      assert.ok(!tools.some(({ name }) => name.startsWith('disabled.')));
      const probe = tools.find(({ name }) => name === 'fixture.probe');
      assert.equal(await probe?.run({}), false);
      yield { type: 'text.final', text: 'Checked plugin enablement.' };
    },
    true,
    {
      plugins: [
        {
          name: 'disabled',
          configSchema: { type: 'object', additionalProperties: false },
          tools: [sdkTool('disabled.static')],
          createTools: async () => unexpected(),
          createTaskTools: () => ({ tools: unexpected() }),
          mediaExtractors: unexpected,
          checks: unexpected,
          hooks: {
            'config.applied': {
              mode: 'async',
              run: () => {
                unexpected();
              },
            },
            'gateway.started': {
              mode: 'async',
              run: () => {
                unexpected();
              },
            },
            'gateway.stopping': {
              mode: 'async',
              run: () => {
                unexpected();
              },
            },
            'inbound.received': {
              mode: 'async',
              run: () => {
                unexpected();
              },
            },
          },
          services: { 'fixture.disabled': () => true },
        },
        {
          name: 'probe',
          tools: [
            {
              ...sdkTool('fixture.probe'),
              run: async (_args, ctx) =>
                ctx.getService?.('fixture.disabled') !== undefined,
            },
          ],
        },
      ],
      pluginOptions: { disabled: { enabled: false } },
    },
  );
  await platform.emit(inbound('disabled-plugin', 'Which tools are available?'));
  await gateway.idle();
  assert.equal(platform.sent.at(-1)?.text, 'Checked plugin enablement.');
  await gateway.doctor();
  await gateway.stop();
  assert.equal(unexpected.mock.callCount(), 0);
});

test('a tool plugin startup failure appears in status and rechecks restore all its tools', async (t) => {
  let healthy = false;
  const checked: boolean[] = [];
  const offered: string[][] = [];
  const { gateway, logs, path, platform, configure } = await fixture(
    t,
    async function* ({ tools }) {
      offered.push(
        tools
          .map(({ name }) => name)
          .filter((name) => name.startsWith('health.')),
      );
      yield { type: 'text.final', text: 'Checked tool health.' };
    },
    true,
    {
      locale: 'en',
      pluginOptions: { health: { setting: 'fixture' } },
      plugins: [
        {
          name: 'health',
          checks({ entry, runtimeDir, startup, workspace }) {
            assert.equal(
              runtimeDir,
              resolve(workspace, '..', 'runtime', 'health'),
            );
            assert.equal(entry.options?.setting, 'fixture');
            checked.push(startup === true);
            return [
              {
                id: 'binary',
                title: 'Fixture binary',
                detail: 'Fixture binary needs repair',
                status: healthy ? 'ok' : 'fail',
                startup: true,
                fix: { command: ['fixture', 'repair'] },
              },
              {
                id: 'optional',
                title: 'Optional feature',
                detail: 'Optional feature disabled',
                status: 'fail',
              },
            ];
          },
          tools: [sdkTool('health.static')],
          async createTools({ options, runtimeDir, workspace }) {
            assert.equal(options.setting, 'fixture');
            assert.equal(
              runtimeDir,
              resolve(workspace, '..', 'runtime', 'health'),
            );
            return [sdkTool('health.workspace')];
          },
          createTaskTools: () => ({ tools: [sdkTool('health.task')] }),
        },
      ],
    },
  );
  const message = async (id: string, text = 'Check the tools') => {
    await platform.emit(inbound(id, text));
    await gateway.idle();
    return platform.sent.at(-1)?.text ?? '';
  };
  await message('blocked');
  await message('still-blocked');
  const status = await message('status', '/status');
  assert.match(
    status,
    /health.*Fixture binary.*Fixture binary needs repair.*fixture repair/u,
  );
  assert.equal(
    logs.filter(({ event }) => event === 'plugin.tools_unavailable').length,
    1,
  );
  assert.deepEqual(offered, [[], []]);
  assert.equal(checked[0], true);
  healthy = true;
  await gateway.doctor();
  assert.equal(checked.at(-1), false);
  await message('doctor-restored');
  assert.doesNotMatch(
    await message('status-restored', '/status'),
    /fixture repair/u,
  );
  healthy = false;
  await gateway.doctor();
  await message('doctor-blocked');
  healthy = true;
  await configure(true, { plugins: { health: { setting: 'fixture' } } });
  await gateway.activateLogin({ category: 'agent', id: 'test' });
  assert.equal(checked.at(-1), true, path);
  await message('config-restored');
  const tools = ['health.static', 'health.workspace', 'health.task'];
  assert.deepEqual(offered, [[], [], tools, [], tools]);
});

for (const locale of ['en', 'zh-TW'] as const) {
  test(`an agent startup failure shows its redacted cause in ${locale}`, async (t) => {
    const secret = 'fixture-credential-value';
    const { gateway, configure, logs, platform } = await fixture(
      t,
      async function* () {},
      false,
      {
        locale,
        credentials: { apiKey: secret },
        plugins: [
          {
            name: 'broken',
            agents: {
              broken: () => {
                throw new Error(`Sign-in rejected for ${secret}\nstack line`);
              },
            },
          },
        ],
      },
    );
    await configure(true, {
      agents: [{ id: 'test', kind: 'broken', model: 'first' }],
    });
    await gateway.activateLogin({ category: 'agent', id: 'test' });
    const cause = 'Error: Sign-in rejected for [redacted]';
    const detail =
      locale === 'en'
        ? `The plugin could not start. Check its configuration and try again. Cause: ${cause}`
        : `插件無法啟動。請檢查插件設定後重試。原因：${cause}`;
    const failures = logs.filter(
      ({ event }) => event === 'plugin.start_failed',
    );
    assert.deepEqual(
      failures.map(({ target }) => target),
      ['agent/test'],
    );
    // The log keeps the full error: every message line and the stack.
    assert.ok(
      failures[0]?.error?.startsWith(`${cause}\nstack line\n    at `),
      failures[0]?.error,
    );
    assert.equal(JSON.stringify(logs).includes(secret), false);
    const [agent] = gateway.admin.agents(Date.now());
    assert.equal(agent?.state, 'error');
    assert.ok(agent?.failure?.startsWith(`${detail}\nstack line\n`));
    await platform.emit(inbound('status', '/status'));
    await gateway.idle();
    const status = platform.sent.at(-1)?.text ?? '';
    const unavailable = locale === 'en' ? 'unavailable' : '無法使用';
    assert.ok(status.includes(`${unavailable} · ${cause}`), status);
    assert.equal(status.includes(secret), false);

    // Members can reach the failure text through /ask; the cause is owner-only.
    const group = { chatKind: 'group' } as const;
    await platform.emit(inbound('allow', '/allowlist add', group));
    await gateway.idle();
    const sent = platform.sent.length;
    await platform.emit(
      inbound('member-ask', '/ask hi', { ...group, userId: 'member' }),
    );
    await gateway.idle();
    const replies = platform.sent.slice(sent).map(({ text }) => text ?? '');
    assert.ok(
      replies.some((text) =>
        text.includes(
          locale === 'en'
            ? 'Check its configuration and try again.'
            : '請檢查插件設定後重試。',
        ),
      ),
      replies.join('\n'),
    );
    assert.equal(
      replies.some((text) => text.includes('Sign-in rejected')),
      false,
      replies.join('\n'),
    );
  });
}

test('a platform that fails to stop is reported as a stop failure', async (t) => {
  const f = await fixture(t, async function* () {});
  f.platform.platform.stop = async () => {
    throw new Error('socket hang up');
  };
  await f.configure(true, { platform: false });
  await until(t, () =>
    f.logs.some(({ event }) => event === 'plugin.stop_failed'),
  );
  const failures = f.logs.filter(({ event }) =>
    /^plugin\.(start|stop)_failed$/.test(event),
  );
  assert.deepEqual(
    failures.map(({ event, target }) => ({ event, target })),
    [
      {
        event: 'plugin.stop_failed',
        target: `platform/${f.platform.platform.id}`,
      },
    ],
  );
  assert.match(failures[0]?.error ?? '', /^Error: socket hang up\n {4}at /u);
});

test(
  'gateway hooks receive current options in order and shutdown waits with a deadline',
  { timeout: 5_000 },
  async (t) => {
    const events: string[] = [];
    const closing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    t.after(() => release.resolve());
    const { gateway, configure, logs } = await fixture(
      t,
      async function* () {},
      true,
      {
        pluginOptions: { lifecycle: { value: 'initial' } },
        plugins: [
          {
            name: 'lifecycle',
            hooks: {
              'config.applied': {
                mode: 'async',
                async run({ options, runtimeDir, workspace }) {
                  await setImmediate();
                  assert.equal(
                    runtimeDir,
                    resolve(workspace, '..', 'runtime', 'lifecycle'),
                  );
                  events.push(`applied ${options.value}`);
                },
              },
              'gateway.started': {
                mode: 'async',
                run: ({ options }) => {
                  events.push(`started ${options.value}`);
                },
              },
              'gateway.stopping': {
                mode: 'async',
                async run({ options }) {
                  events.push(`stopping ${options.value}`);
                  closing.resolve();
                  await release.promise;
                  events.push('released');
                },
              },
            },
          },
          {
            name: 'timeout',
            hooks: {
              'gateway.stopping': {
                mode: 'sync',
                timeoutMs: 20,
                run(_event, signal) {
                  signal.addEventListener(
                    'abort',
                    () => events.push('timed out'),
                    { once: true },
                  );
                  return new Promise<void>(() => {});
                },
              },
            },
          },
        ],
      },
    );
    await configure(true, { plugins: { lifecycle: { value: 'updated' } } });
    await gateway.activateLogin({ category: 'agent', id: 'test' });
    assert.deepEqual(events.slice(0, 3), [
      'applied initial',
      'started initial',
      'applied updated',
    ]);
    let stopped = false;
    const shutdown = gateway.stop().then(() => {
      stopped = true;
    });
    await closing.promise;
    assert.equal(stopped, false);
    release.resolve();
    await shutdown;
    assert.ok(
      events.includes('stopping updated') &&
        events.includes('released') &&
        events.includes('timed out'),
    );
    assert.ok(
      logs.some(
        ({ event, kind, step }) =>
          event === 'hook.failed' &&
          kind === 'timeout' &&
          step === 'gateway.stopping',
      ),
    );
  },
);

test(
  'task factories get a scoped context and dispose on success, error and stop',
  { timeout: 10_000 },
  async (t) => {
    const contexts = new Map<string, { path: string; signal: AbortSignal }>();
    const disposed: string[] = [];
    const entered = Promise.withResolvers<void>();
    const sample = 'fixture-private-value';
    let mode = 'success';
    let retried = false;
    const { gateway, platform, store } = await fixture(
      t,
      async function* ({ tools, signal }) {
        const tool = tools.find(({ name }) => name === 'task.fixture');
        assert.ok(tool && tool.readOnly);
        if (mode === 'success' && !retried) {
          retried = true;
          assert.equal(await tool.run({}), 'fixture service');
          yield {
            type: 'error',
            error: new AgentFailure('refusal', 'Retry fixture'),
          };
          return;
        }
        if (mode === 'stop') {
          entered.resolve();
          await new Promise<void>((done) =>
            signal.addEventListener('abort', () => done(), { once: true }),
          );
          return;
        }
        if (mode === 'failure') throw new Error('Fixture failure');
        assert.equal(await tool.run({ reason: sample }), 'fixture service');
        yield { type: 'text.final', text: 'Completed the fixture.' };
      },
      true,
      {
        locale: 'en',
        pluginOptions: { 'task-fixture': { sample: 'option' } },
        plugins: [
          {
            name: 'task-service',
            services: {
              'fixture.scoped': ({ taskId }) => ({
                taskId,
                value: 'fixture service',
              }),
            },
          },
          {
            name: 'task-fixture',
            async createTaskTools(ctx) {
              const {
                chat: current,
                getService,
                locale,
                options,
                runtimeDir,
                sendAllowed,
                signal,
                taskId,
                webAllowed,
                workspace,
              } = ctx;
              assert.deepEqual(current, chat);
              assert.equal(locale, 'en');
              assert.equal(options.sample, 'option');
              assert.equal(
                runtimeDir,
                resolve(workspace, '..', 'runtime', 'task-fixture'),
              );
              assert.ok(sendAllowed && webAllowed && !signal.aborted);
              assert.equal(contexts.has(taskId), false);
              assert.equal(
                getService<{ taskId: string }>('fixture.scoped')?.taskId,
                taskId,
              );
              const path = join(await ctx.workdir(current), 'task-fixture.tmp');
              await writeFile(path, 'fixture');
              ctx.registerTemporaryFile(path);
              ctx.registerRedactor((text) =>
                text.replaceAll(sample, '[redacted]'),
              );
              contexts.set(taskId, { path, signal });
              return {
                tools: [
                  {
                    ...sdkTool('task.fixture'),
                    readOnly: true,
                    details: { input: 'reason' },
                    async run(args, toolCtx) {
                      if ((args as { reason?: string }).reason) {
                        await ctx.sendMessage('Fixture chat message');
                        await ctx.notifyOwner('Fixture owner notice');
                      }
                      return toolCtx.getService?.<{ value: string }>(
                        'fixture.scoped',
                      )?.value;
                    },
                  },
                ],
                dispose() {
                  assert.equal(signal.aborted, true);
                  disposed.push(taskId);
                },
              };
            },
          },
        ],
      },
    );
    for (const kind of ['success', 'failure', 'stop']) {
      mode = kind;
      await platform.emit(inbound(kind, `Run ${kind} fixture`));
      if (kind === 'stop') {
        await entered.promise;
        await platform.emit(inbound('stop-command', '/stop'));
      }
      await gateway.idle();
    }
    assert.equal(contexts.size, 3);
    assert.deepEqual(disposed, [...contexts.keys()]);
    for (const { path, signal } of contexts.values()) {
      assert.equal(signal.aborted, true);
      await assert.rejects(readFile(path), { code: 'ENOENT' });
    }
    const calls = store.taskToolCalls([...contexts.keys()]);
    assert.ok(
      calls.some(
        ({ name, args }) =>
          name === 'task.fixture' && /\[redacted\]/u.test(args ?? ''),
      ),
    );
    assert.ok(
      platform.sent.some(({ text }) => text === 'Fixture chat message'),
    );
    assert.ok(
      platform.sent.some(({ text }) => text.includes('Fixture owner notice')),
    );
  },
);

test('adapter recent chats use the latest recorded message within the requested window', async (t) => {
  const since = Date.UTC(2026, 10, 26);
  const dm = '8:live:peer';
  const group = '19:group@thread.v2';
  t.mock.timers.enable({ apis: ['Date'], now: since - 1 });
  const { platform } = await fixture(t, async function* () {}, false, {
    beforeStart(store) {
      const record = (at: number, chatId: string, id = adapterId) => {
        t.mock.timers.setTime(at);
        assert.ok(
          store.recordOutbound({
            adapterId: id,
            chatId,
            direction: 'outbound',
            messageId: String(at),
            raw: null,
            replyTo: null,
            text: 'Recorded message',
            threadId: null,
            userId: null,
          }),
        );
      };
      record(since - 1, '8:old');
      record(since, group);
      record(since, '8:at-cutoff');
      record(since + 1, dm);
      record(since + 2, group);
      record(since + 3, '8:foreign', 'other-adapter');
    },
  });
  assert.deepEqual(platform.recentChats(since, 50), [group, dm, '8:at-cutoff']);
  assert.deepEqual(platform.recentChats(since, 1), [group]);
  assert.deepEqual(platform.recentChats(since + 3, 50), []);
  assert.deepEqual(platform.recentChats(since, 0), []);
});

test('presence is skipped when an adapter does not declare the capability', async (t) => {
  const calls: string[] = [];
  const f = await fixture(t, async function* () {}, false, {
    presence: {
      set: async ({ state }) => {
        calls.push(state);
      },
    },
  });
  await f.gateway.stop();
  assert.deepEqual(calls, []);
});

test('presence failure leaves messaging active and shutdown bounds the offline request', async (t) => {
  const calls: string[] = [];
  let offlineSignal: AbortSignal | undefined;
  const f = await fixture(t, async function* () {}, false, {
    presence: {
      capability: { states: ['online', 'offline'], text: false },
      async set({ state }, signal) {
        calls.push(state);
        if (state === 'online') throw new Error('Unavailable');
        offlineSignal = signal;
        await new Promise<void>(() => {});
      },
    },
  });
  await f.platform.emit(inbound('1', '/help'));
  assert.ok(f.platform.sent.length > 0);
  await f.gateway.stop();
  assert.deepEqual(calls, ['online', 'offline']);
  assert.equal(offlineSignal?.aborted, true);
  assert.deepEqual(
    f.logs
      .filter(({ event }) => event === 'platform.presence_failed')
      .map(({ reason }) => reason),
    ['online', 'offline'],
  );
});

test('chat turns apply model-specific reasoning and fall back from unsupported saved preferences', async (t) => {
  const requests: AgentRequest[] = [];
  const f = await fixture(
    t,
    async function* (request) {
      requests.push(request);
      yield { type: 'text.final', text: 'Done' };
    },
    true,
    {
      agentSettings: () => ({ thinking: ['minimal', 'low'] }),
      thinkingLevels: async (model) =>
        model === 'first' ? ['low', 'max'] : undefined,
    },
  );
  await f.platform.emit(inbound('enable-max', '/thinking max'));
  assert.equal(f.store.getChat(chat)?.thinking, 'max');
  await f.platform.emit(inbound('run-max', 'Use the saved preference'));
  await f.gateway.idle();
  assert.equal(requests.at(-1)?.thinking, 'max');

  f.store.setChatRoute(chat, { thinking: 'minimal' });
  await f.platform.emit(inbound('run-invalid', 'Use the model default'));
  await f.gateway.idle();
  assert.equal(requests.at(-1)?.thinking, undefined);
  assert.equal(f.store.getChat(chat)?.thinking, 'minimal');

  await f.platform.emit(inbound('choose-unknown', '/model unknown'));
  await f.platform.emit(inbound('run-static', 'Use the static fallback'));
  await f.gateway.idle();
  assert.equal(requests.at(-1)?.model, 'unknown');
  assert.equal(requests.at(-1)?.thinking, 'minimal');
  assert.equal(requests.length, 3);
});

test(
  'queues owner /compact, preserves the session and records compaction after the task ends',
  { timeout: 5_000 },
  async (t) => {
    const turnStarted = Promise.withResolvers<void>();
    const finishTurn = Promise.withResolvers<void>();
    let reportPostTurn: (() => void) | undefined;
    const order: string[] = [];
    const f = await fixture(
      t,
      async function* (request, io) {
        if (!request.resumeSessionId) {
          order.push('turn');
          turnStarted.resolve();
          await finishTurn.promise;
          yield { type: 'sessionId', sessionId: 'native-1' };
          yield {
            type: 'compaction',
            trigger: 'native',
            tokensBefore: 251_000,
            durationMs: 12,
          };
          reportPostTurn = () =>
            io.reportCompaction?.({
              type: 'compaction',
              trigger: 'post-turn',
              tokensBefore: 255_000,
              tokensAfter: 2400,
              durationMs: 20,
            });
        } else {
          assert.equal(request.resumeSessionId, 'native-1');
          order.push('resume');
        }
        yield { type: 'text.final', text: 'reply' };
      },
      true,
      {
        async compact(request) {
          order.push('compact');
          assert.equal(request.sessionId, 'native-1');
          assert.equal(request.model, 'first');
          assert.ok(request.workdir.endsWith(join(adapterId, chat.chatId)));
          assert.equal(request.signal.aborted, false);
          return { status: 'compacted', tokensBefore: 2400, tokensAfter: 600 };
        },
      },
    );
    const { gateway, platform, store, trace } = f;
    t.after(() => finishTurn.resolve());
    await platform.emit(inbound('no-session', '/compact'));
    await gateway.idle();
    assert.equal(
      platform.sent.at(-1)?.text,
      'There is no active agent session in this chat.',
    );

    await platform.emit(inbound('allow', '/allowlist add'));
    await platform.emit(inbound('first-turn', 'hello'));
    await turnStarted.promise;
    try {
      await platform.emit(
        inbound('member', '/compact', { userId: 'member', mentionsBot: true }),
      );
      await platform.emit(
        inbound('owner', '/compact', { replyTo: { id: 'first-turn' } }),
      );
      assert.deepEqual(order, ['turn']);
    } finally {
      finishTurn.resolve();
    }
    await gateway.idle();
    assert.deepEqual(order, ['turn', 'compact']);
    assert.equal(platform.sent.at(-1)?.text, 'Agent session compacted.');
    assert.equal(platform.sent.at(-1)?.replyTo, 'owner');
    assert.equal(
      store.getSession(chat, 'test', 'first')?.throughSeq,
      store.getMessage(chat, 'first-turn')?.seq,
    );

    assert.ok(reportPostTurn);
    reportPostTurn();
    await trace.flush();
    const spans = store
      .listChatTasks(chat)
      .flatMap(({ id }) => store.taskTrace(id))
      .filter(({ name }) => name === 'agent.compaction');
    assert.deepEqual(
      spans
        .map(({ attrs }) => [
          attrs.trigger,
          attrs.tokensBefore,
          attrs.tokensAfter,
        ])
        .sort(),
      [
        ['manual', 2400, 600],
        ['native', 251_000, null],
        ['post-turn', 255_000, 2400],
      ],
    );
    assert.equal(
      spans.find(({ attrs }) => attrs.trigger === 'native')?.durationMs,
      12,
    );

    const previousAgentStops = f.agentStops;
    await f.reconfigure(true, { compactAt: 150_000 });
    await until(t, () => f.agentStops > previousAgentStops);
    await platform.emit(inbound('next-turn', 'continue'));
    await gateway.idle();
    assert.deepEqual(order, ['turn', 'compact', 'resume']);

    await platform.emit(
      inbound('grant-compact', '/operator chat add member /compact'),
    );
    await platform.emit(
      inbound('operator-compact', '/compact', { userId: 'member' }),
    );
    await gateway.idle();
    assert.deepEqual(order, ['turn', 'compact', 'resume', 'compact']);
    assert.equal(platform.sent.at(-1)?.replyTo, 'operator-compact');
  },
);

test('/new clears the active session and ignores trailing text', async (t) => {
  const requests: AgentRequest[] = [];
  const { gateway, platform, store, trace } = await fixture(
    t,
    async function* (request) {
      requests.push(request);
      yield { type: 'sessionId', sessionId: `backend-${requests.length}` };
      yield { type: 'text.final', text: 'reply' };
    },
    true,
    { agentSettings: () => ({ perTurn: ['model'] }) },
  );
  await platform.emit(inbound('first', 'Prior conversation'));
  await gateway.idle();
  await platform.emit(inbound('model', '/model second'));
  assert.equal(store.getSession(chat, 'test', 'first')?.sessionId, 'backend-1');

  await platform.emit(inbound('reset', '/new'));
  assert.equal(store.getSession(chat, 'test'), undefined);
  assert.equal(requests.length, 1);
  assert.equal(
    platform.sent.at(-1)?.text,
    'Started a new conversation. Your next message will use a new session.',
  );
  assert.deepEqual(
    trace.recent.find(({ name }) => name === 'session.reset')?.attrs,
    { ...chat, sessionScope: sessionScope(chat, 'test', 'first', 'backend-1') },
  );

  await platform.emit(inbound('fresh', 'Next message'));
  await gateway.idle();
  assert.equal(requests[1]?.resumeSessionId, undefined);
  assert.equal(requests[1]?.model, 'second');
  assert.ok(
    requests[1]?.context.some(
      ({ content }) => content === 'Prior conversation',
    ),
  );

  await platform.emit(inbound('prompt', '/new Start here\nwith another line'));
  await gateway.idle();
  assert.equal(requests.length, 2);
  assert.equal(store.getSession(chat, 'test'), undefined);
  assert.equal(store.getMessage(chat, 'prompt')?.text, '/new');
  assert.equal(platform.sent.at(-1)?.replyTo, 'prompt');
  assert.equal(
    platform.sent.at(-1)?.text,
    platform.sent.find(({ replyTo }) => replyTo === 'reset')?.text,
  );

  await platform.emit(inbound('following', 'Following message'));
  await gateway.idle();
  assert.equal(requests[2]?.resumeSessionId, undefined);
  assert.ok(
    requests[2]?.context.some(({ content }) => content === 'Next message'),
  );
  assert.doesNotMatch(JSON.stringify(requests[2]?.context), /Start here/);
  assert.equal(
    store.getSession(chat, 'test', 'second')?.sessionId,
    'backend-3',
  );
  assert.deepEqual(
    trace.recent
      .filter(({ name }) => name === 'agent.run')
      .map(({ attrs }) => attrs.sessionMode),
    ['new', 'new', 'new'],
  );
});

test('ordinary turns reuse the session as messages, summaries, and tools change', async (t) => {
  const requests: AgentRequest[] = [];
  const { gateway, platform, store, trace } = await fixture(
    t,
    async function* (request) {
      requests.push(request);
      if (!request.resumeSessionId)
        yield { type: 'sessionId', sessionId: 'native' };
      yield { type: 'text.final', text: 'reply' };
    },
  );
  await platform.emit(inbound('first', 'First prompt', { at: 1000 }));
  await gateway.idle();
  const original = store.getSession(chat, 'test');
  assert.ok(original?.instructionsHash);
  assert.ok(
    store.saveSummary({
      ...store.beginSummary(chat),
      throughSeq: original.throughSeq,
      text: 'Updated summary',
    }),
  );
  platform.platform.tools = () => [
    {
      name: 'test.extra',
      description: 'A tool added between turns',
      schema: { type: 'object' },
      run: async () => 'ok',
    },
  ];
  await platform.emit(inbound('second', 'Different prompt', { at: 2000 }));
  await gateway.idle();

  assert.equal(requests.length, 2);
  assert.equal(requests[1]?.resumeSessionId, original.sessionId);
  assert.ok(
    requests[0]?.tools.every(({ name }) => name !== 'system.check_update'),
  );
  assert.ok(requests[1]?.tools.some(({ name }) => name === 'test.extra'));
  assert.equal(
    store.getSession(chat, 'test')?.instructionsHash,
    original.instructionsHash,
  );
  assert.equal(
    store.getSession(chat, 'test')?.throughSeq,
    store.getMessage(chat, 'second')?.seq,
  );
  const runs = trace.recent.filter(({ name }) => name === 'agent.run');
  assert.equal(runs.at(-1)?.attrs.instructionsChanged, false);
  assert.equal(runs.at(-1)?.attrs.toolsChanged, true);
  assert.ok(!trace.recent.some(({ name }) => name === 'session.reset'));
});

test('changes to AGENTS.md and chat rules start a fresh session with summary and history', async (t) => {
  const requests: AgentRequest[] = [];
  const { gateway, path, platform, store, trace } = await fixture(
    t,
    async function* (request) {
      requests.push(request);
      yield { type: 'sessionId', sessionId: `native-${requests.length}` };
      yield { type: 'text.final', text: 'reply' };
    },
    true,
    { supportsSessionFork: true },
  );
  const workspace = dirname(path);
  const agentsPath = join(workspace, 'AGENTS.md');
  await writeFile(agentsPath, 'Original instructions');
  await platform.emit(inbound('first', 'Summarized message'));
  await gateway.idle();
  assert.ok(
    store.saveSummary({
      ...store.beginSummary(chat),
      throughSeq: store.getMessage(chat, 'first')!.seq,
      text: 'Rolling summary',
    }),
  );
  const parent = store.getSession(chat, 'test');
  assert.ok(parent?.instructionsHash);
  await writeFile(agentsPath, 'Updated instructions');
  await platform.emit(inbound('side', '/btw Side question'));
  await gateway.idle();
  assert.equal(requests[1]?.forkSessionId, parent.sessionId);
  assert.deepEqual(store.getSession(chat, 'test'), parent);
  assert.ok(!trace.recent.some(({ name }) => name === 'session.reset'));

  const sentBefore = platform.sent.length;
  await platform.emit(inbound('after-edit', 'Next message'));
  await gateway.idle();
  const fresh = requests[2];
  assert.ok(fresh);
  assert.equal(fresh.resumeSessionId, undefined);
  assert.ok(
    fresh.context.some(
      ({ content }) => content === '--- AGENTS.md ---\nUpdated instructions',
    ),
  );
  assert.ok(
    fresh.context.some(
      ({ source, content }) =>
        source === 'summary' && content === 'Rolling summary',
    ),
  );
  assert.ok(
    fresh.context.some(
      ({ source, content }) => source === 'message' && content === 'reply',
    ),
  );
  assert.deepEqual(
    platform.sent.slice(sentBefore).map(({ text }) => text),
    ['reply'],
  );
  const updated = store.getSession(chat, 'test');
  assert.equal(updated?.sessionId, 'native-3');
  assert.notEqual(updated?.instructionsHash, parent.instructionsHash);
  assert.deepEqual(
    trace.recent.find(({ name }) => name === 'session.reset')?.attrs,
    {
      ...chat,
      taskId: store.listChatTasks(chat)[0]?.id,
      reason: 'instructions_changed',
      sessionScope: sessionScope(chat, 'test', parent.model, parent.sessionId),
    },
  );
  assert.equal(
    trace.recent.filter(({ name }) => name === 'agent.run').at(-1)?.attrs
      .instructionsChanged,
    true,
  );

  const rules = join(workspace, 'chats', adapterId, chat.chatId, 'rules');
  await mkdir(rules, { recursive: true });
  await writeFile(join(rules, 'style.md'), 'Chat instructions');
  await platform.emit(inbound('after-rule', 'Another message'));
  await gateway.idle();
  assert.equal(requests[3]?.resumeSessionId, undefined);
  assert.ok(
    requests[3]?.context.some(
      ({ source, trust, content }) =>
        source === 'rule' &&
        trust === 'member' &&
        content.endsWith('Chat instructions'),
    ),
  );
  assert.notEqual(
    store.getSession(chat, 'test')?.instructionsHash,
    updated?.instructionsHash,
  );
  await platform.emit(inbound('following-rule', 'Continue'));
  await gateway.idle();
  assert.equal(requests[4]?.resumeSessionId, 'native-4');
  assert.equal(
    trace.recent.filter(({ name }) => name === 'session.reset').length,
    2,
  );
});

test('sessions without an instruction hash start fresh once', async (t) => {
  const requests: AgentRequest[] = [];
  const { gateway, platform, store, trace } = await fixture(
    t,
    async function* (request) {
      requests.push(request);
      if (!request.resumeSessionId)
        yield { type: 'sessionId', sessionId: 'replacement' };
      yield { type: 'text.final', text: 'reply' };
    },
  );
  await platform.emit(
    inbound('previous', 'Existing conversation', { userId: 'member' }),
  );
  store.setSession({
    ...chat,
    agentId: 'test',
    model: 'first',
    instructionsHash: null,
    sessionId: 'legacy',
    seenAfter: [],
    throughSeq: store.getMessage(chat, 'previous')!.seq,
  });
  await platform.emit(inbound('first', 'First turn after upgrading'));
  await gateway.idle();
  assert.equal(requests[0]?.resumeSessionId, undefined);
  assert.ok(store.getSession(chat, 'test')?.instructionsHash);
  await platform.emit(inbound('second', 'Another turn'));
  await gateway.idle();
  assert.equal(requests[1]?.resumeSessionId, 'replacement');
  assert.deepEqual(
    trace.recent
      .filter(({ name }) => name === 'session.reset')
      .map(({ attrs }) => attrs.reason),
    ['instructions_changed'],
  );
});

test('passes the workspace reply language to the agent and records it', async (t) => {
  const requests: AgentRequest[] = [];
  const { gateway, platform, store } = await fixture(
    t,
    async function* (request) {
      requests.push(request);
      yield { type: 'text.final', text: '您好' };
    },
    true,
    { locale: 'zh-TW' },
  );
  await platform.emit(inbound('first', '你好'));
  await gateway.idle();

  const instructions = requests[0]?.context.filter(isStableInstruction);
  const replyLanguage = instructions?.find(({ content }) =>
    content.startsWith('Reply in Traditional Chinese'),
  );
  assert.ok(replyLanguage);
  const [task] = store.listChatTasks(chat);
  assert.ok(task);
  const record = await gateway.admin.task(task.id);
  assert.equal(
    record?.context?.find(({ title }) => title === 'Reply language')?.text,
    replyLanguage.content,
  );
});

test('/btw uses a fresh session without a parent or fork support', async (t) => {
  const requests: AgentRequest[] = [];
  const { gateway, platform, store, trace } = await fixture(
    t,
    async function* (request) {
      requests.push(request);
      yield {
        type: 'sessionId',
        sessionId: request.ephemeral ? 'one-off' : 'ongoing',
      };
      if (request.context.at(-1)?.content === 'Fail here')
        throw new AgentFailure('refusal', 'One-off refusal');
      yield { type: 'text.final', text: 'reply' };
    },
  );
  await platform.emit(inbound('no-session', '/btw First question'));
  await gateway.idle();
  assert.equal(requests[0]?.ephemeral, true);
  assert.equal(requests[0]?.forkSessionId, undefined);
  assert.equal(store.getSession(chat, 'test'), undefined);
  assert.match(platform.sent.at(-1)?.text ?? '', /fresh session/);

  await platform.emit(inbound('original', 'Earlier context'));
  await gateway.idle();
  const original = store.getSession(chat, 'test', 'first');
  assert.equal(original?.sessionId, 'ongoing');
  await platform.emit(inbound('btw', '/btw Side question'));
  await gateway.idle();
  assert.equal(requests[2]?.resumeSessionId, undefined);
  assert.equal(requests[2]?.forkSessionId, undefined);
  assert.equal(requests[2]?.ephemeral, true);
  assert.deepEqual(
    requests[2]?.context
      .filter(({ source }) => source === 'message')
      .map(({ content }) => content),
    ['Side question'],
  );
  assert.deepEqual(
    requests[2]?.tools.map(({ name }) => name),
    requests[1]?.tools.map(({ name }) => name),
  );
  assert.equal(platform.sent.at(-1)?.replyTo, 'btw');
  assert.match(platform.sent.at(-1)?.text ?? '', /fresh session/);
  assert.deepEqual(store.getSession(chat, 'test'), original);
  const task = store
    .listChatTasks(chat)
    .find(({ sourceMessageId }) => sourceMessageId === 'btw');
  assert.ok(task);
  const execution = await gateway.admin.task(task.id);
  assert.deepEqual(execution?.refs?.session, { mode: 'ephemeral' });

  await platform.emit(inbound('btw-failed', '/btw Fail here'));
  await gateway.idle();
  assert.equal(
    store
      .listChatTasks(chat)
      .find(({ sourceMessageId }) => sourceMessageId === 'btw-failed')?.status,
    'failed',
  );
  assert.deepEqual(store.getSession(chat, 'test'), original);
  assert.match(
    platform.sent.at(-1)?.text ?? '',
    /^The task could not be completed: Error: /u,
  );
  assert.ok(!trace.recent.some(({ name }) => name === 'session.reset'));

  await platform.emit(inbound('resume', 'Resume the conversation'));
  await gateway.idle();
  assert.equal(requests[5]?.resumeSessionId, 'ongoing');
  assert.deepEqual(
    trace.recent
      .filter(({ name }) => name === 'agent.run')
      .map(({ attrs }) => attrs.sessionMode),
    ['ephemeral', 'new', 'ephemeral', 'ephemeral', 'ephemeral', 'resume'],
  );
});

test('/btw forks the current session and makes both messages available by explicit reply', async (t) => {
  const requests: AgentRequest[] = [];
  const { gateway, platform, store, trace } = await fixture(
    t,
    async function* (request) {
      requests.push(request);
      yield {
        type: 'sessionId',
        sessionId: request.forkSessionId ? 'child' : 'parent',
      };
      yield {
        type: 'text.final',
        text: request.forkSessionId ? 'Side answer' : 'Main answer',
      };
    },
    true,
    { supportsSessionFork: true },
  );
  await platform.emit(inbound('first', 'Parent conversation'));
  await gateway.idle();
  const parent = store.getSession(chat, 'test');
  assert.equal(parent?.sessionId, 'parent');
  await platform.emit(inbound('side', '/btw Side question'));
  await gateway.idle();
  assert.equal(requests[1]?.forkSessionId, 'parent');
  assert.equal(requests[1]?.resumeSessionId, undefined);
  assert.match(
    requests[1]?.context[0]?.content ?? '',
    /Earlier conversation is reference only/,
  );
  assert.deepEqual(store.getSession(chat, 'test'), parent);
  assert.equal(platform.sent.at(-1)?.text, 'Side answer');
  const sideReply = platform.sent.at(-1)!.messageId;
  assert.equal(store.getMessage(chat, sideReply)?.metadata?.sideQuestion, true);
  const sideTask = store
    .listChatTasks(chat)
    .find(({ sourceMessageId }) => sourceMessageId === 'side')!;
  assert.deepEqual((await gateway.admin.task(sideTask.id))?.refs?.session, {
    mode: 'fork',
  });

  await platform.emit(inbound('next', 'Continue the original'));
  await gateway.idle();
  assert.equal(requests[2]?.resumeSessionId, 'parent');
  assert.deepEqual(
    requests[2]?.context
      .filter(({ source }) => source === 'message')
      .map(({ content }) => content),
    ['Continue the original'],
  );
  assert.doesNotMatch(JSON.stringify(requests[2]?.context), /Side answer/);
  assert.deepEqual(
    store.historyMessages(chat, { terms: ['Side'], match: 'any', limit: 10 }),
    [],
  );
  assert.deepEqual(
    store.historyMessages(chat, {
      seqs: ['side', sideReply].map((id) => store.getMessage(chat, id)!.seq),
      limit: 10,
    }),
    [],
  );
  assert.ok(
    store
      .summaryMessages(chat, 0, Number.MAX_SAFE_INTEGER, 20)
      .every(({ metadata }) => !metadata?.sideQuestion),
  );
  assert.deepEqual(
    trace.recent
      .filter(({ name }) => name === 'agent.run')
      .map(({ attrs }) => attrs.sessionMode),
    ['new', 'fork', 'resume'],
  );

  await platform.emit(
    inbound('quote-side', 'Follow up on the side question', {
      replyTo: { id: sideReply, text: 'Side answer', quote: 'Side answer' },
      raw: { replyText: 'Side answer' },
    }),
  );
  await gateway.idle();
  assert.equal(store.getMessage(chat, 'quote-side')?.raw, null);
  const sideThread = [
    ['side', '/btw Side question'],
    [sideReply, 'Side answer'],
  ];
  assert.deepEqual(
    requests[3]?.context
      .at(-1)
      ?.message?.replyTo?.replyChain?.map(({ id, text }) => [id, text]),
    sideThread,
  );

  store.clearSession(chat);
  await platform.emit(inbound('later', 'Another ordinary turn'));
  await gateway.idle();
  const later = requests[4]?.context;
  assert.ok(
    later?.every(
      ({ message }) => !['side', sideReply].includes(message?.id ?? ''),
    ),
  );
  assert.deepEqual(
    later
      ?.find(({ message }) => message?.id === 'quote-side')
      ?.message?.replyTo?.replyChain?.map(({ id, text }) => [id, text]),
    sideThread,
  );
  const history = store.historyMessages(chat, {
    terms: ['side question'],
    match: 'any',
    limit: 10,
  });
  assert.deepEqual(
    history.map(({ messageId }) => messageId),
    ['quote-side'],
  );
  assert.deepEqual(history[0]?.metadata?.replyTo, { id: sideReply });
  const summary = store.summaryMessages(chat, 0, Number.MAX_SAFE_INTEGER, 20);
  assert.deepEqual(
    summary.find(({ messageId }) => messageId === 'quote-side')?.metadata
      ?.replyTo,
    { id: sideReply },
  );

  await platform.emit(
    inbound('unrecorded-side', 'Quote with no stored target', {
      replyTo: { id: 'unknown', text: '/btw Unrecorded side question' },
    }),
  );
  await gateway.idle();
  assert.deepEqual(
    store.getMessage(chat, 'unrecorded-side')?.metadata?.replyTo,
    {
      id: 'unknown',
    },
  );
});

test('/ask uses fresh-session context without forking or replacing the main session', async (t) => {
  const requests: AgentRequest[] = [];
  const { gateway, platform, store, trace } = await fixture(
    t,
    async function* (request) {
      requests.push(request);
      yield {
        type: 'sessionId',
        sessionId: request.ephemeral ? 'ask-session' : 'main-session',
      };
      yield {
        type: 'text.final',
        text: request.ephemeral ? 'One-off answer' : 'Main reply',
      };
    },
    true,
    { supportsSessionFork: true },
  );
  await platform.emit(inbound('earlier', 'Earlier main message'));
  await gateway.idle();
  assert.ok(
    store.saveSummary({
      ...store.beginSummary(chat),
      throughSeq: store.getMessage(chat, 'earlier')!.seq,
      text: 'Main summary',
    }),
  );
  await platform.emit(inbound('recent', 'Recent main message'));
  await gateway.idle();
  const main = store.getSession(chat, 'test');
  assert.equal(main?.sessionId, 'main-session');

  await platform.emit(
    inbound('ask', '/ask One-off question', { replyTo: { id: 'recent' } }),
  );
  await gateway.idle();
  const ask = requests[2]!;
  assert.equal(ask.ephemeral, true);
  assert.equal(ask.forkSessionId, undefined);
  assert.equal(ask.resumeSessionId, undefined);
  assert.ok(ask.tools.some(({ name }) => name === 'history.search'));
  assert.equal(
    ask.context.some(({ source }) => source === 'summary'),
    false,
  );
  assert.deepEqual(
    ask.context
      .filter(({ source }) => source === 'message')
      .map(({ content }) => content),
    ['One-off question'],
  );
  assert.deepEqual(
    ask.context
      .at(-1)
      ?.message?.replyTo?.replyChain?.map(({ id, text }) => [id, text]),
    [['recent', 'Recent main message']],
  );
  assert.deepEqual(
    ask.context.slice(-2).map(({ content }) => content),
    [
      'The latest message was sent to you with the /ask command. Reply to it.',
      'One-off question',
    ],
  );
  assert.equal(platform.sent.at(-1)?.text, 'One-off answer');
  const answerId = platform.sent.at(-1)!.messageId;
  assert.deepEqual(store.getSession(chat, 'test'), main);
  await platform.emit(inbound('resume', 'Back to the main conversation'));
  await gateway.idle();
  assert.equal(requests[3]?.resumeSessionId, 'main-session');
  assert.deepEqual(
    requests[3]?.context
      .filter(({ source }) => source === 'message')
      .map(({ content }) => content),
    [
      '/ask One-off question',
      'One-off answer',
      'Back to the main conversation',
    ],
  );
  assert.deepEqual(
    trace.recent
      .filter(({ name }) => name === 'agent.run')
      .map(({ attrs }) => attrs.sessionMode),
    ['new', 'resume', 'ephemeral', 'resume'],
  );

  await platform.emit(
    inbound('ask-bridge', 'Reply to the one-off answer', {
      replyTo: { id: answerId },
    }),
  );
  await gateway.idle();
  await platform.emit(
    inbound('ask-thread', 'Read the whole thread', {
      replyTo: { id: 'ask-bridge' },
    }),
  );
  await gateway.idle();
  assert.deepEqual(
    requests
      .at(-1)
      ?.context.at(-1)
      ?.message?.replyTo?.replyChain?.map(({ id, text }) => [id, text]),
    [
      ['recent', 'Recent main message'],
      ['ask', '/ask One-off question'],
      [answerId, 'One-off answer'],
      ['ask-bridge', 'Reply to the one-off answer'],
    ],
  );
});

test('bare /ask and /btw answer a direct reply', async (t) => {
  const requests: AgentRequest[] = [];
  const { gateway, platform } = await fixture(t, async function* (request) {
    requests.push(request);
    yield { type: 'text.final', text: 'Answer' };
  });
  await platform.emit(inbound('ask-usage', '/ask'));
  assert.deepEqual(lineMessageParts(platform.sent.at(-1)!), [
    'Usage: /ask <message>',
  ]);
  assert.equal(requests.length, 0);
  await platform.emit(
    inbound('target', 'Please explain this', {
      chatKind: 'group',
      userId: 'member',
    }),
  );
  for (const command of ['ask', 'btw']) {
    await platform.emit(
      inbound(command, `/${command}`, { replyTo: { id: 'target' } }),
    );
    await gateway.idle();
    const request = requests.at(-1)!;
    assert.equal(request.ephemeral, true);
    const target = request.context.at(-1);
    assert.equal(target?.message?.replyTo?.text, 'Please explain this');
    assert.equal(target?.content, '');
    assert.deepEqual(
      request.context.find(({ content }) =>
        content.startsWith(`The user sent /${command}`),
      ),
      {
        content: `The user sent /${command} without text, replying to a message. Respond to the replied-to message.`,
        scope: 'turn',
        source: 'system',
        trust: 'trusted',
      },
    );
  }
  assert.equal(requests.length, 2);
});

test('/incognito with text opens an isolated reply thread', async (t) => {
  const requests: AgentRequest[] = [];
  let attachmentPath: string | undefined;
  const { gateway, platform, store } = await fixture(
    t,
    async function* (request) {
      requests.push(request);
      const source = request.context.at(-1)?.message?.id;
      if (source === 'private-root') {
        const get = request.tools.find(
          ({ name }) => name === 'attachment.get',
        )!;
        const result = (await get.run({
          items: [{ messageId: source, index: 0 }],
        })) as { items: [{ path: string }] };
        attachmentPath = result.items[0].path;
        await request.tools
          .find(({ name }) => name === 'send.sticker')!
          .run({ fileId: 'sticker' });
      }
      yield { type: 'sessionId', sessionId: `session-${requests.length}` };
      yield { type: 'text.final', text: `Answer to ${source}` };
    },
    true,
    {
      context: { recentMessages: 20, summary: { enabled: false } },
      downloadAttachment: async () => ({
        bytes: Buffer.from('PDF'),
        mime: 'application/pdf',
      }),
    },
  );
  platform.platform.capabilities.stickers = true;
  platform.platform.capabilities.ownerReplyTriggers = true;
  platform.platform.sendSticker = async () => ({
    messageId: 'private-sticker',
  });
  const post = (
    id: string,
    text: string,
    overrides: Partial<InboundMessage> = {},
  ) => platform.emit(inbound(id, text, { chatKind: 'group', ...overrides }));
  const run = async (
    id: string,
    text: string,
    overrides?: Partial<InboundMessage>,
  ) => {
    await post(id, text, { mentionsBot: true, ...overrides });
    await gateway.idle();
    const request = requests.at(-1)!;
    assert.equal(request.context.at(-1)?.message?.id, id);
    return request;
  };
  await run('public-before', 'Public history');
  const main = store.getSession(chat, 'test');
  assert.equal(main?.sessionId, 'session-1');
  const root = await run('private-root', '/incognito Private prompt', {
    raw: { text: '/incognito Private prompt' },
    attachments: [
      { kind: 'file', index: 0, fileId: 'private-file', name: 'private.pdf' },
    ],
  });
  const rootRow = store.getMessage(chat, 'private-root')!;
  assert.equal(rootRow.incognitoId, rootRow.seq);
  assert.equal(rootRow.text, '/incognito Private prompt');
  assert.equal(rootRow.raw, null);
  assert.equal(store.getChat(chat)?.incognitoId, null);
  assert.deepEqual(store.getSession(chat, 'test'), main);
  assert.equal(root.ephemeral, true);
  assert.equal(root.resumeSessionId, undefined);
  assert.equal(root.context.at(-1)?.content, 'Private prompt');
  assert.doesNotMatch(JSON.stringify(root.context), /Public history/);
  assert.ok(
    !root.tools.some(
      ({ name }) => name.startsWith('history.') || name === 'schedule.create',
    ),
  );
  assert.ok(attachmentPath);
  await assert.rejects(readFile(attachmentPath), { code: 'ENOENT' });
  assert.equal(
    store.getMessage(chat, 'private-sticker')?.incognitoId,
    rootRow.seq,
  );
  assert.equal(platform.sent.length, 2);
  const rootReply = platform.sent.at(-1)!;
  assert.equal(rootReply.text, 'Answer to private-root');
  assert.equal(
    store.getMessage(chat, rootReply.messageId)?.incognitoId,
    rootRow.seq,
  );

  await post('untriggered', 'Private member reply', {
    userId: 'member',
    replyTo: { id: rootReply.messageId },
  });
  await gateway.idle();
  assert.equal(requests.length, 2);
  assert.equal(store.getMessage(chat, 'untriggered')?.incognitoId, rootRow.seq);
  await post('context', '/context', { replyTo: { id: rootReply.messageId } });
  assert.match(platform.sent.at(-1)!.text, /Incognito off/);
  await post('status', '/status');
  assert.match(platform.sent.at(-1)!.text, /Incognito off/);

  const continuation = await run('private-followup', 'Private follow-up', {
    mentionsBot: false,
    repliesToBot: true,
    replyTo: { id: rootReply.messageId },
  });
  assert.equal(continuation.resumeSessionId, undefined);
  assert.deepEqual(store.getSession(chat, 'test'), main);
  assert.equal(
    store.getMessage(chat, 'private-followup')?.incognitoId,
    rootRow.seq,
  );
  assert.deepEqual(
    continuation.context
      .at(-1)
      ?.message?.replyTo?.replyChain?.map(({ id, text }) => [id, text]),
    [
      ['private-root', '/incognito Private prompt'],
      [rootReply.messageId, rootReply.text],
    ],
  );

  await post('public-idle', 'Another public message', { userId: 'member' });
  const normal = await run('public-after', 'Ordinary follow-up');
  assert.equal(normal.resumeSessionId, main.sessionId);
  assert.match(JSON.stringify(normal.context), /Another public message/);
  assert.doesNotMatch(
    JSON.stringify(normal.context),
    /Private (?:prompt|follow-up|member reply)|private-root/,
  );
  assert.ok(normal.tools.some(({ name }) => name === 'history.search'));
  const history = store.historyMessages(chat, {
    fromSeq: 1,
    limit: 20,
    throughSeq: store.getMessage(chat, 'public-after')!.seq,
  });
  assert.ok(history.some(({ messageId }) => messageId === 'public-before'));
  assert.doesNotMatch(
    JSON.stringify(history),
    /private-root|private-followup|untriggered/,
  );

  await post('wide-on', '/incognito on');
  const wideId = store.getChat(chat)?.incognitoId;
  assert.ok(wideId);
  await run('wide-first', 'Chat-wide private turn');
  const wideSession = store.getSession(chat, 'test');
  const wide = await run('wide-command', '/incognito Chat-wide prompt');
  assert.equal(wide.resumeSessionId, wideSession?.sessionId);
  assert.equal(wide.context.at(-1)?.content, 'Chat-wide prompt');
  assert.equal(store.getMessage(chat, 'wide-command')?.incognitoId, wideId);

  const wideCommandSession = store.getSession(chat, 'test');
  const oldThread = await run('private-quote', 'Continue the original thread', {
    replyTo: {
      id: 'private-root',
      text: '/incognito Private prompt',
      quote: 'Private prompt',
    },
    raw: { quote: 'Private prompt' },
  });
  assert.equal(oldThread.resumeSessionId, undefined);
  assert.match(JSON.stringify(oldThread.context), /Private prompt/);
  assert.doesNotMatch(JSON.stringify(oldThread.context), /Chat-wide/);
  assert.equal(store.getMessage(chat, 'private-quote')?.raw, null);
  assert.equal(
    store.getMessage(chat, 'private-quote')?.incognitoId,
    rootRow.seq,
  );
  assert.deepEqual(store.getSession(chat, 'test'), wideCommandSession);
  assert.equal(store.getChat(chat)?.incognitoId, wideId);
  await post('wide-off', '/incognito off');

  await platform.emit({
    type: 'chat-migrated',
    chatId: chat.chatId,
    newChatId: 'new-room',
  });
  const migrated = await run('migrated-reply', 'Continue after migration', {
    chatId: 'new-room',
    chatKind: 'supergroup',
    replyTo: { id: rootReply.messageId },
  });
  assert.deepEqual(
    migrated.context.at(-1)?.message?.replyTo?.replyChain?.map(({ id }) => id),
    ['private-root', rootReply.messageId],
  );
  const newChat = { ...chat, chatId: 'new-room' };
  assert.equal(store.getChat(newChat)?.incognitoId, null);
  assert.equal(
    store.getMessage(newChat, 'migrated-reply')?.incognitoId,
    rootRow.seq,
  );
  assert.equal(
    store.getMessage(newChat, platform.sent.at(-1)!.messageId)?.incognitoId,
    rootRow.seq,
  );
  await run('late-reply', 'Delayed reply from the old group', {
    replyTo: { id: rootReply.messageId },
  });
  const lateAnswer = platform.sent.at(-1)!;
  assert.equal(lateAnswer.chatId, newChat.chatId);
  assert.equal(lateAnswer.replyTo, undefined);
  const continued = await run('after-late', 'Reply to the delayed answer', {
    chatId: newChat.chatId,
    chatKind: 'supergroup',
    replyTo: { id: lateAnswer.messageId },
  });
  assert.deepEqual(
    continued.context.at(-1)?.message?.replyTo?.replyChain?.map(({ id }) => id),
    ['private-root', rootReply.messageId, 'late-reply', lateAnswer.messageId],
  );
});

test('/incognito limits context and tools across turns, model changes, compaction, and restart', async (t) => {
  const requests: AgentRequest[] = [];
  const compacted: string[] = [];
  const downloads: (string | undefined)[] = [];
  let checkedReaders: Promise<void> | undefined;
  const verifyReaders = async (request: AgentRequest) => {
    const search = request.tools.find(({ name }) => name === 'history.search');
    const read = request.tools.find(({ name }) => name === 'history.read');
    const get = request.tools.find(({ name }) => name === 'attachment.get');
    assert.ok(search && read && get);
    assert.deepEqual(
      (
        (await search.run({ query: 'incognito-only' })) as {
          messages: unknown[];
        }
      ).messages,
      [],
    );
    const range = (await read.run({
      seq: hiddenSeq,
      throughSeq: Number.MAX_SAFE_INTEGER,
    })) as { messages: { id: string; replyTo?: unknown }[] };
    assert.deepEqual(
      range.messages.find(({ id }) => id === 'regular')?.replyTo,
      {
        id: 'private-first',
        attachments: [],
        sender: undefined,
        text: undefined,
        quote: undefined,
      },
    );
    assert.doesNotMatch(
      JSON.stringify(range),
      /incognito-only|private\.pdf|private-sticker/i,
    );
    const publicSeq = store.getMessage(chat, 'regular')!.seq;
    const batch = (await read.run({ seqs: [publicSeq, hiddenSeq] })) as {
      messages: { seq: number }[];
      missing: number[];
    };
    assert.deepEqual(
      batch.messages.map(({ seq }) => seq),
      [publicSeq],
    );
    assert.deepEqual(batch.missing, [hiddenSeq]);
    assert.doesNotMatch(JSON.stringify(batch), /incognito-only|private\.pdf/);
    await getAttachment(get, 'private-first', 0);
    for (const messageId of [
      'private-sticker',
      'outbound-sticker',
      hiddenReplyId,
    ])
      await assert.rejects(
        getAttachment(get, messageId, 0),
        /Attachment not found/,
      );
    // The first private turn shared an album with a public message.
    await assert.rejects(
      getAttachment(get, 'previous', 1),
      /Attachment not found/,
    );
    await getAttachment(get, 'previous', 0);
  };
  const f = await fixture(
    t,
    async function* (request) {
      requests.push(request);
      if (request.context.at(-1)?.content === 'First private turn') {
        const get = request.tools.find(({ name }) => name === 'attachment.get');
        assert.ok(get);
        await getAttachment(get, 'previous', 0);
        await assert.rejects(
          getAttachment(get, 'private-first', 0),
          /Attachment not found/,
        );
        await getAttachment(get, 'private-first', 1);
        const sticker = request.tools.find(
          ({ name }) => name === 'send.sticker',
        );
        assert.ok(sticker);
        await sticker.run({ fileId: 'sent-incognito-sticker' });
      }
      if (request.context.at(-1)?.content === 'Ordinary turn') {
        checkedReaders = verifyReaders(request);
        await checkedReaders;
      }
      yield {
        type: 'sessionId',
        sessionId: request.resumeSessionId ?? `session-${requests.length}`,
      };
      yield {
        type: 'text.final',
        text:
          request.context.at(-1)?.content === 'First private turn'
            ? 'Incognito-only agent answer'
            : 'Ready',
      };
    },
    true,
    {
      durable: true,
      supportsSessionFork: true,
      compact: async ({ sessionId }) => {
        compacted.push(sessionId);
        return { status: 'compacted' };
      },
      downloadAttachment: async ({ fileId }) => {
        downloads.push(fileId);
        return { bytes: Buffer.from('file'), mime: 'application/pdf' };
      },
    },
  );
  const { gateway, platform, store, trace } = f;
  platform.platform.capabilities.stickers = true;
  platform.platform.sendSticker = async () => ({
    messageId: 'outbound-sticker',
  });
  const oldAttachment = {
    kind: 'file',
    index: 0,
    fileId: 'old-file',
    name: 'old-attachment.pdf',
  } as const;
  await platform.emit(
    inbound('previous', 'Old conversation', {
      albumId: 'spans-private-start',
      attachments: [oldAttachment],
    }),
  );
  await gateway.idle();
  const ordinarySession = store.getSession(chat, 'test');
  await platform.emit(inbound('already-off', '/incognito off'));
  assert.equal(platform.sent.at(-1)?.text, 'Incognito off.');
  assert.deepEqual(store.getSession(chat, 'test'), ordinarySession);
  assert.ok(
    store.saveSummary({
      ...store.beginSummary(chat),
      throughSeq: store.getMessage(chat, 'previous')!.seq,
      text: 'Old summary',
    }),
  );

  await platform.emit(inbound('private-start', '/incognito'));
  assert.equal(requests.length, 1);
  assert.equal(store.getSession(chat, 'test'), undefined);
  const start = store.getMessage(chat, 'private-start')!.seq;
  assert.equal(store.getChat(chat)?.incognitoId, start);
  assert.equal(store.getMessage(chat, 'private-start')?.text, '/incognito');
  const notice = platform.sent.at(-1)!;
  assert.equal(notice.format, 'markdown');
  assert.equal(
    renderMarkdown(notice.text, new Map(), false).text,
    'Incognito on. Reply to an earlier message to bring its thread into this conversation. After /incognito off or /new, messages from this window are available by explicit reply.',
  );
  assert.equal(store.getMessage(chat, 'private-start')?.incognitoId, start);
  assert.equal(
    store.getMessage(chat, platform.sent.at(-1)!.messageId)?.incognitoId,
    start,
  );
  await platform.emit(
    inbound('private-first', 'First private turn', {
      albumId: 'spans-private-start',
      attachments: [
        { ...oldAttachment, fileId: 'private-file', name: 'private.pdf' },
      ],
      replyTo: {
        id: 'previous',
        quote: 'Old quote',
        attachments: [oldAttachment],
      },
    }),
  );
  await gateway.idle();
  const hiddenSeq = store.getMessage(chat, 'private-first')!.seq;
  const hiddenReplyId = platform.sent.at(-1)!.messageId;
  assert.equal(store.getMessage(chat, 'private-first')?.incognitoId, start);
  assert.equal(store.getMessage(chat, hiddenReplyId)?.incognitoId, start);
  assert.equal(store.getMessage(chat, 'outbound-sticker')?.incognitoId, start);
  assert.equal(
    store.saveSummary({
      ...store.getSummary(chat)!,
      throughSeq: hiddenSeq,
      text: 'Incognito-only summary',
    }),
    false,
  );
  const first = requests[1]!;
  assert.deepEqual(
    requests[0]?.tools
      .filter(({ name }) => name.startsWith('web.'))
      .map(({ name }) => name),
    ['web.fetch', 'web.download', 'web.media'],
  );
  assert.deepEqual(downloads, ['old-file', 'private-file']);
  assert.equal(first.resumeSessionId, undefined);
  assert.deepEqual(
    first.context
      .filter(({ source }) => source === 'message')
      .map(({ content }) => content),
    ['First private turn'],
  );
  const firstReply = first.context.at(-1)?.message?.replyTo;
  assert.equal(firstReply?.text, 'Old conversation');
  assert.equal(firstReply?.quote, 'Old quote');
  assert.deepEqual(firstReply?.sender, { id: 'owner' });
  assert.deepEqual(
    firstReply?.replyChain?.map(({ id }) => id),
    ['previous'],
  );
  assert.deepEqual(
    first.context
      .at(-1)
      ?.message?.attachments.map(({ index, name }) => ({ index, name })),
    [{ index: 1, name: 'private.pdf' }],
  );

  await platform.emit(
    inbound('private-second', 'Second private turn', {
      replyTo: { id: 'private-first' },
    }),
  );
  await gateway.idle();
  const second = requests[2]!;
  assert.equal(second.resumeSessionId, 'session-2');
  assert.equal(
    second.context.at(-1)?.message?.replyTo?.text,
    'First private turn',
  );

  await platform.emit(inbound('private-btw', '/btw Private side question'));
  await gateway.idle();
  assert.equal(requests[3]?.forkSessionId, 'session-2');
  await platform.emit(inbound('private-ask', '/ask Private one-off'));
  await gateway.idle();
  assert.equal(requests[4]?.forkSessionId, undefined);
  assert.deepEqual(
    requests[4]?.context
      .filter(({ source }) => source === 'message')
      .map(({ content }) => content),
    ['Private one-off'],
  );
  for (const request of requests.slice(1)) {
    assert.equal(
      request.context.some(({ source }) => source === 'summary'),
      false,
    );
    assert.doesNotMatch(
      JSON.stringify(request.context),
      /Old summary|Discarded argument/,
    );
    assert.ok(request.tools.some(({ name }) => name === 'attachment.get'));
    assert.ok(
      request.tools.every(
        ({ name }) =>
          !['schedule.create', 'schedule.update'].includes(name) &&
          !name.startsWith('memory.') &&
          !name.startsWith('history.') &&
          !name.startsWith('web.'),
      ),
    );
  }
  assert.deepEqual(
    trace.recent
      .filter(({ name }) => name === 'agent.run')
      .map(({ attrs }) => [attrs.sessionMode, attrs.incognito]),
    [
      ['new', undefined],
      ['new', true],
      ['resume', true],
      ['fork', true],
      ['ephemeral', true],
    ],
  );
  await platform.emit(inbound('context', '/context'));
  assert.match(
    platform.sent.at(-1)?.text ?? '',
    new RegExp(`^Incognito on since message #${start}`),
  );
  await platform.emit(inbound('status', '/status'));
  assert.match(
    platform.sent.at(-1)?.text ?? '',
    new RegExp(`Incognito on since message #${start}`),
  );
  await platform.emit(inbound('compact', '/compact'));
  await gateway.idle();
  assert.deepEqual(compacted, ['session-2']);
  assert.equal(store.getChat(chat)?.incognitoId, start);
  await platform.emit(inbound('model', '/model second'));
  assert.equal(store.getSession(chat, 'test'), undefined);
  assert.equal(store.getChat(chat)?.incognitoId, start);

  await gateway.stop();
  const reopened = new SqliteStore(f.dbPath);
  const restarted = new Gateway({
    registry: f.registry,
    workspace: dirname(f.path),
    store: reopened,
    log: () => {},
  });
  try {
    await restarted.start();
    assert.equal(reopened.getChat(chat)?.incognitoId, start);
    await platform.emit(inbound('after-restart', 'Turn after restart'));
    await restarted.idle();
    const afterRestart = requests.at(-1)!;
    assert.equal(afterRestart.model, 'second');
    assert.equal(afterRestart.resumeSessionId, undefined);
    assert.ok(
      afterRestart.context.some(
        ({ content }) => content === 'First private turn',
      ),
    );
    assert.ok(
      afterRestart.context.some(
        ({ content }) => content === 'Second private turn',
      ),
    );
    assert.doesNotMatch(JSON.stringify(afterRestart.context), /Old summary/);
    assert.deepEqual(
      afterRestart.context
        .find(({ message }) => message?.id === 'private-first')
        ?.message?.replyTo?.replyChain?.map(({ text }) => text),
      ['Old conversation'],
    );
    assert.ok(
      afterRestart.tools.every(({ name }) => !name.startsWith('history.')),
    );

    const session = reopened.getSession(chat, 'test');
    assert.ok(session);
    await platform.emit(inbound('already-on', '/incognito on'));
    assert.equal(platform.sent.at(-1)?.text, 'Incognito on.');
    assert.deepEqual(reopened.getSession(chat, 'test'), session);
    assert.equal(reopened.getChat(chat)?.incognitoId, start);

    const sticker = {
      kind: 'sticker',
      index: 0,
      fileId: 'private-sticker-file',
      name: 'private-sticker.webp',
    } as const;
    await platform.emit(
      inbound('private-sticker', 'Incognito-only sticker', {
        attachments: [sticker],
        chatKind: 'group',
        userId: 'bystander',
      }),
    );
    await platform.emit(inbound('end-toggle', '/incognito'));
    assert.equal(platform.sent.at(-1)?.text, 'Incognito off.');
    assert.equal(reopened.getChat(chat)?.incognitoId, null);
    assert.equal(reopened.getMessage(chat, 'end-toggle')?.incognitoId, start);
    assert.equal(reopened.getSession(chat, 'test'), undefined);
    await platform.emit(
      inbound('private-first', 'Incognito-only edit', { edited: true }),
    );
    assert.equal(
      reopened.getMessage(chat, 'private-first')?.incognitoId,
      start,
    );

    await platform.emit(inbound('private-restart', '/incognito on'));
    assert.equal(
      reopened.getChat(chat)?.incognitoId,
      reopened.getMessage(chat, 'private-restart')?.seq,
    );
    await platform.emit(
      inbound('private-restart-turn', 'First turn in the next window', {
        replyTo: {
          id: 'private-sticker',
          text: 'Incognito-only sticker',
          attachments: [sticker],
        },
      }),
    );
    await restarted.idle();
    assert.deepEqual(
      requests
        .at(-1)
        ?.context.filter(({ source }) => source === 'message')
        .map(({ content }) => content),
      ['First turn in the next window'],
    );
    const restartReply = requests.at(-1)?.context.at(-1)?.message?.replyTo;
    assert.deepEqual(
      restartReply?.replyChain?.map(({ id, text }) => [id, text]),
      [['private-sticker', 'Incognito-only sticker']],
    );
    assert.equal(
      restartReply?.replyChain?.[0]?.attachments[0]?.name,
      'private-sticker.webp',
    );

    const count = requests.length;
    await platform.emit(inbound('end-private', '/new clean'));
    assert.equal(reopened.getChat(chat)?.incognitoId, null);
    assert.equal(platform.sent.at(-1)?.text, 'Incognito off.');
    assert.equal(reopened.getSession(chat, 'test'), undefined);
    assert.equal(requests.length, count);
    await platform.emit(
      inbound('regular', 'Ordinary turn', {
        replyTo: {
          id: 'private-first',
          text: 'First private turn',
          quote: 'Incognito-only quote',
          attachments: [{ ...oldAttachment, name: 'private.pdf' }],
        },
      }),
    );
    await restarted.idle();
    assert.ok(checkedReaders);
    await checkedReaders;
    assert.equal(requests.at(-1)?.resumeSessionId, undefined);
    assert.doesNotMatch(
      JSON.stringify(requests.at(-1)?.context),
      /Incognito-only agent answer|Second private turn|First turn in the next window|private-sticker\.webp/i,
    );
    assert.deepEqual(
      requests
        .at(-1)
        ?.context.at(-1)
        ?.message?.replyTo?.replyChain?.map(({ id, text }) => [id, text]),
      [['private-first', 'Incognito-only edit']],
    );
    const summaryInput = reopened.summaryMessages(
      chat,
      0,
      Number.MAX_SAFE_INTEGER,
      50,
    );
    assert.ok(summaryInput.some(({ text }) => text === 'Old conversation'));
    assert.ok(summaryInput.some(({ text }) => text === 'Ordinary turn'));
    assert.ok(summaryInput.every(({ incognitoId }) => incognitoId === null));
    assert.deepEqual(
      summaryInput.find(({ messageId }) => messageId === 'regular')?.metadata
        ?.replyTo,
      { id: 'private-first' },
    );
    assert.ok(
      reopened
        .listChatMessages(chat)
        .some(({ text }) => text === 'Incognito-only agent answer'),
    );
    assert.ok(
      requests
        .at(-1)
        ?.context.some(
          ({ source, content }) =>
            source === 'summary' && content.includes('Old summary'),
        ),
    );
    assert.ok(
      requests.at(-1)?.tools.some(({ name }) => name === 'history.search'),
    );
    assert.ok(
      requests.at(-1)?.tools.some(({ name }) => name === 'history.read'),
    );
    await platform.emit(inbound('force-start', '/incognito on'));
    assert.equal(
      reopened.getChat(chat)?.incognitoId,
      reopened.getMessage(chat, 'force-start')?.seq,
    );
    await platform.emit(inbound('force-end', '/incognito off'));
    assert.equal(platform.sent.at(-1)?.text, 'Incognito off.');
    assert.equal(reopened.getChat(chat)?.incognitoId, null);
  } finally {
    await restarted.stop();
    reopened.close();
  }
});

test('incognito explicit replies expose only the quoted thread and its attachments', async (t) => {
  const requests: AgentRequest[] = [];
  const downloads: (string | undefined)[] = [];
  const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
  let toolCheck: Promise<void> | undefined;
  const { gateway, platform, store } = await fixture(
    t,
    async function* (request) {
      requests.push(request);
      const source = request.context.at(-1)?.message?.id;
      if (source === 'read-thread' || source === 'unquoted-turn') {
        toolCheck = (async () => {
          const get = request.tools.find(
            ({ name }) => name === 'attachment.get',
          );
          assert.ok(get);
          const fetch = (messageId: string, index = 0) =>
            getAttachment(get, messageId, index);
          if (source === 'read-thread') {
            await fetch('old-private');
            await fetch('root');
            await fetch('latest');
          } else {
            await assert.rejects(fetch('old-private'), /Attachment not found/);
            await assert.rejects(fetch('root'), /Attachment not found/);
            await assert.rejects(fetch('latest'), /Attachment not found/);
          }
          await assert.rejects(fetch('unrelated'), /Attachment not found/);
          await assert.rejects(fetch('latest', 1), /Attachment not found/);
        })();
        await toolCheck;
      }
      yield { type: 'text.final', text: 'Ready' };
    },
    true,
    {
      context: { recentMessages: 1, summary: { enabled: false } },
      downloadAttachment: async ({ fileId }) => {
        downloads.push(fileId);
        if (fileId === 'root-image')
          return { bytes: staticStickerPng, mime: 'image/png' };
        return { bytes: Buffer.from('file'), mime: 'application/pdf' };
      },
      imageLimits: hasFfmpeg ? { maxBytes: 1024, maxEdge: 64 } : undefined,
    },
  );
  const post = (
    id: string,
    text: string,
    replyId?: string,
    overrides?: Partial<InboundMessage>,
  ) =>
    platform.emit(
      inbound(id, text, {
        chatKind: 'group',
        userId: 'member',
        userDisplay: 'Ada',
        ...(replyId && { replyTo: { id: replyId } }),
        ...overrides,
      }),
    );
  const file = { kind: 'file', index: 0, name: 'file.pdf' } as const;

  await platform.emit(inbound('earlier-start', '/incognito on'));
  await post('old-private', 'Earlier window text', undefined, {
    attachments: [{ ...file, fileId: 'earlier-window-file' }],
  });
  await platform.emit(inbound('earlier-end', '/incognito off'));
  await post('root', 'First message', 'old-private', {
    attachments: [
      { kind: 'image', index: 0, fileId: 'root-image', mime: 'image/png' },
    ],
  });
  await post('middle', 'Second message', 'root');
  await post('latest', 'Third message', 'middle', {
    albumId: 'old-album',
    attachments: [{ ...file, fileId: 'latest-file' }],
  });
  await post('unrelated', 'Unrelated old message', undefined, {
    albumId: 'old-album',
    attachments: [{ ...file, fileId: 'unrelated-file' }],
  });
  await post('deleted', 'Deleted text', 'root');
  await post(
    'pairing',
    'Pairing reply with /setup pair abcdefghijklmnop',
    'root',
  );
  await post('private-command', '/setup login example-secret', 'root');
  await post('setup-secret', 'Setup secret text', 'root');
  store.recordOutbound({
    ...chat,
    messageId: 'private-reply',
    text: 'Private reply text',
    direction: 'outbound',
    replyTo: 'root',
    userId: null,
    threadId: null,
    raw: null,
    metadata: { privateReply: true },
  });
  assert.equal(
    store.getMessage(chat, 'pairing')?.text,
    'Pairing reply with /setup pair [redacted]',
  );
  assert.equal(
    store.getMessage(chat, 'private-command')?.text,
    '/setup [redacted]',
  );
  const blockers = [
    'deleted',
    'pairing',
    'private-command',
    'private-reply',
    'setup-secret',
    'missing',
  ];
  for (const blocked of blockers) {
    await post('bridge-' + blocked, 'Visible reply', blocked);
  }
  store.markSetupSecret(chat, 'setup-secret');
  store.markDeleted(chat, 'deleted');
  await platform.emit(inbound('current-start', '/incognito on'));
  await platform.emit(
    inbound('read-thread', 'Read this thread', {
      replyTo: { id: 'latest' },
    }),
  );
  await gateway.idle();
  assert.ok(toolCheck);
  await toolCheck;
  assert.deepEqual(
    downloads,
    hasFfmpeg
      ? ['root-image', 'earlier-window-file', 'root-image', 'latest-file']
      : ['earlier-window-file', 'root-image', 'latest-file'],
  );

  const [request] = requests;
  if (hasFfmpeg)
    assert.deepEqual(
      request?.images?.map(({ source }) => source),
      [{ messageId: 'root', index: 0 }],
    );
  const messages = request?.context.filter(
    ({ source }) => source === 'message',
  );
  assert.deepEqual(
    messages?.map(({ message }) => message?.id),
    ['read-thread'],
  );
  const reply = messages?.[0]?.message?.replyTo;
  assert.equal(reply?.text, 'Third message');
  assert.deepEqual(reply?.sender, { id: 'member', name: 'Ada' });
  assert.deepEqual(
    reply?.replyChain?.map(({ id, text }) => [id, text]),
    [
      ['old-private', 'Earlier window text'],
      ['root', 'First message'],
      ['middle', 'Second message'],
      ['latest', 'Third message'],
    ],
  );
  assert.doesNotMatch(JSON.stringify(reply), /fileId|unrelated/i);
  const throughSeq = store.getMessage(chat, 'read-thread')!.seq;
  const recent = store.recentMessages(chat, { throughSeq });
  assert.deepEqual(
    recent.map(({ messageId }) => messageId),
    ['read-thread'],
  );
  assert.equal(recent[0]?.metadata?.replyTo?.replyChain?.length, 4);
  assert.deepEqual(
    store.historyMessages(chat, {
      terms: ['Earlier window text'],
      match: 'any',
      limit: 10,
    }),
    [],
  );
  assert.deepEqual(store.messageAlbum(chat, 'old-album', ''), []);

  toolCheck = undefined;
  await platform.emit(inbound('unquoted-turn', 'A separate turn'));
  await gateway.idle();
  assert.ok(toolCheck);
  await toolCheck;
  store.markDeleted(chat, 'middle');
  assert.deepEqual(
    store
      .recentMessages(chat, { throughSeq })[0]
      ?.metadata?.replyTo?.replyChain?.map(({ id }) => id),
    ['latest'],
  );
  for (const blocked of blockers) {
    await platform.emit(
      inbound('via-' + blocked, 'Follow only the visible portion', {
        replyTo: { id: 'bridge-' + blocked },
      }),
    );
    await gateway.idle();
    assert.deepEqual(
      requests
        .at(-1)
        ?.context.at(-1)
        ?.message?.replyTo?.replyChain?.map(({ id }) => id),
      ['bridge-' + blocked],
    );
    await platform.emit(
      inbound('to-' + blocked, 'Try a direct quote', {
        replyTo: { id: blocked, text: 'Embedded text' },
      }),
    );
    await gateway.idle();
    if (blocked === 'setup-secret') {
      assert.ok(store.isSetupSecret(chat, 'to-' + blocked));
      assert.equal(store.getMessage(chat, 'to-' + blocked), undefined);
    } else
      assert.deepEqual(
        store.getMessage(chat, 'to-' + blocked)?.metadata?.replyTo,
        { id: blocked },
      );
  }
});

test('ordinary replies cap their threads at 20 messages and 12,000 characters', async (t) => {
  const requests: AgentRequest[] = [];
  const { gateway, platform } = await fixture(
    t,
    async function* (request) {
      requests.push(request);
      yield { type: 'text.final', text: 'Ready' };
    },
    true,
    { context: { recentMessages: 1, summary: { enabled: false } } },
  );
  const post = (id: string, text: string, parent?: string) =>
    platform.emit(
      inbound(id, text, {
        chatKind: 'group',
        userId: 'member',
        ...(parent && { replyTo: { id: parent } }),
      }),
    );
  for (let i = 1; i <= 21; i++)
    await post(
      `thread-${i}`,
      `Message ${i}`,
      i > 1 ? `thread-${i - 1}` : undefined,
    );
  await platform.emit(
    inbound('count-cap', 'Look at this thread', {
      replyTo: { id: 'thread-21' },
    }),
  );
  await gateway.idle();
  assert.deepEqual(
    requests[0]?.context
      .at(-1)
      ?.message?.replyTo?.replyChain?.map(({ id }) => id),
    Array.from({ length: 20 }, (_, i) => `thread-${i + 2}`),
  );

  await post('long-parent', 'P'.repeat(7_000), 'thread-21');
  await post('long-target', 'T'.repeat(7_500), 'long-parent');
  await platform.emit(
    inbound('char-cap', 'Look at this long thread', {
      replyTo: { id: 'long-target', quote: 'Excerpt' },
    }),
  );
  await gateway.idle();
  assert.deepEqual(
    requests[1]?.context
      .at(-1)
      ?.message?.replyTo?.replyChain?.map(({ id, text, quote }) => [
        id,
        text?.length,
        quote,
      ]),
    [
      ['long-parent', 4_493, undefined],
      ['long-target', 7_500, 'Excerpt'],
    ],
  );
});

test(
  '/parallel sets and resets each chat’s limit while running tasks finish normally',
  { timeout: 5_000 },
  async (t) => {
    const messages = [
      'first',
      'second',
      'queued',
      'other-first',
      'other-queued',
    ];
    const gates = new Map(
      messages.map((id) => [id, Promise.withResolvers<void>()]),
    );
    t.after(() => {
      for (const gate of gates.values()) gate.resolve();
    });
    const started = new Map<string, AbortSignal>();
    const { gateway, platform, store } = await fixture(
      t,
      async function* (request) {
        const id = request.context.at(-1)!.content;
        started.set(id, request.signal);
        await gates.get(id)!.promise;
        yield { type: 'text.final', text: `Reply ${id}` };
      },
    );
    const other = { chatId: 'other-room' };
    let counter = 0;
    const parallel = async (args = '', overrides?: Partial<InboundMessage>) => {
      const id = `parallel-${++counter}`;
      await platform.emit(
        inbound(id, `/parallel ${args}`.trimEnd(), overrides),
      );
      const response = platform.sent.find(({ replyTo }) => replyTo === id);
      return response && renderMarkdown(response.text, new Map(), false).text;
    };
    assert.equal(await parallel(), 'Parallel task limit: 3. Running now: 0.');
    assert.equal(
      await parallel('2'),
      'Parallel task limit: 2. Running now: 0.',
    );
    assert.equal(
      await parallel('', other),
      'Parallel task limit: 3. Running now: 0.',
    );
    assert.equal(
      await parallel('1', other),
      'Parallel task limit: 1. Running now: 0.',
    );
    for (const invalid of ['0', '11', '-1', '1.5', '2 3'])
      assert.equal(await parallel(invalid), 'Usage: /parallel <1-10|default>');
    for (const id of messages)
      await platform.emit(
        inbound(id, id, id.startsWith('other-') ? other : undefined),
      );
    await until(t, () => started.size >= 3);
    assert.deepEqual([...started.keys()].toSorted(), [
      'first',
      'other-first',
      'second',
    ]);
    assert.equal(
      await parallel('1'),
      'Parallel task limit: 1. Running now: 2.',
    );
    assert.ok([...started.values()].every(({ aborted }) => !aborted));
    gates.get('first')!.resolve();
    await until(t, () =>
      store
        .listChatTasks(chat)
        .some(
          ({ sourceMessageId, status }) =>
            sourceMessageId === 'first' && status === 'sent',
        ),
    );
    // The slot is released just after the reply is recorded as sent.
    let running = await parallel();
    while (running === 'Parallel task limit: 1. Running now: 2.') {
      await delay(10, undefined, { signal: t.signal });
      running = await parallel();
    }
    assert.equal(running, 'Parallel task limit: 1. Running now: 1.');
    assert.equal(started.has('queued'), false);
    assert.equal(
      await parallel('default'),
      'Parallel task limit: 3. Running now: 2.',
    );
    assert.equal(store.getChat(chat)?.parallelLimit, null);
    await until(t, () => started.has('queued'));
    assert.equal(
      await parallel('', other),
      'Parallel task limit: 1. Running now: 1.',
    );
    assert.equal(started.has('other-queued'), false);
    gates.get('other-first')!.resolve();
    await until(t, () => started.has('other-queued'));
    for (const gate of gates.values()) gate.resolve();
    await gateway.idle();
    for (const id of messages)
      assert.equal(
        platform.sent.find(({ replyTo }) => replyTo === id)?.text,
        `Reply ${id}`,
      );
  },
);

for (const limit of [1, 2, undefined]) {
  test(
    `same-chat tasks respect the concurrency limit of ${limit ?? 3} and reply to their sources`,
    { timeout: 5_000 },
    async (t) => {
      const messages = ['first', 'second', 'third', 'fourth'];
      const gates = new Map(
        messages.map((id) => [id, Promise.withResolvers<void>()]),
      );
      t.after(() => {
        for (const gate of gates.values()) gate.resolve();
      });
      const started: string[] = [];
      const typing: AbortSignal[] = [];
      const { gateway, platform, logs, store } = await fixture(
        t,
        async function* (request) {
          const id = request.context.at(-1)!.content;
          started.push(id);
          await gates.get(id)!.promise;
          yield { type: 'text.final', text: `Reply ${id}` };
        },
      );
      if (limit) await platform.emit(inbound('limit', `/parallel ${limit}`));
      platform.platform.typing = (_address, signal) => {
        typing.push(signal);
      };
      const count = limit ?? 3;
      for (const id of messages) await platform.emit(inbound(id, id));
      await until(t, () => started.length >= count);
      assert.deepEqual(started.toSorted(), messages.slice(0, count).toSorted());
      assert.equal(typing.length, 1);
      await platform.emit(inbound('live', '/status'));
      if (count > 1)
        assert.match(
          platform.sent.at(-1)!.text,
          new RegExp(`Work: ${count} running`),
        );
      assert.match(
        platform.sent.at(-1)!.text,
        new RegExp(`${messages.length - count} queued`),
      );
      const active = store.listChatTasks(chat);
      for (const { id, sourceMessageId } of active.filter(
        ({ status }) => status === 'running',
      )) {
        store.createToolCall({
          taskId: id,
          name: `tool-${sourceMessageId}`,
          callId: null,
          startedAt: Date.now(),
          endedAt: null,
          args: null,
          result: null,
          status: null,
          approvalId: null,
        });
      }
      const overview = gateway.admin.overview(Date.now()).chats[0]!;
      assert.deepEqual(
        new Map(
          overview.activeTasks.map(({ id, currentTool }) => [id, currentTool]),
        ),
        new Map(
          active.map(({ id, sourceMessageId, status }) => [
            id,
            status === 'running' ? `tool-${sourceMessageId}` : null,
          ]),
        ),
      );

      const concurrent = logs.filter(
        ({ event }) => event === 'task.concurrent_start',
      );
      assert.deepEqual(
        concurrent.map(({ tasks }) => tasks),
        messages.slice(1, count).map((_, i) => i + 2),
      );
      assert.ok(
        concurrent.every(
          ({ adapterId, chatId, taskId }) =>
            adapterId === chat.adapterId && chatId === chat.chatId && taskId,
        ),
      );

      gates.get(messages[0]!)!.resolve();
      await until(t, () => started.length > count);
      assert.equal(started.at(-1), messages[count]);
      // Queued tasks hold the indicator, so it never restarts in between.
      assert.equal(typing.length, 1);
      assert.equal(typing[0]?.aborted, false);
      for (const gate of gates.values()) gate.resolve();
      await gateway.idle();
      assert.deepEqual(started.toSorted(), messages.toSorted());
      for (const id of messages)
        assert.equal(
          platform.sent.find(({ replyTo }) => replyTo === id)?.text,
          `Reply ${id}`,
        );
      assert.ok(typing.every(({ aborted }) => aborted));
      // A task that joins a running typing indicator, including a queued
      // task, records it as its own first feedback, so the speed report does
      // not count it as missing.
      const typingSpans = () =>
        store
          .listChatTasks(chat)
          .filter(({ sourceMessageId }) => messages.includes(sourceMessageId))
          .map(({ id }) =>
            store
              .taskTrace(id)
              .filter(({ name }) => name === 'outbound.typing'),
          );
      await until(t, () => typingSpans().every((spans) => spans.length === 1));
      assert.equal(typingSpans().length, messages.length);
      assert.equal(
        typingSpans().filter(([span]) => span?.attrs.shared === true).length,
        messages.length - 1,
      );
    },
  );
}

for (const [supportsSessionFork, firstToFinish] of [
  [true, 'first'],
  [true, 'second'],
  [false, 'second'],
] as const) {
  test(
    `preserves the session saved by the ${firstToFinish} task with ${supportsSessionFork ? 'a fork' : 'a fresh concurrent session'}`,
    { timeout: 5_000 },
    async (t) => {
      const gates = {
        first: Promise.withResolvers<void>(),
        second: Promise.withResolvers<void>(),
      };
      t.after(() => {
        gates.first.resolve();
        gates.second.resolve();
      });
      const requests = new Map<string, AgentRequest>();
      const nativeReplies = new Map<string, string[]>();
      const { gateway, platform, store } = await fixture(
        t,
        async function* (request) {
          const id = request.context.at(-1)!.content;
          requests.set(id, request);
          const sessionId = request.resumeSessionId ?? id + '-session';
          const parent = request.resumeSessionId ?? request.forkSessionId;
          const previous = parent ? (nativeReplies.get(parent) ?? []) : [];
          yield { type: 'sessionId', sessionId };
          if (id === 'first' || id === 'second') await gates[id].promise;
          const answer = `Reply ${id}`;
          nativeReplies.set(sessionId, [...previous, answer]);
          yield { type: 'usage', inputTokens: 50 };
          yield { type: 'text.final', text: answer };
        },
        true,
        {
          supportsSessionFork,
          ...(!supportsSessionFork && {
            context: { recentMessages: 1, summary: { enabled: false } },
          }),
        },
      );
      await platform.emit(inbound('seed', 'seed'));
      await gateway.idle();
      await platform.emit(inbound('first', 'first'));
      await until(t, () => requests.has('first'));
      await platform.emit(inbound('second', 'second'));
      await until(t, () => requests.has('second'));
      const main = requests.get('first')!;
      const concurrent = requests.get('second')!;
      assert.equal(main.resumeSessionId, 'seed-session');
      assert.equal(concurrent.resumeSessionId, undefined);
      assert.equal(
        concurrent.forkSessionId,
        supportsSessionFork ? 'seed-session' : undefined,
      );
      assert.equal(
        concurrent.context.some(({ content }) => content === 'first'),
        supportsSessionFork,
      );
      assert.ok(
        !concurrent.context.some(({ content }) => content === 'Reply seed'),
      );

      const winner =
        firstToFinish === 'first' ? 'seed-session' : 'second-session';
      const other = firstToFinish === 'first' ? 'second' : 'first';
      gates[firstToFinish].resolve();
      await until(t, () => {
        const session = store.getSession(chat, 'test');
        return (
          session?.sessionId === winner &&
          (firstToFinish === 'second' ||
            session.throughSeq === store.getMessage(chat, 'first')?.seq)
        );
      });
      gates[other].resolve();
      await gateway.idle();
      assert.equal(store.getSession(chat, 'test')?.sessionId, winner);

      const report = await gateway.promptReport();
      const runs =
        report.chats.find(({ chatId }) => chatId === chat.chatId)?.recentRuns ??
        [];
      const tasks = store.listChatTasks(chat);
      for (const id of ['first', 'second']) {
        const task = tasks.find(
          ({ sourceMessageId }) => sourceMessageId === id,
        );
        assert.ok(
          runs.some(
            ({ taskId, sessionScope }) => taskId === task?.id && sessionScope,
          ),
        );
      }

      await platform.emit(inbound('next', 'next'));
      await gateway.idle();
      const next = requests.get('next')!;
      assert.equal(next.resumeSessionId, winner);
      const context = next.context.map(({ content }) => content);
      assert.ok(context.includes(`Reply ${other}`));
      assert.ok(!context.includes(`Reply ${firstToFinish}`));
      if (!supportsSessionFork) {
        assert.ok(context.includes('first'));
        assert.ok(!context.includes('second'));
      }
      assert.ok(nativeReplies.get(winner)?.includes(`Reply ${firstToFinish}`));
    },
  );
}

test(
  'a reply supplement reaches its running task while another task runs',
  { timeout: 5_000 },
  async (t) => {
    const firstReady = Promise.withResolvers<void>();
    const secondReady = Promise.withResolvers<void>();
    const secondDone = Promise.withResolvers<void>();
    t.after(() => secondDone.resolve());
    const calls: string[] = [];
    const { gateway, platform, store } = await fixture(
      t,
      async function* (request, io) {
        const id = request.context.at(-1)!.content;
        calls.push(id);
        if (id === 'first') {
          const supplements = io.supplements![Symbol.asyncIterator]();
          firstReady.resolve();
          const supplement = await supplements.next();
          assert.equal(supplement.value?.text, 'extra details');
          await supplements.return?.();
        } else {
          secondReady.resolve();
          await secondDone.promise;
        }
        yield { type: 'text.final', text: `Reply ${id}` };
      },
      true,
      { acceptsSupplements: true },
    );
    await platform.emit(inbound('first', 'first'));
    await firstReady.promise;
    await platform.emit(inbound('second', 'second'));
    await secondReady.promise;
    await platform.emit(
      inbound('extra', 'extra details', { replyTo: { id: 'first' } }),
    );
    secondDone.resolve();
    await gateway.idle();
    assert.deepEqual(calls, ['first', 'second']);
    assert.equal(store.listChatTasks(chat).length, 2);
    assert.equal(
      platform.sent.find(({ replyTo }) => replyTo === 'first')?.text,
      'Reply first',
    );
  },
);

for (const side of ['scheduled', 'ask', 'btw', 'incognito'] as const) {
  test(
    `a regular task resumes the stored session alongside ${side === 'scheduled' ? 'a scheduled task' : `/${side}`}`,
    { timeout: 5_000 },
    async (t) => {
      const finish = Promise.withResolvers<void>();
      t.after(() => finish.resolve());
      const requests = new Map<string, AgentRequest>();
      const { gateway, platform, store } = await fixture(
        t,
        async function* (request) {
          const prompt = request.context.findLast(
            ({ source }) => source === 'message',
          )!.content;
          requests.set(prompt, request);
          const isSide = prompt.endsWith('side question');
          if (isSide) await finish.promise;
          yield {
            type: 'sessionId',
            sessionId: isSide ? 'side-session' : 'stored-session',
          };
          yield { type: 'text.final', text: `Reply ${prompt}` };
        },
      );
      await platform.emit(inbound('seed', 'seed'));
      await gateway.idle();
      assert.equal(store.getSession(chat, 'test')?.sessionId, 'stored-session');

      if (side === 'scheduled') {
        const at = Date.now() + 10;
        assert.ok(
          store.createSchedule(
            {
              ...chat,
              id: 'scheduled-side',
              action: { kind: 'agent', prompt: 'side question' },
              address: { chatId: chat.chatId },
              target: { chatId: chat.chatId },
              trigger: { kind: 'once', at },
              nextDueAt: at,
              status: 'active',
              timezone: 'UTC',
              missed: 'latest',
              createdBy: 'owner',
              deliveryApprovedBy: null,
              mentions: [],
            },
            Infinity,
          ),
        );
      } else await platform.emit(inbound('side', `/${side} side question`));
      await until(t, () =>
        requests.has(
          side === 'scheduled'
            ? '[Scheduled task] side question'
            : 'side question',
        ),
      );

      await platform.emit(inbound('next', 'next'));
      await until(t, () => requests.has('next'));
      assert.equal(requests.get('next')?.resumeSessionId, 'stored-session');
      assert.equal(requests.get('next')?.forkSessionId, undefined);
      finish.resolve();
      await gateway.idle();
      assert.equal(store.getSession(chat, 'test')?.sessionId, 'stored-session');
    },
  );
}

for (const target of [
  'source',
  'supplement',
  'context',
  'progress',
  'reply',
] as const) {
  test(
    `reply /stop to a task’s ${target} leaves other work running`,
    { timeout: 5_000 },
    async (t) => {
      const finish = Promise.withResolvers<void>();
      t.after(() => finish.resolve());
      const signals = new Map<string, AbortSignal>();
      const { gateway, platform, store } = await fixture(
        t,
        async function* (request) {
          const id = request.context.at(-1)!.content;
          signals.set(id, request.signal);
          if (id === 'first') {
            if (target === 'progress' || target === 'reply')
              await request.tools
                .find(
                  ({ name }) =>
                    name ===
                    (target === 'progress' ? 'send.progress' : 'send.message'),
                )!
                .run({ text: 'Working on first' });
            await delay(60_000, undefined, { signal: request.signal });
          } else await finish.promise;
          yield { type: 'text.final', text: `Reply ${id}` };
        },
        true,
        {
          acceptsSupplements: true,
          locale: target === 'context' ? 'zh-TW' : 'en',
        },
      );
      const group = { chatKind: 'group' } as const;
      if (target === 'progress') {
        platform.platform.editMessage = async () => {};
        platform.platform.deleteMessage = async () => {};
      }
      await platform.emit(inbound('limit', '/parallel 2', group));
      await platform.emit(
        inbound('first', 'first', { ...group, mentionsBot: true }),
      );
      await until(t, () => signals.has('first'));
      if (target === 'supplement' || target === 'context')
        await platform.emit(
          inbound('supplement', 'extra context', {
            ...group,
            mentionsBot: target === 'supplement',
            replyTo: { id: 'first' },
          }),
        );
      for (const id of ['second', 'queued'])
        await platform.emit(inbound(id, id, { ...group, mentionsBot: true }));
      await until(t, () => signals.has('second'));

      const stop = async (id: string, messageId: string) => {
        await platform.emit(
          inbound(id, '/stop', { ...group, replyTo: { id: messageId } }),
        );
        return platform.sent.find(({ replyTo }) => replyTo === id)?.text;
      };
      await platform.emit(
        inbound('unrelated', 'ordinary message', { ...group, userId: 'guest' }),
      );
      assert.equal(
        await stop('no-match', 'unrelated'),
        target === 'context'
          ? '找不到與這則回覆目標訊息相符的執行中或排隊任務。'
          : 'No running or queued task matches the replied-to message.',
      );
      assert.ok([...signals.values()].every(({ aborted }) => !aborted));
      assert.equal(
        await stop('stop-queued', 'queued'),
        target === 'context'
          ? '僅針對回覆的訊息停止 0 個執行中的任務，並清除 1 個排隊任務。'
          : 'Stopped 0 running tasks and cleared 1 queued task for the replied-to message only.',
      );
      assert.ok([...signals.values()].every(({ aborted }) => !aborted));
      let targetMessageId = target === 'source' ? 'first' : 'supplement';
      if (target === 'progress' || target === 'reply') {
        const botMessage = () =>
          platform.sent.find(({ text }) => text === 'Working on first');
        await until(t, () => botMessage() !== undefined);
        targetMessageId = botMessage()!.messageId;
      }
      assert.equal(
        await stop('stop-target', targetMessageId),
        target === 'context'
          ? '僅針對回覆的訊息停止 1 個執行中的任務，並清除 0 個排隊任務。'
          : 'Stopped 1 running task and cleared 0 queued tasks for the replied-to message only.',
      );
      assert.equal(signals.get('first')?.aborted, true);
      assert.equal(signals.get('second')?.aborted, false);
      finish.resolve();
      await gateway.idle();
      assert.deepEqual(
        new Map(
          store
            .listChatTasks(chat)
            .map(({ sourceMessageId, status }) => [sourceMessageId, status]),
        ),
        new Map([
          ['first', 'cancelled'],
          ['second', 'sent'],
          ['queued', 'cancelled'],
        ]),
      );
      assert.equal(
        platform.sent.find(({ replyTo }) => replyTo === 'second')?.text,
        'Reply second',
      );
    },
  );
}

test(
  'targeted /stop frees a slot while the cancelled task is still shutting down',
  { timeout: 5_000 },
  async (t) => {
    const shuttingDown = Promise.withResolvers<void>();
    const finishCleanup = Promise.withResolvers<void>();
    const finishQueued = Promise.withResolvers<void>();
    t.after(() => {
      finishCleanup.resolve();
      finishQueued.resolve();
    });
    const requests = new Map<string, AgentRequest>();
    let cleanedUp = false;
    const { gateway, platform, store } = await fixture(
      t,
      async function* (request) {
        const prompt = request.context.at(-1)!.content;
        requests.set(prompt, request);
        if (prompt === 'first') {
          try {
            await delay(60_000, undefined, { signal: request.signal });
          } finally {
            shuttingDown.resolve();
            await finishCleanup.promise;
            cleanedUp = true;
          }
        }
        if (prompt === 'queued') await finishQueued.promise;
        yield { type: 'sessionId', sessionId: 'stored-session' };
        yield { type: 'text.final', text: `Reply ${prompt}` };
      },
    );
    await platform.emit(inbound('seed', 'seed'));
    await gateway.idle();
    await platform.emit(inbound('limit', '/parallel 1'));
    await platform.emit(inbound('first', 'first'));
    await until(t, () => requests.has('first'));
    await platform.emit(inbound('queued', 'queued'));
    assert.equal(requests.has('queued'), false);
    await platform.emit(inbound('stop', '/stop', { replyTo: { id: 'first' } }));
    await shuttingDown.promise;
    await until(t, () => requests.has('queued'));
    assert.equal(cleanedUp, false);
    assert.equal(requests.get('queued')?.resumeSessionId, 'stored-session');
    await platform.emit(inbound('count', '/parallel'));
    assert.equal(
      platform.sent.at(-1)?.text,
      'Parallel task limit: 1. Running now: 1.',
    );

    finishQueued.resolve();
    finishCleanup.resolve();
    await gateway.idle();
    assert.deepEqual(
      new Map(
        store
          .listChatTasks(chat)
          .map(({ sourceMessageId, status }) => [sourceMessageId, status]),
      ),
      new Map([
        ['seed', 'sent'],
        ['first', 'cancelled'],
        ['queued', 'sent'],
      ]),
    );
  },
);

test(
  '/stop cancels all running tasks and clears the same chat queue',
  { timeout: 5_000 },
  async (t) => {
    const signals: AbortSignal[] = [];
    const { gateway, platform, store } = await fixture(
      t,
      async function* ({ signal }) {
        signals.push(signal);
        await delay(60_000, undefined, { signal });
      },
    );
    await platform.emit(inbound('limit', '/parallel 2'));
    for (const id of ['first', 'second', 'queued'])
      await platform.emit(inbound(id, id));
    await until(t, () => signals.length === 2);
    assert.equal(
      store
        .listChatTasks(chat)
        .find(({ sourceMessageId }) => sourceMessageId === 'queued')?.status,
      'queued',
    );
    await platform.emit(inbound('stop-all', '/stop'));
    await gateway.idle();
    assert.equal(signals.length, 2);
    assert.ok(signals.every(({ aborted }) => aborted));
    assert.deepEqual(
      store.listChatTasks(chat).map(({ status }) => status),
      ['cancelled', 'cancelled', 'cancelled'],
    );
    assert.equal(
      platform.sent.find(({ replyTo }) => replyTo === 'stop-all')?.text,
      'Stopped 2 running tasks. Cleared 1 queued task.',
    );
  },
);

test(
  'a requester can /stop their active agent and its exec work while other requesters’ tasks continue',
  { timeout: 5_000 },
  async (t) => {
    const started = Promise.withResolvers<void>();
    const toolEnded = Promise.withResolvers<void>();
    const stopped: string[] = [];
    let agentSignal: AbortSignal | undefined;
    const f = await fixture(
      t,
      async function* (request) {
        const prompt = request.context.at(-1)?.content;
        yield { type: 'sessionId', sessionId: 'main-session' };
        if (prompt === 'Block here') {
          agentSignal = request.signal;
          yield { type: 'text.delta', text: 'unfinished draft' };
          await request.tools
            .find(({ name }) => name === 'exec.run')!
            .run({ cmd: ['wait'] });
          assert.fail('The run should be aborted');
        }
        yield {
          type: 'text.final',
          text: prompt === 'Queue here' ? 'Queued complete' : 'Main answer',
        };
      },
      true,
      {
        plugins: [
          {
            name: 'fake-exec',
            execBackends: [
              {
                id: 'local-sandbox',
                capabilities: () => ({
                  packages: false,
                  persistent: false,
                  fork: false,
                  network: 'proxy',
                  remote: false,
                }),
                async prepare() {
                  return {
                    async exposePort() {
                      throw new Error('Unexpected exposePort');
                    },
                    async readFile() {
                      throw new Error('Unexpected readFile');
                    },
                    async stopTask(taskId) {
                      stopped.push(taskId);
                      await toolEnded.promise;
                    },
                    async writeFile() {
                      throw new Error('Unexpected writeFile');
                    },
                  };
                },
                async run(_env, { signal, taskId }) {
                  assert.ok(signal && taskId);
                  started.resolve();
                  try {
                    await delay(60_000, undefined, { signal });
                    throw new Error('Expected cancellation');
                  } finally {
                    toolEnded.resolve();
                  }
                },
                async stop() {},
                async discard() {},
              },
            ],
          },
        ],
      },
    );
    const { gateway, platform, store, trace } = f;
    await platform.emit(
      inbound('first', 'Establish session', {
        chatKind: 'group',
        mentionsBot: true,
      }),
    );
    await gateway.idle();
    await platform.emit(inbound('limit', '/parallel 1'));
    await platform.emit(
      inbound('allow', '/allowlist add', { chatKind: 'group' }),
    );
    const requester = { chatKind: 'group', userId: 'requester' } as const;
    await platform.emit(
      inbound('block', 'Block here', { ...requester, mentionsBot: true }),
    );
    await started.promise;
    await platform.emit(
      inbound('queued', 'Queue here', { chatKind: 'group', mentionsBot: true }),
    );
    await platform.emit(
      inbound('denied', '/stop', {
        chatKind: 'group',
        userId: 'member',
      }),
    );
    assert.equal(platform.sent.at(-1)?.text, 'This selection is unavailable.');
    assert.equal(agentSignal?.aborted, false);
    await platform.emit(inbound('stop', '/stop', requester));
    await gateway.idle();
    assert.equal(agentSignal?.aborted, true);
    const task = store
      .listChatTasks(chat)
      .find(({ sourceMessageId }) => sourceMessageId === 'block')!;
    assert.equal(task.status, 'cancelled');
    assert.deepEqual(stopped, [task.id]);
    assert.equal(
      (await gateway.admin.task(task.id))?.outcome?.kind,
      'cancelled',
    );
    assert.equal(
      platform.sent.some(({ replyTo }) => replyTo === 'block'),
      false,
    );
    assert.equal(
      platform.sent.find(({ replyTo }) => replyTo === 'stop')?.text,
      'Stopped 1 running task. Cleared 0 queued tasks.',
    );
    assert.equal(
      platform.sent.find(({ replyTo }) => replyTo === 'queued')?.text,
      'Queued complete',
    );
    assert.deepEqual(
      trace.recent.find(({ name }) => name === 'task.stopped')?.attrs,
      {
        taskId: task.id,
        userIdHash: createHash('sha256').update('requester').digest('hex'),
      },
    );
    await platform.emit(inbound('idle', '/stop', requester));
    assert.equal(
      platform.sent.at(-1)?.text,
      'No task is running in this chat.',
    );
  },
);

test('bot commands use the normal command permissions', async (t) => {
  const { gateway, path, platform, store, trace } = await fixture(
    t,
    async function* () {
      assert.fail('These commands must not start an agent task');
    },
  );
  const group = { chatKind: 'group' } as const;
  const member = { ...group, userId: 'member' };
  const bot = { ...member, botMessage: true };
  Object.assign(platform.platform, { botIdentity: { username: 'our_bot' } });
  await platform.emit(inbound('allow', '/allowlist add', group));

  const sent = platform.sent.length;
  await platform.emit(inbound('human-denied', '/allowlist remove', member));
  await platform.emit(inbound('bot-denied', '/allowlist remove', bot));
  assert.equal(platform.sent.length, sent);
  assert.equal(store.getChat(chat)?.allowlisted, true);
  assert.deepEqual(
    trace.recent
      .filter(({ name }) => name === 'trigger.decided')
      .map(({ attrs }) => [attrs.messageId, attrs.reason, attrs.triggered]),
    [
      ['allow', 'command', true],
      ['human-denied', 'command', true],
      ['bot-denied', 'command', true],
    ],
  );

  await platform.emit(inbound('bot-help', '/help', bot));
  assert.equal(platform.sent.at(-1)?.replyTo, 'bot-help');

  const config = join(
    dirname(path),
    'chats',
    adapterId,
    chat.chatId,
    '.config',
  );
  await mkdir(config, { recursive: true });
  await writeFile(
    join(config, 'permissions.json'),
    JSON.stringify({
      grants: [
        {
          user: `${adapterId}:${bot.userId}`,
          items: ['*'],
        },
      ],
    }),
  );
  await platform.emit(inbound('bot-parallel', '/parallel 2', bot));
  assert.equal(store.getChat(chat)?.parallelLimit, 2);
  assert.equal(platform.sent.at(-1)?.replyTo, 'bot-parallel');
  assert.equal(
    platform.sent.at(-1)?.text,
    'Parallel task limit: 2. Running now: 0.',
  );

  await platform.emit(
    inbound('foreign-parallel', '/parallel@other_bot 1', {
      ...bot,
      mentionsBot: true,
    }),
  );
  await gateway.idle();
  assert.equal(store.getChat(chat)?.parallelLimit, 2);
  assert.equal(platform.sent.at(-1)?.replyTo, 'bot-parallel');
  assert.deepEqual(store.listChatTasks(chat), []);
});

test(
  'bot requesters without a grant can /stop only their own task',
  { timeout: 5_000 },
  async (t) => {
    const started = Promise.withResolvers<AbortSignal>();
    const { gateway, platform, store } = await fixture(
      t,
      async function* (request) {
        started.resolve(request.signal);
        await delay(60_000, undefined, { signal: request.signal });
      },
    );
    const group = { chatKind: 'group' } as const;
    const bot = { ...group, botMessage: true, userId: 'other-bot' };
    await platform.emit(inbound('allow', '/allowlist add', group));
    await platform.emit(
      inbound('bot-task', 'Please help', { ...bot, mentionsBot: true }),
    );
    const signal = await started.promise;

    await platform.emit(
      inbound('denied', '/stop', {
        ...bot,
        replyTo: { id: 'bot-task' },
        userId: 'unrelated-bot',
      }),
    );
    assert.equal(platform.sent.at(-1)?.text, 'This selection is unavailable.');
    assert.equal(store.listChatTasks(chat).length, 1);
    assert.equal(signal.aborted, false);

    await platform.emit(inbound('bot-stop', '/stop', bot));
    await gateway.idle();
    assert.equal(signal.aborted, true);
    assert.equal(store.listChatTasks(chat)[0]?.status, 'cancelled');
    assert.equal(
      platform.sent.at(-1)?.text,
      'Stopped 1 running task. Cleared 0 queued tasks.',
    );
  },
);

test(
  'a scheduled task runs beside a regular task and a /stop grant stops both',
  { timeout: 5_000 },
  async (t) => {
    const signals: AbortSignal[] = [];
    const { gateway, platform, store } = await fixture(
      t,
      async function* (request) {
        signals.push(request.signal);
        await delay(60_000, undefined, { signal: request.signal });
      },
    );
    const group = { chatKind: 'group' } as const;
    await platform.emit(inbound('allow', '/allowlist add', group));
    await platform.emit(
      inbound('grant', '/operator chat add operator /stop', group),
    );
    await platform.emit(
      inbound('regular', 'Block regular task', { ...group, mentionsBot: true }),
    );
    await until(t, () => signals.length === 1);
    const at = Date.now() + 10;
    assert.ok(
      store.createSchedule(
        {
          ...chat,
          id: 'scheduled-task',
          action: { kind: 'agent', prompt: 'Run a task' },
          address: { chatId: chat.chatId },
          target: { chatId: chat.chatId },
          trigger: { kind: 'once', at },
          nextDueAt: at,
          status: 'active',
          timezone: 'UTC',
          missed: 'latest',
          createdBy: 'member',
          deliveryApprovedBy: null,
          mentions: [],
        },
        Infinity,
      ),
    );
    await until(t, () => signals.length === 2);

    await platform.emit(
      inbound('creator-stop', '/stop', { ...group, userId: 'member' }),
    );
    assert.equal(platform.sent.at(-1)?.text, 'This selection is unavailable.');
    assert.ok(signals.every(({ aborted }) => !aborted));

    await platform.emit(
      inbound('operator-stop', '/stop', { ...group, userId: 'operator' }),
    );
    await gateway.idle();
    assert.ok(signals.every(({ aborted }) => aborted));
    assert.deepEqual(
      store.listChatTasks(chat).map(({ status }) => status),
      ['cancelled', 'cancelled'],
    );
    assert.equal(
      platform.sent.at(-1)?.text,
      'Stopped 2 running tasks. Cleared 0 queued tasks.',
    );
  },
);

test(
  'the owner can /stop background memory and its source sender cannot',
  { timeout: 5_000 },
  async (t) => {
    const started = Promise.withResolvers<AbortSignal>();
    const { gateway, platform, store } = await fixture(
      t,
      async function* (request) {
        assert.equal(request.purpose, 'memory');
        started.resolve(request.signal);
        await delay(60_000, undefined, { signal: request.signal });
      },
      true,
      {
        now: () => Date.now() + 31 * 60_000,
        beforeStart(store) {
          seedMemoryMessage(store, chat, 'baseline');
          store.initializeMemoryCursor(chat);
          seedMemoryMessage(store, chat, 'memory-source', humanMemoryMetadata);
          store.setAllowlisted(chat, true);
        },
      },
    );
    const signal = await started.promise;
    const group = { chatKind: 'group' } as const;
    await platform.emit(
      inbound('member-stop', '/stop', { ...group, userId: 'alice' }),
    );
    assert.equal(platform.sent.at(-1)?.text, 'This selection is unavailable.');
    assert.equal(signal.aborted, false);

    await platform.emit(inbound('owner-stop', '/stop', group));
    await gateway.idle();
    assert.equal(signal.aborted, true);
    assert.equal(store.listChatTasks(chat)[0]?.status, 'cancelled');
    assert.equal(
      platform.sent.at(-1)?.text,
      'Stopped 1 running task. Cleared 0 queued tasks.',
    );
  },
);

test('/context shows usage and sizes for the current session in plain text', async (t) => {
  const requests: AgentRequest[] = [];
  const { gateway, platform } = await fixture(t, async function* (request) {
    requests.push(request);
    yield { type: 'sessionId', sessionId: 'private-session' };
    yield {
      type: 'usage',
      contextTokens: requests.length * 600,
      inputTokens: requests.length * 550,
      contextWindow: 100_000,
    };
    yield { type: 'text.final', text: 'Reply' };
  });
  await platform.emit(inbound('empty', '/context'));
  assert.equal(
    platform.sent.at(-1)?.text,
    'Incognito off\nThere is no active agent session in this chat.',
  );
  await platform.emit(inbound('first', 'private first prompt'));
  await gateway.idle();
  await platform.emit(inbound('second', 'private second prompt'));
  await gateway.idle();
  const member = { chatKind: 'group', userId: 'member' } as const;
  const beforeContext = platform.sent.length;
  await platform.emit(inbound('denied-context', '/context', member));
  assert.equal(platform.sent.length, beforeContext);
  await platform.emit(
    inbound('allow', '/allowlist add', { chatKind: 'group' }),
  );
  await platform.emit(
    inbound('other-first', 'Unrelated chat text', { chatId: 'other-room' }),
  );
  await gateway.idle();
  const afterOtherTurn = platform.sent.length;
  await platform.emit(
    inbound('other-context', '/context', { ...member, chatId: 'other-room' }),
  );
  assert.equal(platform.sent.length, afterOtherTurn);
  await platform.emit(inbound('context', '/context', member));
  const { context, tools } = requests[1]!;
  const format = new Intl.NumberFormat('en');
  assert.deepEqual(platform.sent.at(-1)?.text?.split('\n'), [
    'Incognito off',
    'Session: resume · 2 tasks',
    'Tokens: 1,200 context · 1,100 input · 100,000 model window',
    `Context blocks: ${context.length} · ${format.format(context.reduce((sum, block) => sum + block.content.length, 0))} chars`,
    `Tool definitions: ${tools.length} · ${format.format(tools.reduce((sum, tool) => sum + tool.description.length + JSON.stringify(tool.schema).length, 0))} description and schema chars`,
  ]);
  assert.equal(platform.sent.at(-1)?.format, undefined);
  assert.equal(requests.length, 3);
  await platform.emit(inbound('help', '/help'));
  const [help] = lineMessageParts(platform.sent.at(-1)!);
  assert.ok(help);
  assert.match(help, /^\/context · /m);
  assert.match(help, /^\/stop · /m);
  assert.match(
    help,
    /^\/parallel · Show or set how many tasks run at once in this chat$/m,
  );
  assert.match(help, /^\/new · Start a new conversation$/m);
  assert.match(help, /^\/incognito · /m);
  assert.match(help, /^\/ask · /m);
});

test('/help formats the commands available to the sender without buttons', async (t) => {
  const { platform } = await fixture(t, async function* () {}, false, {
    locale: 'zh-TW',
  });
  platform.platform.capabilities.maxInlineButtons = 13;
  const group = { chatKind: 'group' } as const;
  const member = { ...group, userId: 'member' };
  await platform.emit(inbound('denied-help', '/help', member));
  assert.equal(platform.sent.length, 0);
  await platform.emit(inbound('allow-help', '/allowlist add', group));

  const help = async (id: string, overrides?: Partial<InboundMessage>) => {
    const count = platform.sent.length;
    await platform.emit(inbound(id, '/help', overrides));
    assert.equal(platform.sent.length, count + 1);
    const response = platform.sent.at(-1)!;
    assert.equal(response.buttons, undefined);
    assert.equal(response.format, 'markdown');
    assert.match(
      response.text,
      /^(?:`\/[a-z]+` · [^\n]+\n)*`\/[a-z]+` · [^\n]+$/,
    );
    const [text] = lineMessageParts(response);
    assert.ok(text);
    return text;
  };

  const ownerHelp = await help('owner-help', group);
  assert.match(
    ownerHelp,
    /^\/allowlist · 查看允許清單狀態，或用 add、remove 加入或移出此聊天室$/m,
  );
  assert.match(
    ownerHelp,
    /^\/sandbox · 查看此聊天室的沙箱、網路模式與待核准的請求$/m,
  );
  assert.match(ownerHelp, /^\/ingress · /m);
  assert.match(
    ownerHelp,
    /^\/parallel · 查看或設定這個聊天室同時處理幾個任務$/m,
  );
  assert.match(ownerHelp, /^\/setup · /m);
  const dmHelp = await help('dm-help');
  assert.match(dmHelp, /^\/setup · /m);
  assert.match(dmHelp, /^\/operator · 管理代理操作權限$/m);
  assert.match(dmHelp, /^\/update · 檢查更新或設定自動更新/m);
  assert.equal(dmHelp.split('\n').length, 31);
  assert.match(
    dmHelp,
    /^\/runner · 列出執行器、查看某個執行器及其 SSH 金鑰，或更改它的 git 身分/m,
  );
  assert.match(dmHelp, /^\/tickets · /m);
  assert.match(dmHelp, /^\/dev · 查看或設定這個聊天室的工單開發模式/m);
  const memberHelp = await help('member-help', member);
  assert.deepEqual(
    memberHelp.split('\n').map((line) => line.split(' · ')[0]),
    [
      '/ask',
      '/btw',
      '/context',
      '/forgot',
      '/help',
      '/incognito',
      '/memory',
      '/new',
      '/review',
    ],
  );
  assert.match(
    memberHelp,
    /^\/review · 回覆我的某則回覆，找出出錯原因並提出規則修正$/m,
  );
  assert.match(memberHelp, /^\/help · 查看可用指令$/m);

  platform.platform.capabilities.inlineButtons = false;
  assert.equal(await help('text-help', member), memberHelp);

  const sent = platform.sent.length;
  await platform.emit(inbound('member-parallel', '/parallel 10', member));
  assert.equal(platform.sent.length, sent);
  await platform.emit(
    inbound('grant-parallel', '/operator chat add member /parallel', group),
  );
  await platform.emit(inbound('operator-parallel', '/parallel 10', member));
  assert.equal(
    platform.sent.at(-1)?.text,
    '同時執行任務上限：10。目前執行中：0 個。',
  );

  assert.match(
    await help('operator-help', member),
    /^\/parallel · 查看或設定這個聊天室同時處理幾個任務$/m,
  );
  assert.equal(platform.feedback.length, 0);
});

test('command pages and submenus replace the tapped message and keep its reply link', async (t) => {
  const listModels = () =>
    Array.from({ length: 23 }, (_, i) => `model-${i + 1}`);
  const { platform, store } = await fixture(t, async function* () {}, true, {
    listModels,
  });
  const updates: ChoiceUpdate[] = [];
  platform.platform.updateChoices = async (update) => {
    updates.push(update);
  };
  platform.platform.capabilities.maxInlineButtons = 13;
  const thread = { threadId: '17' };
  const topic = { ...chat, chatId: 'room_17' };
  let query = 0;
  const press = async (
    menu: Pick<OutboundMessage, 'buttons' | 'chatId' | 'threadId'> & {
      messageId: string;
    },
    label: string,
  ) => {
    const button = menu.buttons?.find((entry) => entry.label === label);
    assert.ok(button);
    await platform.emit({
      type: 'callback',
      callbackId: button.id,
      chatId: menu.chatId,
      messageId: menu.messageId,
      queryId: `query-${++query}`,
      threadId: menu.threadId,
      userId: 'owner',
    });
  };

  await platform.emit(inbound('model', '/model', thread));
  const providers = platform.sent[0]!;
  assert.deepEqual(
    providers.buttons?.map(({ label }) => label),
    ['test', 'default'],
  );
  await press(providers, 'test');
  const first = updates[0]!;
  assert.match(first.text, /Choose a model for test.*\nPage 1 of 3/);
  await press(first, 'Next');
  const second = updates[1]!;
  assert.match(second.text, /Page 2 of 3/);
  assert.equal(second.messageId, providers.messageId);
  assert.equal(second.chatId, providers.chatId);
  assert.equal(second.threadId, thread.threadId);
  await press(first, 'Next');
  assert.equal(
    platform.feedback.at(-1)?.notice,
    'This selection is unavailable.',
  );
  assert.equal(updates.length, 2);

  assert.equal(store.getChat(topic)?.model, null);
  await press(second, 'model-12');
  assert.equal(store.getChat(topic)?.model, 'model-12');
  assert.equal(platform.feedback.at(-1)?.messageId, providers.messageId);
  assert.equal(
    platform.feedback.at(-1)?.decisionText,
    'Model set to model-12.',
  );
  assert.equal(platform.sent.length, 1);

  await platform.emit(inbound('model-again', '/model', thread));
  const next = platform.sent[1]!;
  await press(next, 'test');
  const nextModels = updates[2]!;
  await platform.emit(
    inbound('typed-model', '/model test model-2', {
      ...thread,
      replyTo: { id: next.messageId },
    }),
  );
  assert.equal(store.getChat(topic)?.model, 'model-2');
  assert.equal(platform.feedback.at(-1)?.messageId, next.messageId);
  assert.equal(platform.feedback.at(-1)?.decisionText, 'Model set to model-2.');
  assert.equal(platform.sent.length, 2);
  await press(nextModels, 'model-2');
  assert.equal(
    platform.feedback.at(-1)?.notice,
    'This selection is unavailable.',
  );
});

test('a platform without menu editing sends one message for each navigation step and the final result', async (t) => {
  const { platform, store } = await fixture(t, async function* () {}, true, {
    listModels: () => Array.from({ length: 23 }, (_, i) => `model-${i + 1}`),
  });
  const adapter = platform.platform;
  adapter.capabilities.maxInlineButtons = 13;
  const acknowledge = adapter.respondToApproval!.bind(adapter);
  adapter.respondToApproval = async (feedback) => {
    await acknowledge(feedback);
    const text = feedback.decisionText || feedback.notice;
    if (text) await adapter.send({ chatId: feedback.chatId, text });
  };

  await platform.emit(inbound('model', '/model'));
  const tap = async (label: string) => {
    const previous = platform.sent.at(-1)!;
    const button = previous.buttons?.find((entry) => entry.label === label);
    assert.ok(button);
    const count = platform.sent.length;
    await platform.emit({
      type: 'callback',
      callbackId: button.id,
      chatId: previous.chatId,
      messageId: previous.messageId,
      queryId: `query-${count}`,
      userId: 'owner',
    });
    assert.equal(platform.sent.length, count + 1);
    return platform.sent.at(-1)!;
  };

  const providers = platform.sent[0]!;
  const first = await tap('test');
  assert.equal(first.replyTo, providers.messageId);
  assert.match(first.text, /Choose a model for test.*\nPage 1 of 3/);
  const second = await tap('Next');
  assert.match(second.text, /Page 2 of 3/);
  assert.equal(second.replyTo, first.messageId);
  assert.equal(second.buttons?.length, 13);
  const third = await tap('Next');
  assert.match(third.text, /Page 3 of 3/);
  assert.equal(third.replyTo, second.messageId);
  const back = await tap('Previous');
  assert.match(back.text, /Page 2 of 3/);
  assert.equal(back.replyTo, third.messageId);
  assert.equal((await tap('model-12')).text, 'Model set to model-12.');
  assert.equal(store.getChat(chat)?.model, 'model-12');
});

test('a submenu is delivered once after the fallback when message editing fails', async (t) => {
  const { platform } = await fixture(t, async function* () {});
  platform.platform.updateChoices = async () => {
    throw new Error('Cannot edit message');
  };
  await platform.emit(inbound('model', '/model'));
  const original = platform.sent[0]!;
  const send = platform.platform.send.bind(platform.platform);
  platform.platform.send = (outbound, options) => {
    assert.equal(
      platform.feedback.at(-1)?.decisionText,
      'Selected: /model test',
    );
    assert.equal(platform.feedback.at(-1)?.messageId, original.messageId);
    return send(outbound, options);
  };
  const [provider] = original.buttons!;
  await platform.emit({
    type: 'callback',
    callbackId: provider!.id,
    chatId: original.chatId,
    messageId: original.messageId,
    userId: 'owner',
  });
  assert.equal(platform.sent.length, 2);
  const submenu = platform.sent[1]!;
  assert.notEqual(submenu.messageId, original.messageId);
  assert.match(submenu.text, /Choose a model for test/);
  assert.deepEqual(
    submenu.buttons?.map(({ label }) => label),
    ['default'],
  );
});

test(
  'session commands honor the allowlist and localize usage and busy replies',
  { timeout: 5_000 },
  async (t) => {
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const { gateway, platform, store, trace } = await fixture(
      t,
      async function* () {
        started.resolve();
        await finish.promise;
        yield { type: 'sessionId', sessionId: 'active' };
        yield { type: 'text.final', text: 'reply' };
      },
      true,
      { locale: 'zh-TW' },
    );
    const member = { chatKind: 'group', userId: 'member' } as const;
    await platform.emit(inbound('denied-new', '/new Disallowed', member));
    await platform.emit(inbound('denied-private', '/incognito', member));
    await platform.emit(inbound('denied-btw', '/btw', member));
    await platform.emit(inbound('denied-ask', '/ask Disallowed', member));
    assert.equal(platform.sent.length, 0);
    assert.equal(store.listChatTasks(chat).length, 0);
    assert.equal(
      trace.recent.some(({ name }) => name === 'session.reset'),
      false,
    );

    await platform.emit(
      inbound('allow', '/allowlist add', { chatKind: 'group' }),
    );
    await platform.emit(inbound('ask-usage', '/ask', member));
    assert.deepEqual(lineMessageParts(platform.sent.at(-1)!), [
      '用法：/ask <訊息>',
    ]);
    await platform.emit(inbound('usage', '/btw', member));
    assert.deepEqual(lineMessageParts(platform.sent.at(-1)!), [
      '用法：/btw <訊息>',
    ]);
    await platform.emit(inbound('member-task', '/btw Question', member));
    try {
      await started.promise;
      await platform.emit(inbound('busy', '/new Wait', member));
      assert.equal(
        platform.sent.at(-1)?.text,
        '此聊天室還有任務未完成，請等任務結束後再使用 /new。',
      );
      await platform.emit(inbound('busy-private', '/incognito', member));
      assert.equal(
        platform.sent.at(-1)?.text,
        '無痕模式已關閉。 此聊天室還有任務未完成，請等任務結束後再使用 /incognito。',
      );
      assert.equal(store.listChatTasks(chat).length, 1);
      assert.equal(
        trace.recent.some(({ name }) => name === 'session.reset'),
        false,
      );
    } finally {
      finish.resolve();
    }
    await gateway.idle();
    assert.equal(platform.sent.at(-1)?.replyTo, 'member-task');
    await platform.emit(inbound('member-private', '/incognito', member));
    assert.match(platform.sent.at(-1)?.text ?? '', /無痕模式已開啟/);
    await platform.emit(inbound('member-reset', '/new', member));
    assert.equal(platform.sent.at(-1)?.text, '無痕模式已關閉。');
  },
);

test('localizes /compact when the selected agent has no compaction capability', async (t) => {
  const { gateway, platform } = await fixture(
    t,
    async function* () {
      assert.fail('The command must not become a normal turn');
    },
    true,
    { locale: 'zh-TW' },
  );
  await platform.emit(inbound('compact', '/compact'));
  await gateway.idle();
  assert.equal(platform.sent.at(-1)?.text, '此代理程式不支援壓縮工作階段。');
});

test(
  'owner status reads live work and session metrics without running an agent',
  { timeout: 4_000 },
  async (t) => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    t.after(() => release.resolve());
    let runs = 0;
    const { gateway, platform, store, trace } = await fixture(
      t,
      async function* () {
        runs++;
        yield { type: 'sessionId', sessionId: 'active-native' };
        if (runs === 1) {
          yield {
            type: 'usage',
            contextTokens: 32_000,
            inputTokens: 200_000,
            outputTokens: 1_100,
          };
          entered.resolve();
          await release.promise;
          yield { type: 'compaction', trigger: 'native' };
        }
        yield { type: 'text.final', text: 'done' };
      },
      true,
      {
        compact: async () => ({
          status: 'compacted',
          tokensBefore: 32_000,
          tokensAfter: 8_000,
        }),
        context: { recentMessages: 30 },
        describeQuota: () => ({
          primary: { usedPercent: 10, windowDurationMins: 300 },
        }),
        describeSession: (id) =>
          id === 'active-native' ? { serviceTier: 'fast' } : undefined,
      },
    );
    store.setWorkspaceSettings(chat, {
      agent: { model: 'workspace-model', thinking: 'high' },
    });
    const status = async (id: string) => {
      await platform.emit(inbound(id, '/status'));
      return platform.sent.at(-1)!.text;
    };

    await platform.emit(
      inbound('member', '/status', { userId: 'member', mentionsBot: true }),
    );
    assert.equal(platform.sent.length, 0);
    store.setParallelLimit(chat, 1);
    const before = await status('before');
    assert.match(before, /^Context: unknown\nQuota: 5h 90% left$/m);
    assert.doesNotMatch(before, /^Session: /m);

    await platform.emit(inbound('run', 'start work'));
    await entered.promise;
    await platform.emit(inbound('queue', 'follow up'));
    // A mention during a running task is classified before it is queued.
    await until(t, () =>
      trace.recent.some(({ name }) => name === 'task.classified'),
    );
    const live = await status('live');
    assert.match(live, /^Model: workspace-model · Effort: high · Fast: on$/m);
    assert.match(live, /^Context: 32k \/ 250k \(13%\)$/m);
    assert.match(live, /^Session: active for /m);
    assert.doesNotMatch(live, /^Last compaction: /m);
    assert.match(live, /^Work: running for .* \(running agent\) · 1 queued$/m);
    assert.equal(runs, 1);

    release.resolve();
    await gateway.idle();
    await platform.emit(inbound('compact-status', '/compact'));
    await gateway.idle();
    assert.match(
      await status('before-flush'),
      /^Last compaction: .* · 2 total$/m,
    );
    await trace.flush();
    const after = await status('after');
    assert.match(after, /^Context: 8k \/ 250k \(3%\)$/m);
    assert.match(after, /^Last compaction: .* · manual · 32k → 8k · 2 total$/m);
    assert.match(after, /^Session: active for /m);
    assert.doesNotMatch(after, /^Work: /m);
    await platform.emit(inbound('switch', '/model other'));
    const changed = await status('changed');
    assert.match(changed, /^Context: unknown$/m);
    assert.doesNotMatch(changed, /^Last compaction: /m);
    assert.doesNotMatch(changed, /^Session: /m);
    assert.equal(runs, 2);
  },
);

test('status caches agent defaults and refreshes them on hot reload', async (t) => {
  let defaults = {
    model: 'provider-model',
    effort: 'low',
    serviceTier: 'fast',
  };
  let reads = 0;
  const f = await fixture(
    t,
    async function* () {
      assert.fail('Status does not run the agent');
    },
    true,
    {
      describeDefaults() {
        reads++;
        return defaults;
      },
    },
  );
  const reloads = () =>
    f.logs.filter(({ event }) => event === 'config.reloaded').length;
  await until(t, () => reloads() > 0);
  const status = async (id: string) => {
    await f.platform.emit(inbound(id, '/status'));
    return f.platform.sent.at(-1)!.text;
  };

  const before = reads;
  assert.match(
    await status('route'),
    /^Model: first · Effort: low · Fast: on$/m,
  );
  f.store.setWorkspaceSettings(chat, { agent: { model: 'default' } });
  defaults = { model: 'new-model', effort: 'high', serviceTier: 'default' };
  assert.match(
    await status('cached'),
    /^Model: provider-model · Effort: low · Fast: on$/m,
  );
  assert.equal(reads, before);

  const loaded = reloads();
  await f.configure(true);
  await until(t, () => reloads() > loaded);
  assert.match(
    await status('refreshed'),
    /^Model: new-model · Effort: high · Fast: off$/m,
  );
  assert.equal(f.agentStarts, 1);
  assert.equal(f.agentStops, 0);
});

test(
  'owner chat settings override reloaded agent defaults and keep a capable session',
  { timeout: 5_000 },
  async (t) => {
    const requests: AgentRequest[] = [];
    const f = await fixture(
      t,
      async function* (request) {
        if (request.purpose === 'memory') return;
        requests.push(request);
        yield {
          type: 'sessionId',
          sessionId: request.resumeSessionId ?? `session-${requests.length}`,
        };
        yield { type: 'text.final', text: 'Reply' };
      },
      true,
      {
        agentSettings: (id) =>
          id === 'legacy'
            ? { thinking: ['low'] }
            : {
                thinking: ['low', 'high'],
                serviceTiers: true,
                perTurn: ['model', 'thinking', 'serviceTier'],
              },
        context: { recentMessages: 30, summary: { enabled: false } },
        describeDefaults: () => ({
          model: 'provider-model',
          effort: 'medium',
          serviceTier: 'fast',
        }),
      },
    );
    const { gateway, platform, store } = f;
    const agents = [
      {
        id: 'test',
        kind: 'fake',
        model: 'configured-model',
        thinking: 'low',
        serviceTier: 'default',
      },
      { id: 'compatible', kind: 'fake', model: 'compatible-default' },
      { id: 'legacy', kind: 'fake' },
    ];
    const configure = () => f.reconfigure(true, { agents });
    await configure();

    let id = 0;
    const say = async (text: string, userId = 'owner') => {
      await platform.emit(
        inbound(String(++id), text, { userId, mentionsBot: true }),
      );
      await gateway.idle();
      return platform.sent.at(-1)?.text;
    };
    for (const command of [
      '/model',
      '/model legacy',
      '/model legacy member-model',
      '/model member-model',
      '/model default',
      '/thinking high',
      '/fast on',
    ])
      assert.equal(await say(command, 'member'), undefined);
    assert.equal(store.getChat(chat)?.model, null);
    assert.equal(store.getChat(chat)?.thinking, null);
    assert.equal(store.getChat(chat)?.serviceTier, null);
    assert.equal(
      await say('/model'),
      'Provider: test · Model: configured-model (agent config)\nProviders: test · compatible · legacy · default',
    );
    assert.equal(await say('/thinking'), 'Effort: low (agent config)');
    assert.equal(await say('/fast'), 'Fast: off (agent config)');
    assert.match(
      (await say('/status')) ?? '',
      /^Model: configured-model · Effort: low · Fast: off$/m,
    );
    assert.equal(
      renderMarkdown((await say('/thinking minimal'))!, new Map(), false).text,
      'Usage: /thinking <low|high|default>',
    );
    assert.equal(
      renderMarkdown((await say('/fast turbo'))!, new Map(), false).text,
      'Usage: /fast <on|off|default>',
    );
    await say('first turn');
    assert.equal(requests[0]?.serviceTier, 'default');

    await say('/model chat-model');
    await say('/thinking high');
    await say('/fast on');
    assert.match(
      (await say('/model')) ?? '',
      /^Provider: test · Model: chat-model \(this chat\)$/m,
    );
    assert.equal(await say('/thinking'), 'Effort: high (this chat)');
    assert.equal(await say('/fast'), 'Fast: on (this chat)');
    assert.match(
      (await say('/status')) ?? '',
      /^Model: chat-model · Effort: high · Fast: on$/m,
    );
    await say('overridden turn');
    assert.equal(requests[1]?.model, 'chat-model');
    assert.equal(requests[1]?.thinking, 'high');
    assert.equal(requests[1]?.serviceTier, 'fast');
    assert.equal(requests[1]?.resumeSessionId, 'session-1');
    assert.equal(store.getSession(chat, 'test')?.model, 'configured-model');

    await say('/model default');
    await say('/thinking default');
    await say('/fast default');
    assert.equal(store.getChat(chat)?.model, null);
    assert.equal(store.getChat(chat)?.thinking, null);
    assert.equal(store.getChat(chat)?.serviceTier, null);
    await say('cleared turn');
    assert.equal(requests[2]?.model, 'configured-model');
    assert.equal(requests[2]?.thinking, 'low');
    assert.equal(requests[2]?.serviceTier, 'default');
    assert.equal(requests[2]?.resumeSessionId, 'session-1');

    agents[0]!.serviceTier = 'provider-tier';
    await configure();
    assert.equal(await say('/fast'), 'Fast: provider-tier (agent config)');
    await say('reloaded turn');
    assert.equal(requests[3]?.serviceTier, 'provider-tier');

    await say('/thinking high');
    await say('/fast off');
    assert.equal(
      await say('/model compatible compatible-model'),
      'Provider set to compatible.\nModel set to compatible-model.',
    );
    assert.equal(store.getChat(chat)?.thinking, 'high');
    assert.equal(store.getChat(chat)?.serviceTier, 'default');
    assert.match(
      (await say('/model')) ?? '',
      /^Provider: compatible · Model: compatible-model \(this chat\)$/m,
    );
    await say('new agent turn');
    assert.equal(requests[4]?.model, 'compatible-model');
    assert.equal(requests[4]?.serviceTier, 'default');
    assert.equal(requests[4]?.resumeSessionId, undefined);
    assert.match(
      (await say('/model legacy default')) ?? '',
      /Cleared overrides unsupported by this agent: Effort, Fast\./,
    );
    assert.equal(store.getChat(chat)?.thinking, null);
    assert.equal(store.getChat(chat)?.serviceTier, null);
    assert.equal(store.getChat(chat)?.model, null);
    assert.match(
      (await say('/model')) ?? '',
      /^Provider: legacy · Model: provider-model \(default\)$/m,
    );
    assert.equal(await say('/fast'), 'This agent does not support fast mode.');
    assert.equal(
      await say('/fast on'),
      'This agent does not support fast mode.',
    );
    assert.equal(await say('/thinking'), 'Effort: medium (default)');
    await say('legacy turn');
    assert.equal(requests[5]?.serviceTier, undefined);
    assert.equal(await say('/thinking low'), 'Effort set to low.');
    await say('new legacy session');
    assert.equal(requests[6]?.thinking, 'low');
    assert.equal(requests[6]?.resumeSessionId, undefined);

    for (const turn of ['/agent compatible', '/unknown compatible']) {
      const before = requests.length;
      assert.equal(await say(turn), 'Reply');
      assert.equal(store.getChat(chat)?.agentId, 'legacy');
      assert.equal(requests.length, before + 1);
    }
    await say('/model legacy explicit-model');
    assert.equal(store.getChat(chat)?.model, 'explicit-model');
    assert.match(
      (await say('/model default')) ?? '',
      /Provider and model overrides cleared\./,
    );
    assert.equal(store.getChat(chat)?.agentId, null);
    assert.equal(store.getChat(chat)?.model, null);
    assert.match(
      (await say('/model')) ?? '',
      /^Provider: test · Model: configured-model \(agent config\)$/m,
    );
    assert.doesNotMatch((await say('/help')) ?? '', /^`\/agent`/m);

    store.setWorkspaceSettings(chat, {
      agent: { id: 'test', model: 'workspace-model' },
    });
    await say('/model compatible default');
    assert.match(
      (await say('/model')) ?? '',
      /^Provider: compatible · Model: compatible-default \(this chat\)$/m,
    );
    await say('/model default');
    assert.match(
      (await say('/model')) ?? '',
      /^Provider: test · Model: workspace-model \(this chat\)$/m,
    );
  },
);

test('localizes current settings and command usage in Traditional Chinese', async (t) => {
  const { gateway, platform } = await fixture(
    t,
    async function* () {
      assert.fail('Commands do not run the agent');
    },
    true,
    {
      locale: 'zh-TW',
      agentSettings: () => ({
        thinking: ['minimal', 'low'],
        serviceTiers: true,
      }),
    },
  );
  let id = 0;
  const say = async (text: string) => {
    await platform.emit(inbound(String(++id), text));
    await gateway.idle();
    return platform.sent.at(-1)?.text;
  };
  assert.match(
    (await say('/model')) ?? '',
    /^供應商：test · 模型：first（agent 設定）$/m,
  );
  assert.equal(await say('/thinking'), '推理：預設（預設）');
  assert.equal(
    renderMarkdown((await say('/thinking max'))!, new Map(), false).text,
    '用法：/thinking <minimal|low|default>',
  );
  assert.equal(
    renderMarkdown((await say('/fast high'))!, new Map(), false).text,
    '用法：/fast <on|off|default>',
  );
  await say('/thinking minimal');
  await say('/fast on');
  assert.equal(await say('/thinking'), '推理：minimal（此聊天室）');
  assert.equal(await say('/fast'), '快速：開（此聊天室）');
  assert.match(
    (await say('/status')) ?? '',
    /^模型：first · 推理：minimal · 快速：開$/m,
  );
});

async function sandboxFixture(
  t: TestContext,
  capabilities: Partial<SandboxCapabilities> = {},
  locale: Config['locale'] = 'en',
  deniedHosts: readonly string[] = [],
  settings: {
    beforePrepare?(): Promise<void>;
    buildImage?(spec: SandboxImageSpec, socketPath: string): Promise<void>;
    mode?: SandboxNetworkMode;
    probeProxy?(socketPath: string): Promise<void>;
    review?: {
      config?: NonNullable<Config['approvals']>['review'];
      run: AgentConnector['run'];
    };
  } = {},
) {
  const { mode, review } = settings;
  const preparations: SandboxSpec[] = [];
  const builds: SandboxImageSpec[] = [];
  const packageErrors: string[] = [];
  const runs: SandboxRun[] = [];
  const results: unknown[] = [];
  const descriptions: string[] = [];
  const replies: string[] = [];
  const cmd = ['fetch', 'arg with spaces', 'quote"and\nnewline'];
  const reason = 'Download the requested file';
  const f = await fixture(
    t,
    async function* (request, io) {
      if (request.purpose === 'approval-review') {
        assert.ok(review);
        yield* review.run(request, io);
        return;
      }
      const prompt = request.context.at(-1)?.content;
      if (typeof prompt === 'string' && prompt.startsWith('Install request ')) {
        const tool = request.tools.find(({ name }) => name === 'exec.request')!;
        const packages: unknown = JSON.parse(
          prompt.slice('Install request '.length),
        );
        try {
          results.push(await tool.run({ cmd, reason, packages }));
        } catch (error) {
          packageErrors.push((error as Error).message);
        }
      } else if (
        typeof prompt === 'string' &&
        prompt.startsWith('Network request')
      ) {
        const tool = request.tools.find(({ name }) => name === 'exec.request')!;
        descriptions.push(tool.description);
        const domains = prompt
          .slice('Network request'.length)
          .trim()
          .split(',')
          .filter(Boolean);
        if (prompt === 'Network request validation') {
          await assert.rejects(
            tool.run({ cmd, reason }),
            /Supply 1–20 domains/,
          );
          await assert.rejects(
            tool.run({
              cmd,
              reason: 'x'.repeat(301),
              domains: ['example.com'],
            }),
            /Invalid tool arguments/,
          );
          for (const domains of [[], Array(21).fill('example.com')])
            await assert.rejects(
              tool.run({ cmd, reason, domains }),
              /Invalid tool arguments/,
            );
          for (const domain of [
            '127.0.0.1',
            '[::1]',
            '0x7f.1',
            '93.184.216.34',
            'example.com:443',
            'https://example.com',
            'example.com/path',
            'example.com?test',
            'example.com@host.test',
            '*',
            '*.com',
            'localhost',
          ])
            await assert.rejects(
              tool.run({ cmd, reason, domains: [domain] }),
              /Expected a hostname or a domain wildcard/,
            );
        } else if (capabilities.network === 'none') {
          await assert.rejects(
            tool.run({ cmd, reason, domains: ['example.com'] }),
            /does not support an egress proxy/,
          );
        } else if (prompt === 'Network request omit-domains') {
          results.push(await tool.run({ cmd, reason }));
        } else {
          results.push(
            await tool.run({
              cmd,
              reason,
              domains: domains.length ? domains : ['example.com'],
              timeoutMs: 1_234,
            }),
          );
        }
      } else if (prompt === 'Offline command') {
        const tool = request.tools.find(({ name }) => name === 'exec.run')!;
        assert.match(tool.description, /without network access.*exec\.request/);
        await tool.run({ cmd });
      } else if (prompt) {
        replies.push(prompt);
      }
      yield { type: 'text.final', text: 'Done' };
    },
    true,
    {
      approvals: review?.config && { review: review.config },
      exec: mode && { kind: ['local-sandbox'], network: { mode } },
      locale,
      reviewerModel: () => 'test-reviewer',
      plugins: [
        {
          name: 'fake-exec',
          execBackends: [
            {
              id: 'local-sandbox',
              capabilities: () => ({
                packages: false,
                persistent: false,
                fork: false,
                network: 'proxy',
                remote: false,
                ...capabilities,
              }),
              async buildImage(spec, { socketPath }) {
                builds.push(spec);
                await settings.buildImage?.(spec, socketPath);
                return JSON.stringify(spec);
              },
              async prepare(spec, signal) {
                signal.throwIfAborted();
                await settings.beforePrepare?.();
                preparations.push(spec);
                return {
                  async exposePort() {
                    assert.fail('Unexpected exposePort');
                  },
                  async readFile() {
                    return new Uint8Array();
                  },
                  async writeFile() {},
                };
              },
              async run(_env, options) {
                runs.push(options);
                if (options.network.mode === 'proxy') {
                  await settings.probeProxy?.(options.network.socketPath);
                  for (const host of deniedHosts) {
                    const socket = createConnection(options.network.socketPath);
                    socket.write(
                      `GET http://${host}/ HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`,
                    );
                    assert.match(
                      await streamText(socket),
                      /^HTTP\/1\.1 403 Forbidden/,
                    );
                  }
                }
                return { exitCode: 0, stdout: 'Fetched', stderr: '' };
              },
              async stop() {},
              async discard() {},
              async sync() {},
            },
          ],
        },
      ],
    },
  );
  const request = (
    id: string,
    domains = '',
    overrides?: Partial<InboundMessage>,
  ) =>
    f.platform.emit(
      inbound(id, `Network request ${domains}`.trim(), overrides),
    );
  const openCard = async (send: () => Promise<unknown>) => {
    const lastCard = f.platform.sent.findLast(({ approval }) => approval);
    await send();
    await until(
      t,
      () => f.platform.sent.findLast(({ approval }) => approval) !== lastCard,
    );
    const card = f.platform.sent.findLast(({ approval }) => approval)!;
    await until(
      t,
      () =>
        f.store.findApprovalByPrompt(
          { adapterId, chatId: card.chatId },
          card.messageId,
        ) !== undefined,
    );
    return card;
  };
  const open = (
    id: string,
    overrides?: Partial<InboundMessage>,
    domains?: string,
  ) => openCard(() => request(id, domains, overrides));
  const install = (
    id: string,
    packages: object,
    overrides?: Partial<InboundMessage>,
  ) =>
    f.platform.emit(
      inbound(id, 'Install request ' + JSON.stringify(packages), overrides),
    );
  const openInstall = (
    id: string,
    packages: object,
    overrides?: Partial<InboundMessage>,
  ) => openCard(() => install(id, packages, overrides));
  const press = (
    card: Awaited<ReturnType<typeof open>>,
    userId: string,
    index = 0,
    chatId = card.chatId,
  ) =>
    f.platform.emit({
      type: 'callback',
      chatId,
      userId,
      callbackId: card.buttons![index]!.id,
      messageId: card.messageId,
      queryId: 'sandbox-press',
    });
  return {
    ...f,
    cmd,
    descriptions,
    reason,
    preparations,
    builds,
    packageErrors,
    install,
    openInstall,
    results,
    runs,
    replies,
    open,
    press,
    request,
  };
}

test('package names reject options, URLs, shell syntax, and unsupported pip selectors', () => {
  assert.deepEqual(
    requestedPackages({
      apt: ['libstdc++6', 'foo.bar', 'p7zip-full'],
      pip: ['Rich_Ext==1.2.3', 'requests', 'Example==1!2.0rc1+cpu'],
    }),
    {
      apt: ['foo.bar', 'libstdc++6', 'p7zip-full'],
      pip: ['example==1!2.0rc1+cpu', 'requests', 'rich-ext==1.2.3'],
    },
  );
  for (const apt of ['--help', 'git;sh', 'curl=1', 'Apt', 'git\n', '../curl'])
    assert.throws(() => requestedPackages({ apt: [apt] }));
  for (const pip of [
    '-rrequirements',
    'foo[extra]',
    'foo>=1',
    'foo==banana',
    'foo;python_version',
    'foo @ https://example.com',
    'foo==1.*',
  ])
    assert.throws(() => requestedPackages({ pip: [pip] }));
  assert.throws(() => requestedPackages({ apt: Array(21).fill('git') }));
  assert.throws(() => requestedPackages({ pip: ['foo==1', 'FOO==2'] }));
});

test('sandbox capability and role determine package choices', () => {
  const capabilities: SandboxCapabilities = {
    fork: false,
    network: 'none',
    packages: true,
    persistent: true,
    remote: false,
  };
  const review = {
    backendId: 'podman',
    capabilities,
    newDomains: [],
    packageApproval: true,
    args: { cmd: ['true'], reason: 'Install', packages: { apt: ['git'] } },
  };
  assert.deepEqual(sandboxApprovalOptions(review), [
    'once',
    'chat',
    'all',
    'deny',
  ]);
  assert.deepEqual(sandboxApprovalOptions(review, false), [
    'once',
    'chat',
    'deny',
  ]);
  assert.deepEqual(
    sandboxApprovalOptions({
      ...review,
      capabilities: { ...capabilities, packages: false },
    }),
    ['once', 'deny'],
  );
  assert.deepEqual(
    sandboxApprovalOptions(
      { ...review, capabilities: { ...capabilities, remote: true } },
      false,
    ),
    [],
  );
});

test(
  'sandbox persists this-chat packages, isolates this-time installs, and keeps manifests on build failure',
  { timeout: 10_000 },
  async (t) => {
    let fail = false;
    const f = await sandboxFixture(
      t,
      { packages: true, persistent: true },
      'en',
      [],
      {
        mode: 'strict',
        async buildImage(_spec, socketPath) {
          const socket = createConnection(socketPath);
          socket.write(
            'GET http://example.com/ HTTP/1.1\r\nHost: example.com\r\nConnection: close\r\n\r\n',
          );
          assert.match(await streamText(socket), /^HTTP\/1\.1 403 Forbidden/);
          if (fail) throw new Error('final build log line');
        },
      },
    );
    await f.platform.emit(inbound('allow-package', '/allowlist add'));
    await f.platform.emit(
      inbound('grant-package', '/operator chat add helper sandbox'),
    );
    const card = await f.openInstall('once-package', { pip: ['rich==14.2.0'] });
    assert.match(card.text, /Requested packages: pip rich==14.2.0/);
    assert.deepEqual(
      card.buttons?.map(({ label }) => label),
      ['This time only', 'This chat', 'All chats (owner only)', 'Deny'],
    );
    await f.press(card, 'helper', 2);
    assert.equal(
      f.store.findApprovalByPrompt(chat, card.messageId)?.status,
      'pending',
    );
    await f.press(card, 'helper', 0);
    await f.gateway.idle();
    assert.equal(f.runs[0]?.ephemeral, true);
    assert.equal(f.runs[0]?.network.mode, 'none');
    assert.deepEqual(f.builds[0]?.temporary, {
      apt: [],
      pip: ['rich==14.2.0'],
    });

    const local = await f.openInstall('local-package', {
      pip: ['rich==14.2.0'],
    });
    await f.press(local, 'helper', 1);
    await f.gateway.idle();
    assert.equal(f.runs[1]?.ephemeral, false);
    assert.deepEqual(f.builds[1]?.chat, { apt: [], pip: ['rich==14.2.0'] });
    await f.install('standing-package', { pip: ['rich'] });
    await f.gateway.idle();
    assert.equal(f.runs.length, 3);

    const failed = await f.openInstall('failed-package', { apt: ['htop'] });
    fail = true;
    await f.press(failed, 'owner', 1);
    await f.gateway.idle();
    assert.match(
      JSON.stringify(f.results.at(-1)),
      /build failed.*final build log line/,
    );
    assert.equal(f.runs.length, 3);
    await f.platform.emit(
      inbound('report-packages', '/sandbox', { userId: 'helper' }),
    );
    const report = f.platform.sent.at(-1)!.text;
    assert.match(report, /Chat manifest \(failed\): pip rich==14.2.0/);
    assert.match(report, /Idle timeout: 10 min/);
    assert.doesNotMatch(report, /htop/);
    fail = false;
    await f.platform.emit(
      inbound('remove-package', '/sandbox remove pip rich', {
        userId: 'helper',
      }),
    );
    assert.match(f.platform.sent.at(-1)!.text, /manifest was updated/);
    const denied = await f.openInstall('removed-package', { pip: ['rich'] });
    await f.platform.emit(
      inbound('deny-package', 'no: Use standard output.', {
        userId: 'helper',
        repliesToBot: true,
        replyTo: { id: denied.messageId },
      }),
    );
    await f.gateway.idle();
    assert.match(JSON.stringify(f.results.at(-1)), /Use standard output/);
  },
);

test(
  'package requests use reviewer only in auto-approve mode and all-chats approval updates the base',
  { timeout: 10_000 },
  async (t) => {
    let reviews = 0;
    const settings = {
      review: {
        async *run() {
          reviews++;
          yield {
            type: 'text.final' as const,
            text: '{"verdict":"approve","reason":"Approved once."}',
          };
        },
      },
    };
    const open = await sandboxFixture(t, { packages: true }, 'zh-TW', [], {
      ...settings,
      mode: 'open',
    });
    const card = await open.openInstall('base-package', { apt: ['htop'] });
    assert.match(card.text, /請求的套件：apt htop/);
    await open.press(card, 'owner', 2);
    await open.gateway.idle();
    assert.ok(open.builds[0]?.base.apt.includes('htop'));
    assert.deepEqual(open.builds[0]?.chat, { apt: [], pip: [] });
    await open.install(
      'another-chat',
      { apt: ['htop'] },
      { chatId: 'elsewhere' },
    );
    await open.gateway.idle();
    assert.equal(open.runs.length, 2);
    assert.equal(reviews, 0);

    const auto = await sandboxFixture(t, { packages: true }, 'en', [], {
      ...settings,
      mode: 'auto-approve',
    });
    await auto.install('reviewed-package', { apt: ['htop'] });
    await auto.gateway.idle();
    assert.equal(reviews, 1);
    assert.equal(auto.runs[0]?.ephemeral, true);
    assert.deepEqual(auto.builds[0]?.temporary, { apt: ['htop'], pip: [] });
    assert.equal(
      auto.platform.sent.filter(({ approval }) => approval).length,
      0,
    );
  },
);

test('bubblewrap refuses package installs with a localized result', async (t) => {
  const f = await sandboxFixture(t, {}, 'zh-TW');
  await f.install('unsupported', { apt: ['curl'] });
  await f.gateway.idle();
  assert.match(f.packageErrors[0] ?? '', /不支援安裝套件/);
  assert.equal(f.platform.sent.filter(({ approval }) => approval).length, 0);
});

test('strict network mode refuses immediately and leaves offline execution available', async (t) => {
  const f = await sandboxFixture(t, {}, 'en', [], { mode: 'strict' });
  await f.request('network', 'omit-domains');
  await f.gateway.idle();
  assert.equal(f.preparations.length, 0);
  assert.equal(
    f.platform.sent.some(({ approval }) => approval),
    false,
  );
  assert.match(
    f.descriptions[0]!,
    /Network mode: strict.*Network is disabled for this chat/,
  );
  assert.deepEqual(f.results, [
    {
      denied: true,
      mode: 'strict',
      message: 'Network is disabled for this chat.',
    },
  ]);
  assert.ok(
    f.logs.some(
      ({ event, mode, outcome }) =>
        event === 'exec.request' && mode === 'strict' && outcome === 'disabled',
    ),
  );
  await f.platform.emit(inbound('offline', 'Offline command'));
  await f.gateway.idle();
  assert.deepEqual(
    f.runs.map(({ network }) => network.mode),
    ['none'],
  );
});

test(
  'open network mode uses the guarded proxy without domains or a card',
  { timeout: 5_000 },
  async (t) => {
    const upstream = createServer((_request, response) =>
      response.end('public response'),
    );
    upstream.listen(0, '127.0.0.1');
    t.after(() => void upstream.close());
    await once(upstream, 'listening');
    const address = upstream.address();
    assert.ok(address && typeof address !== 'string');
    const publicIp = '93.184.216.34';
    const connect = t.mock.method(
      net,
      'connect',
      (options: net.NetConnectOpts) => {
        assert.deepEqual('host' in options && options.host, publicIp);
        return new net.Socket().connect({
          host: '127.0.0.1',
          port: address.port,
        });
      },
    );
    syncBuiltinESMExports();
    t.after(() => {
      connect.mock.restore();
      syncBuiltinESMExports();
    });

    const f = await sandboxFixture(
      t,
      {},
      'en',
      ['127.0.0.1', '10.0.0.1', '169.254.1.1'],
      {
        mode: 'open',
        async probeProxy(socketPath) {
          const socket = createConnection(socketPath);
          socket.write(
            `GET http://${publicIp}/ HTTP/1.1\r\nHost: ${publicIp}\r\nConnection: close\r\n\r\n`,
          );
          assert.match(
            await streamText(socket),
            /^HTTP\/1\.1 200 OK[\s\S]+public response/,
          );
        },
      },
    );
    await f.request('network', 'omit-domains');
    await f.gateway.idle();
    assert.equal(
      f.platform.sent.some(({ approval }) => approval),
      false,
    );
    assert.match(
      f.descriptions[0]!,
      /Network mode: open.*Domains are optional/,
    );
    assert.equal(f.runs[0]?.network.mode, 'proxy');
    assert.deepEqual(f.results, [
      {
        exitCode: 0,
        stdout: 'Fetched',
        stderr: '',
        mode: 'open',
        message:
          'The proxy blocked access to 127.0.0.1, 10.0.0.1, 169.254.1.1.',
      },
    ]);
    assert.equal(connect.mock.callCount(), 1);
    assert.ok(
      f.logs.some(
        ({ event, mode, outcome }) =>
          event === 'exec.request' && mode === 'open' && outcome === 'open',
      ),
    );
  },
);

test('sandbox network overrides take precedence and owners or sandbox operators set them per chat', async (t) => {
  const f = await sandboxFixture(t, {}, 'zh-TW');
  let id = 0;
  const say = async (text: string, overrides?: Partial<InboundMessage>) => {
    await f.platform.emit(inbound(`command-${++id}`, text, overrides));
    return f.platform.sent.at(-1)!.text;
  };
  assert.equal(
    await say('/sandbox network'),
    '網路模式：allowlist（內建預設）',
  );
  await f.reconfigure(true, {
    exec: { kind: ['local-sandbox'], network: { mode: 'open' } },
  });
  assert.equal(await say('/sandbox network'), '網路模式：open（工作區預設）');
  assert.equal(
    await say('/sandbox network strict'),
    '網路模式：strict（此聊天室）',
  );
  assert.match(await say('/sandbox'), /網路模式：strict（此聊天室）/);
  assert.equal(
    await say('/sandbox network', { chatId: 'other' }),
    '網路模式：open（工作區預設）',
  );
  assert.equal(
    await say('/sandbox network open', { userId: 'helper' }),
    '這個選項需要擁有者核准。',
  );
  await say('/operator chat add helper sandbox');
  assert.equal(
    await say('/sandbox network auto-approve', { userId: 'helper' }),
    '網路模式：auto-approve（此聊天室）',
  );
  assert.equal(
    await say('/sandbox network', { chatId: 'other' }),
    '網路模式：open（工作區預設）',
  );
  assert.equal(
    await say('/sandbox network default', { userId: 'helper' }),
    '網路模式：open（工作區預設）',
  );
  assert.equal(
    await say('/sandbox network strict', { userId: 'helper', chatId: 'other' }),
    '這個選項需要擁有者核准。',
  );
});

test(
  'bot operators approve and deny sandbox cards like people',
  { timeout: 5_000 },
  async (t) => {
    const f = await sandboxFixture(t);
    await f.platform.emit(
      inbound('grant-bot', '/operator chat add helper-bot sandbox'),
    );
    const answer = async (id: string, text: string) => {
      const card = await f.open(id);
      await f.platform.emit(
        inbound(`${id}-answer`, text, {
          userId: 'helper-bot',
          botMessage: true,
          repliesToBot: true,
          replyTo: { id: card.messageId },
        }),
      );
      await f.gateway.idle();
    };
    await answer('bot-approve', 'once');
    assert.equal(f.runs.length, 1);
    await answer('bot-deny', 'no: not needed');
    assert.equal(f.runs.length, 1);
    assert.match(JSON.stringify(f.results.at(-1)), /not needed/);
  },
);

for (const setting of ['chat', 'global'] as const) {
  test(
    `a ${setting} network mode change makes a pending sandbox card stale`,
    { timeout: 5_000 },
    async (t) => {
      const f = await sandboxFixture(t);
      const card = await f.open('network');
      if (setting === 'chat') {
        await f.platform.emit(
          inbound('change-mode', '/sandbox network strict'),
        );
      } else {
        await f.reconfigure(true, {
          exec: { kind: ['local-sandbox'], network: { mode: 'strict' } },
        });
      }
      assert.equal(
        f.store.findApprovalByPrompt(chat, card.messageId)?.status,
        'cancelled',
      );
      assert.ok(
        f.platform.feedback.some(
          ({ messageId, decisionText }) =>
            messageId === card.messageId &&
            decisionText ===
              'The sandbox network mode changed. This request is stale.',
        ),
      );
      await f.gateway.idle();
      await f.platform.emit(
        inbound('restore-mode', '/sandbox network allowlist'),
      );
      await f.press(card, 'owner', 1);
      await f.gateway.idle();
      assert.deepEqual(f.results, [
        {
          denied: true,
          mode: 'strict',
          message: 'The sandbox network mode changed. This request is stale.',
        },
      ]);
      assert.equal(f.runs.length, 0);
      const next = await f.open('new-request');
      await f.press(next, 'owner', 3);
    },
  );
}

test(
  'sandbox network mode is rechecked after preparing the backend',
  { timeout: 5_000 },
  async (t) => {
    const preparing = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<void>();
    t.after(() => ready.resolve());
    const f = await sandboxFixture(t, {}, 'en', [], {
      mode: 'open',
      beforePrepare() {
        preparing.resolve();
        return ready.promise;
      },
    });
    await f.request('network', 'omit-domains');
    await preparing.promise;
    await f.platform.emit(inbound('change-mode', '/sandbox network strict'));
    ready.resolve();
    await f.gateway.idle();
    assert.deepEqual(f.results, [
      {
        denied: true,
        mode: 'strict',
        message: 'The sandbox network mode changed. This request is stale.',
      },
    ]);
    assert.equal(f.runs.length, 0);
  },
);

test('automatic sandbox approval authorizes one run and keeps the reviewer session separate', async (t) => {
  const reviews: AgentRequest[] = [];
  const f = await sandboxFixture(t, {}, 'en', [], {
    mode: 'auto-approve',
    review: {
      async *run(request, io) {
        reviews.push(request);
        assert.equal(
          await io.requestApproval({
            action: 'exec.request',
            resource: { type: 'chat', ...chat },
          }),
          false,
        );
        yield { type: 'sessionId', sessionId: 'reviewer-session' };
        yield {
          type: 'text.final',
          text: JSON.stringify({
            verdict: 'approve',
            reason: 'The run is scoped.',
          }),
        };
      },
    },
  });

  for (const id of ['first', 'second']) {
    await f.request(id, 'example.com');
    await f.gateway.idle();
  }
  assert.equal(reviews.length, 2);
  for (const request of reviews) {
    assert.equal(request.model, 'test-reviewer');
    assert.equal(request.ephemeral, true);
    assert.equal(request.resumeSessionId, undefined);
    assert.equal(request.forkSessionId, undefined);
    assert.equal(request.toolsDisabled, true);
    assert.deepEqual(request.tools, []);
    assert.deepEqual(request.sandbox?.writable, []);
    const data = JSON.parse(request.context[1]!.content.split('\n')[1]!);
    assert.deepEqual(data.args, {
      argv: f.cmd,
      domains: ['example.com'],
      reason: f.reason,
      timeoutMs: 1_234,
    });
    assert.equal(data.message, 'Network request example.com');
    assert.deepEqual(data.chat, chat);
    assert.match(data.description, /Requested domains: example\.com/);
  }
  assert.equal(
    f.platform.sent.some(({ approval }) => approval),
    false,
  );
  assert.deepEqual(f.store.listPendingApprovals(chat), []);
  assert.equal(f.store.getSession(chat, 'test'), undefined);
  assert.equal(f.runs.length, 2);
  assert.deepEqual(
    f.results,
    Array.from({ length: 2 }, () => ({
      exitCode: 0,
      mode: 'auto-approve',
      stdout: 'Fetched',
      stderr: '',
      review: { verdict: 'approve', reason: 'The run is scoped.' },
    })),
  );
  const events = f.logs.filter(({ event }) => event === 'approval.review');
  assert.equal(events.length, 2);
  for (const event of events) {
    assert.equal(event.kind, 'exec.request');
    assert.equal(event.chatId, chat.chatId);
    assert.equal(event.adapterId, chat.adapterId);
    assert.equal(event.mode, 'auto-approve');
    assert.equal(event.verdict, 'approve');
    assert.equal(event.model, 'test-reviewer');
    assert.ok(event.reason);
    assert.ok(event.durationMs! >= 0);
  }
});

for (const scenario of ['escalate', 'malformed', 'error', 'timeout'] as const) {
  test(
    `sandbox review ${scenario} falls back to the localized approval card`,
    { timeout: 5_000 },
    async (t) => {
      const late = Promise.withResolvers<void>();
      t.after(() => late.resolve());
      const unknownSecret = 'private value from the triggering message';
      const reasons = {
        escalate: '這個指令需要確認。',
        malformed: '自動審核的回覆格式無效。',
        error: '無法完成自動審核。',
        timeout: '自動審核已逾時。',
      };
      let reviewSignal: AbortSignal | undefined;
      const f = await sandboxFixture(t, {}, 'zh-TW', [], {
        mode: 'auto-approve',
        review: {
          config: {
            model: 'review-override',
            timeoutMs: scenario === 'timeout' ? 20 : 30_000,
          },
          async *run({ signal }) {
            reviewSignal = signal;
            if (scenario === 'error') throw new Error(unknownSecret);
            if (scenario === 'timeout') await late.promise;
            yield {
              type: 'text.final',
              text:
                scenario === 'malformed'
                  ? unknownSecret
                  : JSON.stringify({
                      verdict: scenario === 'timeout' ? 'approve' : 'escalate',
                      reason: reasons.escalate,
                    }),
            };
          },
        },
      });
      const card = await f.open('network');
      assert.ok(card.text.includes('自動審核：' + reasons[scenario]));
      assert.ok(card.text.endsWith(JSON.stringify(f.cmd)));
      assert.equal(f.runs.length, 0);
      if (scenario === 'timeout') {
        assert.equal(reviewSignal?.aborted, true);
        late.resolve();
      }
      await f.press(card, 'owner', scenario === 'escalate' ? 0 : 3);
      await f.gateway.idle();
      assert.equal(f.runs.length, scenario === 'escalate' ? 1 : 0);
      assert.deepEqual((f.results[0] as { review: unknown }).review, {
        verdict: 'escalate',
        reason: reasons[scenario],
      });
      const events = f.logs.filter(({ event }) => event === 'approval.review');
      assert.equal(events.length, 1);
      assert.equal(events[0]?.model, 'review-override');
      assert.equal(events[0]?.verdict, 'escalate');
      // A failed review logs the full error after redaction, stack included.
      if (scenario !== 'error' && scenario !== 'timeout')
        assert.equal(events[0]?.error, undefined);
      else
        assert.match(
          events[0]?.error ?? '',
          scenario === 'error'
            ? /^Error: private value from the triggering message\n {4}at /u
            : /^TimeoutError: The operation was aborted due to timeout\n {4}at /u,
        );
      // A reviewer error is recorded in full (configured secrets are still
      // redacted); the model's own reply never reaches the log.
      if (scenario !== 'error')
        assert.equal(JSON.stringify(events).includes(unknownSecret), false);
    },
  );
}

test(
  'sandbox requests skip disabled review and review requests outside standing grants',
  { timeout: 5_000 },
  async (t) => {
    for (const mode of [undefined, 'allowlist', 'auto-approve'] as const) {
      let reviews = 0;
      const f = await sandboxFixture(t, {}, 'en', [], {
        mode,
        review: {
          config: { model: 'review-configured' },
          async *run() {
            reviews++;
            yield {
              type: 'text.final',
              text: '{"verdict":"escalate","reason":"Ask the owner."}',
            };
          },
        },
      });
      const reviewsPerUncovered = mode === 'auto-approve' ? 1 : 0;
      const card = await f.open('grant');
      await f.press(card, 'owner', 1);
      await f.gateway.idle();
      assert.equal(reviews, reviewsPerUncovered);
      const covered = 'api.example.com';
      await f.request('covered', 'example.com');
      await f.gateway.idle();
      assert.equal(reviews, reviewsPerUncovered);
      assert.equal(f.runs.length, 2);
      assert.equal(
        f.platform.sent.filter(({ approval }) => approval).length,
        1,
      );
      const next = await f.open('uncovered', undefined, covered);
      await f.press(next, 'owner', 3);
      await f.gateway.idle();
      assert.equal(reviews, reviewsPerUncovered * 2);
    }
  },
);

test(
  'sandbox requests show exact argv and are scoped to one run in the chat sandbox',
  { timeout: 5_000 },
  async (t) => {
    const f = await sandboxFixture(t);
    await f.platform.emit(inbound('offline', 'Offline command'));
    await f.gateway.idle();
    const card = await f.open('network');
    assert.equal(f.runs.length, 1);
    assert.ok(card.text.startsWith('Run this command with network access?'));
    assert.ok(card.text.endsWith(JSON.stringify(f.cmd)));
    assert.ok(card.text.includes(f.reason));
    assert.deepEqual(
      card.buttons?.map(({ label }) => label),
      ['This time only', 'This chat', 'All chats', 'Deny'],
    );
    assert.match(card.text, /Requested domains: example\.com/);
    assert.match(card.text, /Domains without standing approval: example\.com/);

    await f.platform.emit(
      inbound('list-other', '/sandbox', { chatId: 'elsewhere' }),
    );
    assert.match(
      f.platform.sent.at(-1)!.text,
      /No pending requests in this chat/,
    );
    await f.platform.emit(inbound('list', '/sandbox'));
    const report = f.platform.sent.at(-1)!.text;
    assert.match(report, /Sandbox backend: local-sandbox/);
    assert.match(
      report,
      /Packages: no\nPersistent: no\nFork: no\nNetwork: per-run domain proxy\nRemote: no\nCost: none/,
    );
    assert.ok(report.includes(JSON.stringify(f.cmd)));
    assert.ok(report.includes(f.reason));
    assert.match(report, /Requested by: owner\nAge: \d+ s/);

    await f.press(card, 'owner', 0, 'elsewhere');
    assert.equal(
      f.store.findApprovalByPrompt(chat, card.messageId)?.status,
      'pending',
    );
    await f.press(card, 'owner');
    await f.press(card, 'owner');
    await f.gateway.idle();
    assert.equal(f.preparations.length, 1);
    assert.deepEqual(f.preparations[0]!.writable, [f.preparations[0]!.workdir]);
    assert.ok(
      f.preparations[0]!.denyRead.includes(
        join(f.preparations[0]!.workdir, '.env'),
      ),
    );
    assert.deepEqual(
      f.runs.map(({ argv, network, timeoutMs }) => ({
        argv,
        network: network.mode,
        timeoutMs,
      })),
      [
        { argv: f.cmd, network: 'none', timeoutMs: undefined },
        { argv: f.cmd, network: 'proxy', timeoutMs: 1_234 },
      ],
    );
    assert.deepEqual(f.results, [
      { exitCode: 0, stdout: 'Fetched', stderr: '', mode: 'allowlist' },
    ]);
    await f.platform.emit(inbound('list-completed', '/sandbox'));
    assert.match(
      f.platform.sent.at(-1)!.text,
      /No pending requests in this chat/,
    );
  },
);

test(
  'sandbox standing grants cover only the requested domains and selected chats',
  { timeout: 5_000 },
  async (t) => {
    const f = await sandboxFixture(t);
    const other = { chatId: 'elsewhere' };
    await f.platform.emit(inbound('allow-sandbox', '/allowlist add'));
    await f.platform.emit(
      inbound('grant-sandbox', '/operator chat add helper sandbox'),
    );

    const local = await f.open('local', undefined, '*.example.com');
    await f.press(local, 'helper', 2);
    assert.equal(
      f.store.findApprovalByPrompt(chat, local.messageId)?.status,
      'pending',
    );
    assert.equal(
      f.platform.feedback.at(-1)?.notice,
      'This option requires owner approval.',
    );
    await f.press(local, 'helper', 1);
    await f.gateway.idle();
    assert.match(
      f.platform.feedback.at(-1)?.decisionText ?? '',
      /saved for this chat/,
    );

    const countCards = () =>
      f.platform.sent.filter(({ approval }) => approval).length;
    const opened = countCards();
    await f.request('covered', 'example.com,api.example.com,*.sub.example.com');
    await f.gateway.idle();
    assert.equal(countCards(), opened);
    assert.equal(f.runs.length, 2);
    const coveredRun = f.runs[1]!.network;
    assert.equal(coveredRun.mode, 'proxy');
    assert.deepEqual(coveredRun.domains, [
      'example.com',
      'api.example.com',
      '*.sub.example.com',
    ]);

    const mixed = await f.open(
      'mixed',
      undefined,
      'api.example.com,other.test',
    );
    assert.match(
      mixed.text,
      /Requested domains: api\.example\.com, other\.test/,
    );
    assert.match(
      mixed.text,
      /Domains without standing approval: other\.test\n/,
    );
    await f.press(mixed, 'owner', 3);
    await f.gateway.idle();

    f.platform.platform.capabilities.maxInlineButtons = 2;
    const global = await f.open(
      'other-chat',
      other,
      'api.example.com,download.other.test',
    );
    assert.equal(global.buttons, undefined);
    await f.platform.emit(
      inbound('global-grant', 'all chats', {
        ...other,
        replyTo: { id: global.messageId },
      }),
    );
    await f.gateway.idle();
    assert.match(
      f.platform.feedback.at(-1)?.decisionText ?? '',
      /saved for all chats/,
    );
    const allGranted = countCards();
    await f.request('global-covered', 'api.example.com', { chatId: 'third' });
    await f.gateway.idle();
    await f.request('both-scopes', 'jobs.example.com,download.other.test');
    await f.gateway.idle();
    assert.equal(countCards(), allGranted);
    assert.equal(f.runs.length, 5);

    const wider = await f.open('wider', other, '*.example.com');
    assert.match(
      wider.text,
      /Domains without standing approval: \*\.example\.com/,
    );
    await f.platform.emit(
      inbound('deny-wider', 'no', {
        ...other,
        replyTo: { id: wider.messageId },
      }),
    );
    await f.gateway.idle();

    await f.platform.emit(inbound('list', '/sandbox'));
    assert.match(
      f.platform.sent.at(-1)!.text,
      /This chat: \*\.example\.com\nAll chats: api\.example\.com, download\.other\.test/,
    );
    await f.platform.emit(
      inbound('helper-remove', '/sandbox remove *.example.com', {
        userId: 'helper',
      }),
    );
    await f.platform.emit(inbound('list-again', '/sandbox'));
    assert.match(f.platform.sent.at(-1)!.text, /This chat: \*\.example\.com/);
    await f.platform.emit(
      inbound('remove-chat', '/sandbox remove *.example.com'),
    );
    await f.platform.emit(
      inbound('remove-global', '/sandbox remove --global api.example.com'),
    );
    await f.platform.emit(
      inbound(
        'remove-download',
        '/sandbox remove --global download.other.test',
      ),
    );
    await f.platform.emit(inbound('list-after-removal', '/sandbox'));
    assert.match(
      f.platform.sent.at(-1)!.text,
      /This chat: none\nAll chats: none/,
    );
    const removed = await f.open('removed', undefined, 'api.example.com');
    await f.platform.emit(
      inbound('deny-removed', 'no', { replyTo: { id: removed.messageId } }),
    );
  },
);

test('sandbox rejects invalid domains and backends without proxy support before opening a card', async (t) => {
  const f = await sandboxFixture(t, { network: 'none' });
  await f.request('invalid', 'validation');
  await f.request('unsupported');
  await f.gateway.idle();
  assert.equal(f.runs.length, 0);
  assert.equal(f.preparations.length, 0);
  assert.equal(
    f.platform.sent.some(({ approval }) => approval),
    false,
  );
  assert.equal(f.platform.sent.filter(({ text }) => text === 'Done').length, 2);
});

test('sandbox results report up to ten distinct denied hostnames', async (t) => {
  const denied = Array.from({ length: 11 }, (_, i) => `blocked${i}.test`);
  const f = await sandboxFixture(t, {}, 'en', [denied[0]!, ...denied]);
  const card = await f.open('network');
  await f.press(card, 'owner');
  await f.gateway.idle();
  assert.deepEqual(f.results, [
    {
      exitCode: 0,
      mode: 'allowlist',
      stdout: 'Fetched',
      stderr: '',
      message: `Proxy denied ${denied.slice(0, 10).join(', ')}. Use exec.request with those domains if needed.`,
    },
  ]);
});

test(
  'sandbox grants are checked at each press, including after revoke',
  { timeout: 5_000 },
  async (t) => {
    const f = await sandboxFixture(t);
    await f.platform.emit(inbound('allow-sandbox', '/allowlist add'));
    await f.platform.emit(
      inbound('grant-approvals', '/operator chat add helper approvals'),
    );
    const card = await f.open('without-grant');
    await f.press(card, 'helper');
    assert.equal(
      f.platform.feedback.at(-1)?.notice,
      'This option requires owner approval.',
    );
    assert.equal(f.platform.feedback.at(-1)?.decisionText, undefined);
    assert.equal(
      f.store.findApprovalByPrompt(chat, card.messageId)?.status,
      'pending',
    );

    await f.platform.emit(
      inbound('grant-all', '/operator chat add all sandbox'),
    );
    assert.match(f.platform.sent.at(-1)!.text, /Confirm operator grant/);
    await f.press(card, 'helper');
    assert.equal(
      f.store.findApprovalByPrompt(chat, card.messageId)?.status,
      'pending',
    );

    await f.platform.emit(
      inbound('grant-sandbox', '/operator chat add helper sandbox'),
    );
    await f.press(card, 'helper', 3);
    await f.gateway.idle();
    assert.equal(
      f.platform.feedback.at(-1)?.decisionText,
      'Denied. You can reply to this message to explain why.',
    );
    assert.equal(
      f.store.findApprovalByPrompt(chat, card.messageId)?.status,
      'denied',
    );
    assert.equal(f.runs.length, 0);
    assert.deepEqual(f.results[0], {
      denied: true,
      mode: 'allowlist',
      message:
        'The network request was denied. Do not resend the same request. Try another approach or ask in chat.',
    });
    await f.platform.emit(
      inbound('explanation', 'Use the local file instead.', {
        userId: 'helper',
        repliesToBot: true,
        replyTo: { id: card.messageId },
      }),
    );
    await f.gateway.idle();
    assert.ok(f.replies.includes('Use the local file instead.'));

    const pending = await f.open('before-revoke');
    await f.platform.emit(
      inbound('revoke', '/operator chat remove helper sandbox'),
    );
    await f.press(pending, 'helper', 3);
    assert.equal(
      f.platform.feedback.at(-1)?.notice,
      'This option requires owner approval.',
    );
    assert.equal(
      f.store.findApprovalByPrompt(chat, pending.messageId)?.status,
      'pending',
    );
    await f.press(pending, 'owner');
    await f.gateway.idle();
    assert.equal(f.runs.length, 1);

    await f.platform.emit(
      inbound('grant-global', '/operator chat add --global helper sandbox'),
    );
    const global = await f.open('global-request', { chatId: 'elsewhere' });
    await f.press(global, 'helper');
    await f.gateway.idle();
    assert.equal(f.runs.length, 2);
  },
);

for (const [kind, capabilities] of [
  ['remote', { remote: true }],
  [
    'paid',
    { packages: true, cost: { unit: 'run', amount: 1, currency: 'USD' } },
  ],
] as const) {
  test(
    `only owners can decide ${kind} sandbox requests`,
    { timeout: 5_000 },
    async (t) => {
      let reviewed = false;
      const f = await sandboxFixture(t, capabilities, 'zh-TW', [], {
        mode: 'auto-approve',
        review: {
          async *run() {
            reviewed = true;
          },
        },
      });
      await f.platform.emit(inbound('grant', '/operator chat add helper *'));
      const grant = f.platform.sent.at(-1)!;
      await f.press(grant, 'owner');
      assert.equal(
        f.platform.feedback.at(-1)?.decisionText,
        '已儲存代理操作權限。',
      );
      const card = await f.open('network');
      assert.match(card.text, /^要用網路執行這個指令嗎？/);
      assert.deepEqual(
        card.buttons?.map(({ label }) => label),
        ['這次就好', '此聊天室', '所有聊天室', '拒絕'],
      );
      for (const index of [0, 1, 2, 3]) {
        await f.press(card, 'helper', index);
        assert.equal(
          f.platform.feedback.at(-1)?.notice,
          '這個選項需要擁有者核准。',
        );
        assert.equal(
          f.store.findApprovalByPrompt(chat, card.messageId)?.status,
          'pending',
        );
      }
      await f.press(card, 'owner', kind === 'remote' ? 0 : 3);
      await f.gateway.idle();
      assert.equal(f.runs.length, kind === 'remote' ? 1 : 0);
      assert.equal(reviewed, false);
    },
  );
}

test(
  'sandbox cards support linked yes/no replies and expire as denials',
  { timeout: 5_000 },
  async (t) => {
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const f = await sandboxFixture(t);
    f.platform.platform.capabilities.inlineButtons = false;
    await f.platform.emit(
      inbound('grant', '/operator chat add helper sandbox'),
    );
    const yes = await f.open('fallback-yes');
    assert.equal(yes.buttons, undefined);
    assert.match(yes.text, /“yes”, “this chat”, “all chats”, or “no”/);
    await f.platform.emit(
      inbound('yes', 'yes', {
        userId: 'helper',
        replyTo: { id: yes.messageId },
      }),
    );
    await f.gateway.idle();
    assert.equal(f.runs.length, 1);
    const no = await f.open('fallback-no');
    await f.platform.emit(
      inbound('no', 'no', { userId: 'helper', replyTo: { id: no.messageId } }),
    );
    await f.gateway.idle();
    assert.equal(
      f.store.findApprovalByPrompt(chat, no.messageId)?.status,
      'denied',
    );

    const expiring = await f.open('expire');
    const approval = f.store.findApprovalByPrompt(chat, expiring.messageId);
    assert.ok(approval?.expiresAt);
    now = approval.expiresAt;
    await until(t, () =>
      f.platform.feedback.some(
        ({ messageId, decision }) =>
          messageId === expiring.messageId && decision === 'expired',
      ),
    );
    await f.gateway.idle();
    assert.equal(f.store.getApproval(approval.id)?.status, 'expired');
    assert.deepEqual(f.results[2], f.results[1]);
    assert.equal(f.runs.length, 1);
  },
);

for (const [outboundPush, stickerReply] of [
  ['free', false],
  ['metered', false],
  ['none', false],
  ['metered', true],
] as const) {
  test(
    stickerReply
      ? 'a sticker reply adds no pending text when the card is in the same chat'
      : `a card in the same chat adds no pending text with ${outboundPush} push`,
    { timeout: 5_000 },
    async (t) => {
      const wait = new AbortController();
      const timeout = AbortSignal.timeout;
      t.mock.method(AbortSignal, 'timeout', (ms: number) =>
        ms === 120_000 ? wait.signal : timeout(ms),
      );
      const f = await fixture(
        t,
        async function* (request) {
          const tool = request.tools.find(({ name }) => name === 'scoped_tool');
          assert.ok(tool);
          if (stickerReply)
            await request.tools
              .find(({ name }) => name === 'send.sticker')!
              .run({ fileId: 'sticker' });
          yield { type: 'text.final', text: 'NO_REPLY: Approval is pending' };
          await tool.run({ id: 'pending' });
        },
        true,
        { locale: 'zh-TW', outboundPush },
      );
      if (stickerReply) {
        f.platform.platform.capabilities.stickers = true;
        f.platform.platform.sendSticker = async () => ({
          messageId: 'sticker',
        });
      }
      await f.platform.emit(inbound('pending', 'Use the scoped tool'));
      await until(t, () =>
        f.store.listApprovals().some(({ promptMessageId }) => promptMessageId),
      );
      wait.abort();
      await f.gateway.idle();

      const [prompt, ...replies] = f.platform.sent;
      assert.ok(prompt?.approval);
      assert.equal(prompt.chatId, chat.chatId);
      assert.deepEqual(replies, []);
      assert.deepEqual(f.platform.reactions, []);
      const task = f.store
        .listChatTasks(chat)
        .find(({ sourceMessageId }) => sourceMessageId === 'pending')!;
      const run = f.trace.recent.find(
        ({ name, attrs }) => name === 'agent.run' && attrs.taskId === task.id,
      );
      assert.equal(run?.attrs.outcome, 'ok');
      assert.equal(run?.attrs.toolCalls, stickerReply ? 2 : 1);
      assert.equal(run?.attrs.toolErrors, 1);
      assert.equal(
        f.store.getTaskExecution(task.id)?.outcome.kind,
        stickerReply ? 'delivered' : 'silent',
      );
      assert.equal(
        f.store.getTaskExecution(task.id)?.outcome.silentReason,
        'Approval is pending',
      );
      assert.deepEqual(
        f.store.getTaskExecution(task.id)?.outcome.delivery?.parts,
        (stickerReply ? ['sticker', prompt.messageId] : [prompt.messageId]).map(
          (messageId) => ({ messageId, ok: true }),
        ),
      );
    },
  );
}

test(
  'metered schedules deliver while post-turn approval outcomes use feedback and status',
  { timeout: 5_000 },
  async (t) => {
    let now = Date.now();
    const at = now + 60_000;
    t.mock.method(Date, 'now', () => now);
    t.mock.timers.enable({ apis: ['setInterval'] });
    const summaries: string[] = [];
    let wait = new AbortController();
    const timeout = AbortSignal.timeout;
    t.mock.method(AbortSignal, 'timeout', (ms: number) =>
      ms === 120_000 ? wait.signal : timeout(ms),
    );
    const f = await fixture(
      t,
      async function* (request) {
        const command = request.context.findLast(
          ({ source }) => source === 'message',
        )?.content;
        if (!command?.startsWith('schedule ')) return;
        const tool = request.tools.find(
          ({ name }) => name === 'schedule.create',
        );
        assert.ok(tool);
        const result = (await tool.run({
          action: { kind: 'message', text: command },
          trigger: { kind: 'once', at },
          needsApproval: true,
        })) as { summary: string };
        summaries.push(result.summary);
      },
      true,
      { locale: 'zh-TW', outboundPush: 'metered' },
    );
    await f.platform.emit(inbound('owner-dm', 'Register', { chatId: 'owner' }));
    await f.gateway.idle();

    for (const [request, decision] of [
      ['deliver', 'approve'],
      ['deny', 'deny'],
      ['expire', undefined],
    ] as const) {
      wait = new AbortController();
      const before = f.platform.sent.length;
      await f.platform.emit(inbound(request, `schedule ${request}`));
      await until(t, () =>
        f.store
          .listApprovals()
          .some(
            ({ promptMessageId }) =>
              promptMessageId === f.platform.sent[before]?.messageId,
          ),
      );
      const prompt = f.platform.sent[before];
      assert.ok(prompt?.approval);
      assert.equal(prompt.chatId, 'owner');
      wait.abort();
      await f.gateway.idle();
      const notice = f.platform.sent[before + 1];
      assert.equal(notice?.chatId, chat.chatId);
      assert.equal(notice?.replyTo, request);
      assert.equal(notice?.text, '這個要先確認，確認後就會生效。');
      const summary = summaries.at(-1);
      assert.match(summary ?? '', /^確認後會排入：.*schedule /);
      assert.doesNotMatch(summary ?? '', /主人|同意|核准/);
      if (decision) {
        now++;
        await f.platform.emit(
          inbound(`decision-${request}`, decision, {
            chatId: 'owner',
            replyTo: { id: prompt.messageId },
          }),
        );
        assert.equal(f.platform.feedback.at(-1)?.decision, decision);
      }
      assert.equal(f.platform.sent.length, before + 2);
    }
    const [schedule] = f.store.listSchedules(chat);
    assert.equal(schedule?.status, 'active');
    const beforeFire = f.platform.sent.length;
    now = at;
    t.mock.timers.tick(1_000);
    await until(
      t,
      () =>
        f.platform.feedback.at(-1)?.decision === 'expired' &&
        f.store.getSchedule(schedule.id)?.status === 'done',
    );
    await until(t, () =>
      f.trace.recent.some(({ name }) => name === 'schedule.fire'),
    );
    assert.deepEqual(
      f.platform.sent.slice(beforeFire).map(({ text }) => text),
      ['schedule deliver'],
    );
    assert.equal(
      f.store.listApprovals().filter(({ status }) => status === 'expired')
        .length,
      1,
    );
    assert.equal(
      f.trace.recent.filter(
        ({ name, attrs }) =>
          name === 'outbound.send' && attrs['push.metered'] === true,
      ).length,
      4,
    );
    assert.ok(
      f.trace.recent.some(
        ({ name, attrs }) =>
          name === 'schedule.fire' &&
          attrs.scheduleId === schedule.id &&
          attrs['push.metered'] === true,
      ),
    );

    await f.platform.emit(inbound('status', '/status'));
    assert.match(f.platform.sent.at(-1)?.text ?? '', /最近核准結果：已逾時/);
  },
);

test(
  'reply-only platforms reject new schedules and record a terminal failure after capability changes',
  { timeout: 5_000 },
  async (t) => {
    let now = Date.now();
    const at = now + 60_000;
    const reason =
      'Scheduled delivery is unavailable on this platform. It only supports replies to incoming messages.';
    t.mock.method(Date, 'now', () => now);
    t.mock.timers.enable({ apis: ['setInterval'] });
    let toolError: string | undefined;
    const f = await fixture(
      t,
      async function* (request) {
        const command = request.context.findLast(
          ({ source }) => source === 'message',
        )?.content;
        if (command === 'Register') return;
        if (command === 'list schedules') {
          const list = request.tools.find(
            ({ name }) => name === 'schedule.list',
          );
          assert.ok(list);
          const result = (await list.run({})) as { summary: string };
          yield { type: 'text.final', text: result.summary };
          return;
        }
        const tool = request.tools.find(
          ({ name }) => name === 'schedule.create',
        );
        assert.ok(tool);
        try {
          await tool.run({
            action: { kind: 'message', text: 'reminder' },
            trigger: { kind: 'interval', at, minutes: 30 },
            needsApproval: command === 'approval',
          });
        } catch (error) {
          if (!(error instanceof Error)) throw error;
          toolError = error.message;
        }
      },
      true,
      { outboundPush: 'none' },
    );
    await f.platform.emit(inbound('owner-dm', 'Register', { chatId: 'owner' }));
    await f.platform.emit(inbound('reject', 'new schedule'));
    await f.gateway.idle();
    assert.equal(toolError, reason);
    assert.deepEqual(f.store.listSchedules(chat), []);
    assert.deepEqual(f.store.listApprovals(), []);

    const { capabilities } = f.platform.platform;
    capabilities.outboundPush = 'free';
    await f.platform.emit(inbound('existing', 'existing schedule'));
    await f.gateway.idle();
    const [schedule] = f.store.listSchedules(chat);
    assert.equal(schedule?.status, 'active');
    await f.platform.emit(inbound('awaiting', 'approval'));
    await until(t, () =>
      f.store.listApprovals().some(({ promptMessageId }) => promptMessageId),
    );
    const [approval] = f.store.listApprovals();
    assert.ok(approval?.promptMessageId);

    capabilities.outboundPush = 'none';
    toolError = undefined;
    await f.platform.emit(
      inbound('approve', 'approve', {
        chatId: 'owner',
        replyTo: { id: approval.promptMessageId },
      }),
    );
    await f.gateway.idle();
    assert.equal(toolError, reason);
    assert.equal(f.store.getApproval(approval.id)?.failureReason, reason);
    assert.equal(
      f.gateway.admin.approvals().approvals[0]?.failureReason,
      reason,
    );
    assert.equal(f.store.listGrants().length, 0);
    assert.equal(f.store.listSchedules(chat).length, 1);

    const sent = f.platform.sent.length;
    now = at;
    t.mock.timers.tick(1_000);
    const failed = f.store.getSchedule(schedule.id);
    assert.equal(failed?.status, 'failed');
    assert.equal(failed?.failureReason, reason);
    assert.equal(failed?.nextDueAt, null);
    now += 60 * 60_000;
    t.mock.timers.tick(1_000);
    assert.equal(f.platform.sent.length, sent);
    const failures = f.trace.recent.filter(
      ({ name }) => name === 'schedule.push_unavailable',
    );
    assert.equal(failures.length, 3);
    assert.ok(
      failures.some(
        ({ attrs }) =>
          attrs.approvalId === approval.id && attrs.reason === reason,
      ),
    );
    assert.equal(
      failures.filter(({ attrs }) => attrs.scheduleId === schedule.id).length,
      1,
    );

    await f.platform.emit(inbound('status', '/status'));
    assert.match(
      f.platform.sent.at(-1)?.text ?? '',
      new RegExp(`#${schedule.id.slice(0, 6)} failed`),
    );
    await f.platform.emit(inbound('list', 'list schedules'));
    await f.gateway.idle();
    assert.ok(f.platform.sent.at(-1)?.text.includes(reason));
  },
);

test('trigger decisions use native owner status, allowlist, mentions and bot replies', () => {
  const dm = inbound('m', 'hello');
  const group = { ...dm, chatKind: 'group' as const };
  assert.equal(shouldTrigger(dm, true, false), true);
  assert.equal(shouldTrigger(dm, false, false), false);
  assert.equal(shouldTrigger(group, true, true), false);
  assert.equal(
    shouldTrigger({ ...group, mentionsBot: true }, true, false),
    true,
  );
  assert.equal(
    shouldTrigger({ ...group, mentionsBot: true }, false, false),
    false,
  );
  assert.equal(
    shouldTrigger({ ...group, mentionsBot: true }, false, true),
    true,
  );
  assert.equal(
    shouldTrigger({ ...group, repliesToBot: true }, false, true),
    true,
  );
  assert.equal(
    shouldTrigger({ ...group, repliesToBot: true }, true, false),
    false,
  );
});

test(
  'routes messages, reloads agent attachment in place, and resumes only the current model',
  { timeout: 5_000 },
  async (t) => {
    const requests: AgentRequest[] = [];
    const f = await fixture(
      t,
      async function* (request) {
        requests.push(request);
        yield await Promise.resolve({ type: 'text.delta', text: 'Re' });
        yield { type: 'text.delta', text: 'ply' };
        yield { type: 'sessionId', sessionId: `native-${request.model}` };
      },
      false,
    );

    await f.platform.emit(
      inbound('ignored', 'group history', {
        chatKind: 'group',
        userId: 'member',
      }),
    );
    assert.equal(f.store.getMessage(chat, 'ignored')?.text, 'group history');
    assert.equal(f.platform.sent.length, 0);
    await f.platform.emit(inbound('zero', 'hello'));
    await f.gateway.idle();
    assert.equal(f.platform.sent.at(-1)?.text, 'No agent is attached.');

    await f.reconfigure(true);
    await until(t, () => f.agentStarts === 1);
    await f.platform.emit(inbound('first', 'first request'));
    await f.gateway.idle();
    assert.equal(f.platform.sent.at(-1)?.text, 'Reply');
    assert.equal(f.platform.sent.at(-1)?.replyTo, 'first');
    assert.deepEqual(f.store.getMessage(chat, 'bot-2')?.raw, {
      delivered: true,
    });
    assert.equal(requests[0]?.resumeSessionId, undefined);
    assert.ok(
      requests[0]?.context.some((block) => block.content === 'group history'),
    );

    await f.platform.emit(inbound('second', 'second request'));
    await f.gateway.idle();
    assert.equal(requests[1]?.resumeSessionId, 'native-first');
    assert.deepEqual(
      requests[1]?.context
        .filter((block) => block.source !== 'system')
        .map((block) => block.content),
      ['second request'],
    );

    await f.platform.emit(inbound('model', '/model changed'));
    await f.platform.emit(inbound('third', 'new model'));
    await f.gateway.idle();
    assert.equal(requests[2]?.model, 'changed');
    assert.equal(requests[2]?.resumeSessionId, undefined);
    await f.platform.emit(inbound('reset', '/model first'));
    await f.platform.emit(inbound('fourth', 'old model again'));
    await f.gateway.idle();
    assert.equal(requests[3]?.model, 'first');
    assert.equal(requests[3]?.resumeSessionId, undefined);

    await writeFile(f.path, '{"agents":[{"id":"test","kind":"missing"}]}');
    await until(t, () =>
      f.logs.some((entry) => entry.event === 'config.reload_failed'),
    );
    await f.platform.emit(inbound('still-live', 'keep old'));
    await f.gateway.idle();
    assert.equal(requests.length, 5);
    assert.equal(f.agentStops, 0);
    await f.configure(false);
    await until(t, () => f.agentStops === 1);
    await f.platform.emit(inbound('detached', 'test detach'));
    await f.gateway.idle();
    assert.equal(f.platform.sent.at(-1)?.text, 'No agent is attached.');
    assert.equal(f.platform.starts, 1);
    assert.equal(requests.length, 5);
    assert.ok(f.trace.recent.some((span) => span.name === 'agent.first_text'));
    assert.ok(f.trace.recent.some((span) => span.name === 'outbound.send'));
  },
);

test(
  'deletion aborts the running agent and suppresses its eventual answer',
  { timeout: 5_000 },
  async (t) => {
    const entered = Promise.withResolvers<AbortSignal>();
    const f = await fixture(t, async function* ({ signal }) {
      entered.resolve(signal);
      await new Promise<void>((resolve) =>
        signal.addEventListener('abort', () => resolve(), { once: true }),
      );
      yield { type: 'text.final', text: 'late answer' };
    });
    await f.platform.emit(inbound('source', 'to be deleted'));
    const signal = await entered.promise;
    await f.platform.emit({
      type: 'delete',
      chatId: chat.chatId,
      messageId: 'source',
    });
    await f.gateway.idle();
    assert.equal(signal.aborted, true);
    assert.equal(f.store.getMessage(chat, 'source')?.deleted, true);
    assert.deepEqual(f.platform.sent, []);
    assert.equal(
      f.trace.recent.find(({ name }) => name === 'agent.run')?.attrs.outcome,
      'aborted',
    );
  },
);

test(
  'a running task gets reply-chain supplements and unrelated turns wait',
  { timeout: 5_000 },
  async (t) => {
    const entered = Promise.withResolvers<void>();
    const wait = Promise.withResolvers<void>();
    t.after(() => wait.resolve());
    const inputs: string[][] = [];
    const seen: string[] = [];
    const f = await fixture(t, async function* (request, io) {
      inputs.push(
        request.context
          .filter((block) => block.source === 'message')
          .map((block) => block.content),
      );
      if (inputs.length === 1) {
        entered.resolve();
        for await (const message of io.supplements) {
          seen.push(message.text);
          if (seen.length === 2) break;
        }
        await wait.promise;
      }
      yield { type: 'text.final', text: 'answer' };
      yield { type: 'sessionId', sessionId: 'native' };
    });

    await f.platform.emit(inbound('source', 'original'));
    await entered.promise;
    f.store.setParallelLimit(chat, 1);
    await f.platform.emit(inbound('queued', 'unrelated'));
    await f.platform.emit(
      inbound('one', 'first supplement', { replyTo: { id: 'source' } }),
    );
    await f.platform.emit(
      inbound('two', 'second supplement', { replyTo: { id: 'one' } }),
    );
    await until(t, () => seen.length === 2);
    assert.equal(inputs.length, 1);
    wait.resolve();
    await f.gateway.idle();
    assert.deepEqual(seen, ['first supplement', 'second supplement']);
    assert.deepEqual(inputs, [['original'], ['unrelated']]);
    assert.deepEqual(
      f.platform.sent.map((message) => message.replyTo),
      ['source', 'queued'],
    );
    await f.platform.emit(inbound('next', 'next turn'));
    await f.gateway.idle();
    assert.deepEqual(inputs.at(-1), ['next turn']);
  },
);

test(
  'running group task batches reference context and keeps the source principal',
  { timeout: 5_000 },
  async (t) => {
    const entered = Promise.withResolvers<void>();
    const batchReady = Promise.withResolvers<void>();
    const nextBatchReady = Promise.withResolvers<void>();
    const batches: (readonly ContextBlock[])[] = [];
    const principals: string[] = [];
    const f = await fixture(
      t,
      async function* (request, io) {
        assert.ok(io.contextSupplements);
        entered.resolve();
        await batchReady.promise;
        for await (const batch of io.contextSupplements(request.signal)) {
          batches.push(batch.blocks);
          batch.delivered();
          if (batches.length === 2) break;
          await nextBatchReady.promise;
        }
        await request.tools
          .find(({ name }) => name === 'scoped_tool')!
          .run({ id: 'reference' });
        yield { type: 'text.final', text: 'Weather for Tokyo' };
      },
      true,
      {
        acceptsSupplements: true,
        onScopedTool: (_, userId) => principals.push(userId),
      },
    );
    const group = { chatKind: 'supergroup' } as const;
    await f.platform.emit(inbound('allow', '/allowlist add', group));
    f.store.insertGrant({
      ...chat,
      id: 'group-context-grant',
      action: 'test.use',
      scope: { type: 'project', id: 'reference' },
      mode: 'always',
      grantedTo: 'asker',
      grantedBy: 'owner',
      createdAt: Date.now(),
      revokedAt: null,
      consumedAt: null,
    });
    await f.platform.emit(
      inbound('source', 'Weather tomorrow?', {
        ...group,
        userId: 'asker',
        mentionsBot: true,
      }),
    );
    await entered.promise;
    await f.platform.emit(
      inbound('tokyo', 'Tokyo', { ...group, userId: 'asker', at: 123 }),
    );
    await f.platform.emit(
      inbound('time', 'Afternoon', {
        ...group,
        userId: 'member',
        userDisplay: 'Another member',
      }),
    );
    await f.platform.emit(
      inbound('units', 'Celsius', { ...group, replyTo: { id: 'source' } }),
    );
    await f.platform.emit(
      inbound('time', 'Edited', { ...group, userId: 'member', edited: true }),
    );
    assert.equal(f.platform.sent.length, 1);
    batchReady.resolve();
    await until(t, () => batches.length === 1);
    await f.platform.emit(
      inbound('time', 'Edited again', {
        ...group,
        userId: 'member',
        edited: true,
      }),
    );
    await f.platform.emit(
      inbound('units', '/incognito Private edit', { ...group, edited: true }),
    );
    await f.platform.emit(
      inbound('later', 'Local time', { ...group, userId: 'member' }),
    );
    nextBatchReady.resolve();
    await f.gateway.idle();

    assert.deepEqual(
      batches.map((blocks) =>
        blocks.map(({ source, trust }) => [source, trust]),
      ),
      [
        [
          ['system', 'trusted'],
          ['message', 'member'],
          ['message', 'member'],
          ['message', 'owner'],
          ['message', 'member'],
        ],
        [
          ['system', 'trusted'],
          ['message', 'member'],
          ['message', 'member'],
        ],
      ],
    );
    const [header, tokyo, time, units, edit] = batches[0]!;
    assert.match(header!.content, /Do not reply to them separately/);
    assert.match(header!.content, /replaces the earlier text/);
    assert.equal(tokyo!.content, 'Tokyo');
    assert.equal(tokyo!.message?.id, 'tokyo');
    assert.equal(tokyo!.message?.at, 123);
    assert.equal(time!.content, 'Afternoon');
    assert.deepEqual(time!.message?.sender, {
      id: 'member',
      name: 'Another member',
    });
    assert.equal(units!.message?.replyTo?.id, 'source');
    assert.equal(edit!.message?.id, 'time');
    assert.equal(edit!.content, 'Edited');
    const [nextHeader, nextEdit, later] = batches[1]!;
    assert.match(nextHeader!.content, /replaces the earlier text/);
    assert.equal(nextEdit!.message?.id, 'time');
    assert.equal(nextEdit!.content, 'Edited again');
    assert.equal(later!.message?.id, 'later');
    assert.deepEqual(principals, ['asker']);
    assert.equal(f.platform.sent.at(-1)?.text, 'Weather for Tokyo');
    const [task] = f.store.listChatTasks(chat);
    assert.deepEqual(
      f.store
        .getTaskExecution(task!.id)
        ?.supplements.map(({ messageId, contextOnly }) => [
          messageId,
          contextOnly,
        ]),
      [
        ['tokyo', true],
        ['time', true],
        ['units', true],
        ['time', true],
        ['time', true],
        ['later', true],
      ],
    );
  },
);

for (const chatKind of ['group', 'dm'] as const) {
  test(
    `a source edit reaches the active ${chatKind} task as context`,
    { timeout: 5_000 },
    async (t) => {
      const entered = Promise.withResolvers<void>();
      const batches: (readonly ContextBlock[])[] = [];
      const f = await fixture(
        t,
        async function* (request, io) {
          assert.equal(request.context.at(-1)?.content, 'Weather today?');
          assert.ok(io.contextSupplements);
          yield { type: 'tool.started', callId: 'weather', name: 'weather' };
          entered.resolve();
          for await (const batch of io.contextSupplements(request.signal)) {
            batches.push(batch.blocks);
            batch.delivered();
            break;
          }
          yield {
            type: 'tool.finished',
            callId: 'weather',
            name: 'weather',
            status: 'ok',
          };
          yield { type: 'text.final', text: 'Weather tomorrow' };
        },
        true,
        { acceptsSupplements: true },
      );
      const source = { chatKind, mentionsBot: true, at: 123 };
      await f.platform.emit(inbound('source', 'Weather today?', source));
      await entered.promise;
      await f.platform.emit(
        inbound('source', 'Weather tomorrow?', { ...source, edited: true }),
      );
      await f.gateway.idle();

      assert.equal(batches.length, 1);
      const [header, edit] = batches[0]!;
      assert.equal(batches[0]!.length, 2);
      assert.equal(header?.trust, 'trusted');
      assert.match(header!.content, /replaces the earlier text/);
      assert.deepEqual(
        [
          edit?.source,
          edit?.trust,
          edit?.message?.id,
          edit?.message?.at,
          edit?.content,
        ],
        ['message', 'owner', 'source', 123, 'Weather tomorrow?'],
      );
      assert.deepEqual(
        f.platform.sent.map(({ text, replyTo }) => [text, replyTo]),
        [['Weather tomorrow', 'source']],
      );
      const tasks = f.store.listChatTasks(chat);
      assert.equal(tasks.length, 1);
      assert.deepEqual(
        f.store
          .getTaskExecution(tasks[0]!.id)
          ?.supplements.map(({ messageId, contextOnly }) => [
            messageId,
            contextOnly,
          ]),
        [['source', true]],
      );
      const decision = f.trace.recent
        .filter(({ name }) => name === 'trigger.decided')
        .at(-1);
      assert.equal(decision?.attrs.reason, 'duplicate');
      assert.equal(decision?.attrs.triggered, false);
    },
  );
}

for (const agentKind of ['claude-sdk', 'codex'] as const) {
  test(
    `a plain-text source edit aborts a ${agentKind}-like turn and reruns without its session`,
    { timeout: 8_000 },
    async (t) => {
      const started = Promise.withResolvers<void>();
      const requests: AgentRequest[] = [];
      const cleanup: string[] = [];
      const f = await fixture(
        t,
        async function* (request, io) {
          requests.push(request);
          if (requests.length === 1) {
            yield { type: 'sessionId', sessionId: 'native' };
            yield { type: 'text.delta', text: 'Stale partial answer' };
            if (agentKind === 'codex') io.contextFinished?.();
            const interrupted = Promise.withResolvers<void>();
            request.signal.addEventListener(
              'abort',
              () => interrupted.resolve(),
              {
                once: true,
              },
            );
            started.resolve();
            try {
              await interrupted.promise;
            } finally {
              if (agentKind === 'codex') await setImmediate();
              cleanup.push(agentKind);
            }
            yield { type: 'text.final', text: 'Stale final answer' };
            return;
          }
          assert.deepEqual(cleanup, [agentKind]);
          // The chat had no session before the task, so the rerun starts one.
          assert.equal(request.resumeSessionId, undefined);
          assert.match(
            request.context.at(-3)!.content,
            /user edited their question/,
          );
          assert.equal(request.context.at(-2)!.content, noActionsSummary);
          assert.equal(request.context.at(-2)!.trust, 'untrusted');
          assert.equal(
            request.context.at(-1)?.content,
            'What time is it in New York?',
          );
          yield { type: 'text.final', text: 'Time in New York' };
        },
        true,
        { acceptsSupplements: true, agentKind, sourceEditDelayMs: 0 },
      );
      const group = { chatKind: 'group', mentionsBot: true } as const;
      await f.platform.emit(
        inbound('source', 'What time is it in Osaka?', group),
      );
      await started.promise;
      await f.platform.emit(
        inbound('source', 'What time is it in New York?', {
          ...group,
          edited: true,
        }),
      );
      await f.gateway.idle();

      assert.equal(requests.length, 2);
      assert.deepEqual(
        f.platform.sent.map(({ text }) => text),
        ['Time in New York'],
      );
      const tasks = f.store.listChatTasks(chat);
      assert.equal(tasks.length, 1);
      assert.equal(tasks[0]?.status, 'sent');
      assert.equal(
        f.store.getTaskExecution(tasks[0]!.id)?.output,
        'Time in New York',
      );
      assert.deepEqual(
        f.store
          .getTaskEvents(tasks[0]!.id)
          .filter(({ kind }) => kind === 'rerun')
          .map(({ data }) => data),
        [
          {
            attempt: 1,
            reason: 'source_edited',
            summary: noActionsSummary,
          },
        ],
      );
    },
  );
}

for (const resumeAt of [true, false]) {
  test(
    `a source edit reruns from the session before the task ${resumeAt ? 'at its checkpoint' : 'or a new one without a checkpoint'} and carries the summary`,
    { timeout: 8_000 },
    async (t) => {
      const requests: AgentRequest[] = [];
      const summaryRequests: AgentRequest[] = [];
      const working = Promise.withResolvers<void>();
      const f = await fixture(
        t,
        async function* (request) {
          requests.push(request);
          if (requests.length === 1) {
            yield { type: 'sessionId', sessionId: 'before-task' };
            yield { type: 'checkpoint', checkpoint: 'cp-before' };
            yield { type: 'text.final', text: 'First answer' };
            return;
          }
          if (requests.length === 2) {
            assert.equal(request.resumeSessionId, 'before-task');
            assert.equal(request.resumeAt, undefined);
            yield { type: 'sessionId', sessionId: 'before-task' };
            yield {
              type: 'tool.started',
              callId: 'write',
              name: 'Write',
              args: { path: 'notes.md' },
            };
            yield {
              type: 'tool.finished',
              callId: 'write',
              name: 'Write',
              status: 'ok',
              result: 'written',
            };
            working.resolve();
            await new Promise<void>((resolve) =>
              request.signal.addEventListener('abort', () => resolve(), {
                once: true,
              }),
            );
            return;
          }
          if (resumeAt) {
            assert.equal(request.resumeSessionId, 'before-task');
            assert.equal(request.resumeAt, 'cp-before');
          } else {
            assert.equal(request.resumeSessionId, undefined);
            assert.equal(request.resumeAt, undefined);
          }
          assert.match(
            request.context.at(-3)!.content,
            /user edited their question[\s\S]*were not undone/,
          );
          assert.equal(request.context.at(-2)!.content, testRerunSummary);
          assert.equal(request.context.at(-2)!.trust, 'untrusted');
          assert.equal(request.context.at(-1)!.content, 'Edited question');
          yield { type: 'sessionId', sessionId: 'after-rerun' };
          yield { type: 'checkpoint', checkpoint: 'cp-after' };
          yield { type: 'text.final', text: 'Edited answer' };
        },
        true,
        {
          acceptsSupplements: true,
          sourceEditDelayMs: 0,
          supportsResumeAt: resumeAt,
          economyModel: () => 'economy',
          async *rerunSummary(request) {
            summaryRequests.push(request);
            yield { type: 'text.final', text: testRerunSummary };
          },
        },
      );
      const group = { chatKind: 'group', mentionsBot: true } as const;
      await f.platform.emit(inbound('first', 'First question', group));
      await f.gateway.idle();
      await f.platform.emit(inbound('source', 'Question', group));
      await working.promise;
      await f.platform.emit(
        inbound('source', 'Edited question', { ...group, edited: true }),
      );
      await f.gateway.idle();

      assert.equal(requests.length, 3);
      assert.deepEqual(
        f.platform.sent.map(({ text }) => text),
        ['First answer', 'Edited answer'],
      );
      // The summary reads the stopped attempt's tool call from the record.
      assert.equal(summaryRequests.length, 1);
      assert.equal(summaryRequests[0]!.purpose, 'rerun-summary');
      assert.equal(summaryRequests[0]!.model, 'economy');
      assert.match(
        summaryRequests[0]!.context.at(-1)!.content,
        /"name":"Write"[\s\S]*notes\.md/,
      );
      const task = f.store
        .listChatTasks(chat)
        .find(({ sourceMessageId }) => sourceMessageId === 'source')!;
      assert.deepEqual(
        f.store
          .getTaskEvents(task.id)
          .filter(({ kind }) => kind === 'rerun')
          .map(({ data }) => data),
        [
          {
            attempt: 1,
            reason: 'source_edited',
            summary: testRerunSummary,
            summaryModel: 'economy',
          },
        ],
      );
      const session = f.trace.recent.find(
        ({ name }) => name === 'task.rerun_session',
      )?.attrs;
      assert.equal(session?.attemptRanInSession, true);
      assert.equal(session?.mode, resumeAt ? 'resumed' : 'new');
      assert.equal(
        resumeAt ? session?.resumedAt : session?.reason,
        resumeAt ? 'cp-before' : 'rerun-without-checkpoint',
      );
      const refs = f.store.getTaskExecution(task.id)?.refs.session;
      assert.equal(refs?.sessionId, 'after-rerun');
      if (resumeAt) assert.equal(refs?.resumedAt, 'cp-before');
      const stored = f.store.getSession(chat, task.agentId!);
      assert.equal(stored?.sessionId, 'after-rerun');
      assert.equal(stored?.checkpoint, 'cp-after');
    },
  );
}

for (const boundary of ['outbound.before', 'outbound.sent'] as const) {
  test(
    `a source edit at ${boundary} respects the first delivery`,
    { timeout: 8_000 },
    async (t) => {
      const atBoundary = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const questions: string[] = [];
      const f = await fixture(
        t,
        async function* (request) {
          const question = request.context.find(
            ({ message }) => message?.id === 'source',
          )!.content;
          questions.push(question);
          yield { type: 'text.final', text: `Answer to ${question}` };
        },
        true,
        {
          sourceEditDelayMs: 0,
          plugins: [
            {
              name: 'hold-outbound',
              hooks: {
                [boundary]: {
                  mode: 'sync',
                  timeoutMs: 4_000,
                  async run({ message }: { message: OutboundMessage }) {
                    if (message.text !== 'Answer to Osaka') return;
                    atBoundary.resolve();
                    await resume.promise;
                  },
                },
              },
            },
          ],
        },
      );
      const group = { chatKind: 'group', mentionsBot: true } as const;
      await f.platform.emit(inbound('source', 'Osaka', group));
      await atBoundary.promise;
      const before = boundary === 'outbound.before';
      assert.equal(f.platform.sent.length, before ? 0 : 1);
      await f.platform.emit(
        inbound('source', 'New York', { ...group, edited: true }),
      );
      resume.resolve();
      await f.gateway.idle();

      assert.deepEqual(questions, before ? ['Osaka', 'New York'] : ['Osaka']);
      assert.deepEqual(
        f.platform.sent.map(({ text }) => text),
        [before ? 'Answer to New York' : 'Answer to Osaka'],
      );
    },
  );
}

test(
  'source edits debounce across aborts and stop after two reruns',
  { timeout: 10_000 },
  async (t) => {
    const starts = Array.from({ length: 3 }, () =>
      Promise.withResolvers<void>(),
    );
    const ends = Array.from({ length: 3 }, () => Promise.withResolvers<void>());
    const questions: string[] = [];
    const f = await fixture(
      t,
      async function* (request, io) {
        const index = questions.length;
        questions.push(request.context.at(-1)!.content);
        io.contextFinished?.();
        request.signal.addEventListener('abort', () => ends[index]!.resolve(), {
          once: true,
        });
        starts[index]!.resolve();
        await ends[index]!.promise;
        yield { type: 'text.final', text: `Answer to ${questions[index]}` };
      },
      true,
      // The first two edits arrive a few event-loop turns apart, well inside the delay.
      { acceptsSupplements: true, sourceEditDelayMs: 300 },
    );
    const group = { chatKind: 'group', mentionsBot: true } as const;
    const edit = (text: string) =>
      f.platform.emit(inbound('source', text, { ...group, edited: true }));
    await f.platform.emit(inbound('source', 'Original', group));
    await starts[0]!.promise;
    await edit('First edit');
    ends[0]!.resolve();
    await setImmediate();
    await edit('Second edit');
    await starts[1]!.promise;
    await edit('Third edit');
    await starts[2]!.promise;
    await edit('Fourth edit');
    ends[2]!.resolve();
    await f.gateway.idle();

    assert.deepEqual(questions, ['Original', 'Second edit', 'Third edit']);
    assert.deepEqual(
      f.platform.sent.map(({ text }) => text),
      ['Answer to Third edit'],
    );
    const [task] = f.store.listChatTasks(chat);
    assert.deepEqual(
      f.store
        .getTaskEvents(task!.id)
        .filter(({ kind }) => kind === 'rerun')
        .map(({ data }) => data),
      [
        { attempt: 1, reason: 'source_edited', summary: noActionsSummary },
        { attempt: 2, reason: 'source_edited', summary: noActionsSummary },
      ],
    );
  },
);

test(
  'rerunning an edited source cancels its pending approval',
  { timeout: 8_000 },
  async (t) => {
    const f = await fixture(
      t,
      async function* (request) {
        if (request.context.at(-1)?.content === 'Use the tool') {
          await request.tools
            .find(({ name }) => name === 'scoped_tool')!
            .run({ id: 'obsolete' });
          return;
        }
        yield { type: 'text.final', text: 'Edited answer' };
      },
      true,
      { acceptsSupplements: true, sourceEditDelayMs: 0 },
    );
    const group = { chatKind: 'group', mentionsBot: true } as const;
    await f.platform.emit(inbound('source', 'Use the tool', group));
    await until(t, () => f.platform.sent.some(({ approval }) => approval));
    const [approval] = f.store.listPendingApprovals(chat);
    assert.ok(approval);
    await f.platform.emit(
      inbound('source', 'Answer without tools', { ...group, edited: true }),
    );
    await f.gateway.idle();

    assert.equal(f.store.getApproval(approval.id)?.status, 'cancelled');
    assert.deepEqual(
      f.platform.sent
        .filter(({ approval }) => !approval)
        .map(({ text }) => text),
      ['Edited answer'],
    );
  },
);

test(
  'a source edit after final reruns with the delivered and pending follow-ups in order',
  { timeout: 5_000 },
  async (t) => {
    let now = 10_000;
    const working = Promise.withResolvers<void>();
    const read = Promise.withResolvers<void>();
    const delivered = Promise.withResolvers<void>();
    const final = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const rerunStarted = Promise.withResolvers<void>();
    const readRerunContext = Promise.withResolvers<void>();
    let runs = 0;
    const f = await fixture(
      t,
      async function* (request, io) {
        runs++;
        if (runs === 2) {
          assert.match(
            request.context.at(-7)!.content,
            /user edited their question/,
          );
          // The stopped attempt's lookup stays in effect, so the rerun reads it.
          assert.equal(request.context.at(-6)?.content, testRerunSummary);
          assert.equal(
            request.context.at(-5)?.content,
            'Edited question after final',
          );
          assert.match(
            request.context.at(-4)!.content,
            /Do not reply to them separately/,
          );
          assert.deepEqual(
            request.context.slice(-3).map(({ content }) => content),
            [
              'Bot context during tools',
              'Addressed follow-up',
              'Pending at final',
            ],
          );
          // The stopped attempt's session is not resumed.
          assert.equal(request.resumeSessionId, undefined);
          assert.ok(io.contextSupplements);
          yield {
            type: 'tool.started',
            callId: 'rerun-lookup',
            name: 'lookup',
          };
          rerunStarted.resolve();
          await readRerunContext.promise;
          for await (const batch of io.contextSupplements(request.signal)) {
            assert.deepEqual(
              batch.blocks.slice(1).map(({ content }) => content),
              ['Before original deadline'],
            );
            batch.delivered();
            break;
          }
          yield {
            type: 'tool.finished',
            callId: 'rerun-lookup',
            name: 'lookup',
            status: 'ok',
          };
          yield { type: 'text.final', text: 'Edited answer' };
          return;
        }
        yield { type: 'sessionId', sessionId: 'native' };
        assert.ok(io.contextSupplements && io.contextFinished);
        const stream = io
          .contextSupplements(request.signal)
          [Symbol.asyncIterator]();
        yield { type: 'tool.started', callId: 'look-up', name: 'lookup' };
        working.resolve();
        await read.promise;
        const { done, value: first } = await stream.next();
        assert.ok(!done);
        assert.deepEqual(
          first.blocks.slice(1).map((block) => block.content),
          ['Bot context during tools', 'Edited question during tools'],
        );
        first.delivered();
        delivered.resolve();
        const pending = await stream.next();
        assert.ok(!pending.done);
        assert.equal(pending.value.blocks.at(-1)?.content, 'Pending at final');
        yield {
          type: 'tool.finished',
          callId: 'look-up',
          name: 'lookup',
          status: 'ok',
        };
        io.contextFinished();
        await stream.return?.();
        final.resolve();
        await finish.promise;
        yield { type: 'text.final', text: 'Answer' };
      },
      true,
      // The edit after final settles while the final answer is still held.
      { acceptsSupplements: true, now: () => now, sourceEditDelayMs: 300 },
    );
    const group = { chatKind: 'group' } as const;
    const source = { ...group, mentionsBot: true };
    await f.platform.emit(inbound('source', 'Question', source));
    await working.promise;
    await f.platform.emit(
      inbound('bot-work', 'Bot context during tools', {
        ...group,
        botMessage: true,
      }),
    );
    await f.platform.emit(
      inbound('source', 'Edited question during tools', {
        ...source,
        edited: true,
      }),
    );
    read.resolve();
    await delivered.promise;
    await f.platform.emit(
      inbound('addressed', 'Addressed follow-up', {
        ...source,
        replyTo: { id: 'source' },
      }),
    );
    await f.platform.emit(inbound('pending', 'Pending at final', group));
    await final.promise;
    assert.deepEqual(f.platform.sent, []);
    await f.platform.emit(
      inbound('late-human', 'Human note after final', group),
    );
    await f.platform.emit(
      inbound('late-bot', 'Bot note after final', {
        ...group,
        botMessage: true,
      }),
    );
    await f.platform.emit(
      inbound('source', 'Edited question after final', {
        ...source,
        edited: true,
      }),
    );
    finish.resolve();
    await rerunStarted.promise;
    now += 59_999;
    await f.platform.emit(
      inbound('before-deadline', 'Before original deadline', group),
    );
    now++;
    await f.platform.emit(
      inbound('at-deadline', 'At original deadline', group),
    );
    readRerunContext.resolve();
    await f.gateway.idle();

    assert.equal(runs, 2);
    assert.deepEqual(
      f.platform.sent.map(({ text }) => text),
      ['Edited answer'],
    );
    const tasks = f.store.listChatTasks(chat);
    assert.equal(tasks.length, 1);
    assert.deepEqual(
      f.store
        .getTaskExecution(tasks[0]!.id)
        ?.supplements.map(({ messageId, contextOnly }) => [
          messageId,
          contextOnly,
        ]),
      [
        ['bot-work', true],
        ['source', true],
        ['bot-work', true],
        ['addressed', true],
        ['pending', true],
        ['before-deadline', true],
      ],
    );
    assert.equal(
      f.store.getMessage(chat, 'source')?.text,
      'Edited question after final',
    );
  },
);

test(
  'an intermediate message is recorded immediately and keeps the task and supplement window open',
  { timeout: 5_000 },
  async (t) => {
    const sent = Promise.withResolvers<void>();
    const snapshot = Promise.withResolvers<void>();
    const proceed = Promise.withResolvers<void>();
    const batches: (readonly ContextBlock[])[] = [];
    let runs = 0;
    const f = await fixture(
      t,
      async function* (request, io) {
        runs++;
        assert.ok(io.contextSupplements);
        const send = request.tools.find(({ name }) => name === 'send.message')!;
        assert.deepEqual(await send.run({ text: 'First update' }), {
          messageId: 'bot-1',
          messageIds: ['bot-1'],
        });
        sent.resolve();
        for await (const batch of io.contextSupplements(request.signal)) {
          assert.equal(batch.blocks.at(-1)?.content, 'Earlier edit');
          snapshot.resolve();
          await proceed.promise;
          yield { type: 'tool.started', callId: 'lookup', name: 'lookup' };
          const current = batch.refresh?.();
          assert.ok(current);
          batches.push(current.blocks);
          current.delivered();
          break;
        }
        yield {
          type: 'tool.finished',
          callId: 'lookup',
          name: 'lookup',
          status: 'ok',
        };
        io.contextFinished?.();
        yield { type: 'text.final', text: 'Final answer' };
      },
      true,
      { acceptsSupplements: true, outboundPush: 'free' },
    );
    const source = { chatKind: 'group', mentionsBot: true } as const;
    await f.platform.emit(inbound('source', 'Question', source));
    await sent.promise;
    const task = f.store.listChatTasks(chat)[0]!;
    assert.equal(task.status, 'running');
    assert.equal(task.finishedAt, null);
    assert.equal(f.store.getMessage(chat, 'bot-1')?.text, 'First update');
    assert.equal(f.platform.sent[0]?.replyTo, 'source');
    await f.platform.emit(
      inbound('source', 'Earlier edit', { ...source, edited: true }),
    );
    await snapshot.promise;
    await f.platform.emit(
      inbound('detail', 'Additional detail', { chatKind: 'group' }),
    );
    await f.platform.emit(
      inbound('source', 'Edited question', { ...source, edited: true }),
    );
    proceed.resolve();
    await f.gateway.idle();
    await f.platform.emit(
      inbound('after', 'After delivery', { chatKind: 'group' }),
    );
    await f.gateway.idle();
    assert.equal(runs, 1);
    assert.match(
      batches[0]![0]!.content,
      /user edited the original question.*replaces it/,
    );
    assert.deepEqual(
      batches[0]?.slice(1).map(({ content }) => content),
      ['Additional detail', 'Edited question'],
    );
    assert.equal(f.store.getTask(task.id)?.status, 'sent');
    const admin = await f.gateway.admin.task(task.id);
    assert.deepEqual(
      admin?.events.flatMap((event) =>
        event.kind === 'delivery'
          ? [[event.data.messageId, event.data.text, event.data.intermediate]]
          : [],
      ),
      [
        ['bot-1', 'First update', true],
        ['bot-2', 'Final answer', undefined],
      ],
    );
    assert.deepEqual(admin?.outcome?.delivery?.parts, [
      { messageId: 'bot-1', ok: true },
      { messageId: 'bot-2', ok: true },
    ]);
    assert.deepEqual(
      admin?.supplements?.map(({ messageId }) => messageId),
      ['detail', 'source'],
    );
    assert.deepEqual(
      admin?.input
        ?.filter(({ message }) => message?.id === 'source')
        .map(({ content }) => content),
      ['Question', 'Edited question'],
    );
  },
);

test(
  'the latest source edit survives a full context budget while the first intermediate send is in flight',
  { timeout: 5_000 },
  async (t) => {
    const admitted = Promise.withResolvers<void>();
    const respond = Promise.withResolvers<void>();
    const batches: (readonly ContextBlock[])[] = [];
    let runs = 0;
    const f = await fixture(
      t,
      async function* (request, io) {
        runs++;
        await request.tools
          .find(({ name }) => name === 'send.message')!
          .run({ text: 'Working' });
        yield { type: 'tool.started', callId: 'lookup', name: 'lookup' };
        for await (const batch of io.contextSupplements!(request.signal)) {
          batches.push(batch.blocks);
          batch.delivered();
          break;
        }
        yield {
          type: 'tool.finished',
          callId: 'lookup',
          name: 'lookup',
          status: 'ok',
        };
        yield { type: 'text.final', text: 'Final answer' };
      },
      true,
      { acceptsSupplements: true, outboundPush: 'free' },
    );
    const { platform } = f.platform;
    const send = platform.send.bind(platform);
    platform.send = async (message, options) => {
      if (message.text === 'Working') {
        admitted.resolve();
        await respond.promise;
      }
      return send(message, options);
    };
    const group = { chatKind: 'group' } as const;
    const source = { ...group, mentionsBot: true };
    await f.platform.emit(inbound('source', 'Question', source));
    await admitted.promise;
    for (let i = 0; i < 20; i++)
      await f.platform.emit(inbound(`context-${i}`, 'Context', group));
    for (const text of ['Earlier edit', 'Latest edit'])
      await f.platform.emit(
        inbound('source', text, { ...source, edited: true }),
      );
    respond.resolve();
    await f.gateway.idle();
    assert.equal(runs, 1);
    assert.equal(batches[0]?.length, 22);
    assert.match(
      batches[0]![0]!.content,
      /user edited the original question.*replaces it/,
    );
    assert.deepEqual(
      batches[0]
        ?.filter(({ message }) => message?.id === 'source')
        .map(({ content }) => content),
      ['Latest edit'],
    );
    assert.deepEqual(
      f.platform.sent.map(({ text }) => text),
      ['Working', 'Final answer'],
    );
  },
);

for (const [outboundPush, ending, sent] of [
  ['free', 'silent', ['First', 'Second']],
  ['metered', 'final', ['First', 'Second', 'Final']],
  ['metered', 'silent', ['First', 'Second']],
  ['metered', 'blank', ['First', 'Second']],
  ['none', 'final', ['First', 'Second', 'Final']],
  ['metered', 'abort', []],
] as const) {
  test(
    `${outboundPush} send.message when the result is ${ending}`,
    { timeout: 5_000 },
    async (t) => {
      const queued = Promise.withResolvers<void>();
      const proceed = Promise.withResolvers<void>();
      const f = await fixture(
        t,
        async function* (request) {
          const send = request.tools.find(
            ({ name }) => name === 'send.message',
          )!;
          for (const text of ['First', 'Second']) {
            const result = await send.run({ text });
            if (outboundPush !== 'free')
              assert.deepEqual(result, { queued: true });
          }
          queued.resolve();
          await proceed.promise;
          yield {
            type: 'text.final',
            text:
              ending === 'silent'
                ? 'NO_REPLY: already answered'
                : ending === 'blank'
                  ? ' '
                  : 'Final',
          };
        },
        true,
        { outboundPush },
      );
      if (outboundPush !== 'free') {
        const { platform } = f.platform;
        const send = platform.send.bind(platform);
        platform.send = async (message, options) => {
          if (message.replyTo !== 'source') return send(message, options);
          assert.equal(options?.singleReply, true);
          assert.deepEqual(
            options.parts,
            sent.map((text) => ({ text })),
          );
          assert.equal(message.text, sent.join('\n\n'));
          const parts = [];
          for (const part of options.parts!) {
            assert.ok('text' in part);
            const { text } = part;
            const { messageId } = await send({ ...message, text });
            parts.push({
              messageId,
              metered: outboundPush === 'metered' ? (true as const) : undefined,
              text,
            });
          }
          return { messageId: parts[0]!.messageId, parts };
        };
      }
      await f.platform.emit(inbound('source', 'Question'));
      await queued.promise;
      assert.equal(f.platform.sent.length, outboundPush === 'free' ? 2 : 0);
      const task = f.store.listChatTasks(chat)[0]!;
      if (ending === 'abort') await f.platform.emit(inbound('stop', '/stop'));
      proceed.resolve();
      await f.gateway.idle();
      assert.deepEqual(
        f.platform.sent
          .filter(({ replyTo }) => replyTo === 'source')
          .map(({ text }) => text),
        sent,
      );
      const execution = await f.gateway.admin.task(task.id);
      assert.equal(
        execution?.task.status,
        ending === 'abort' ? 'cancelled' : 'sent',
      );
      assert.equal(
        execution?.outcome?.kind,
        ending === 'abort' ? 'cancelled' : 'delivered',
      );
      if (outboundPush === 'metered' && ending === 'final') {
        const delivery = execution?.events.find(
          (event) => event.kind === 'delivery',
        );
        assert.equal(delivery?.data.metered, true);
      }
    },
  );
}

test(
  'a source edit discards buffered text before a metered reply',
  { timeout: 5_000 },
  async (t) => {
    const queued = Promise.withResolvers<void>();
    let runs = 0;
    const f = await fixture(
      t,
      async function* (request, io) {
        if (++runs === 1) {
          await request.tools
            .find(({ name }) => name === 'send.message')!
            .run({ text: 'Stale buffer' });
          io.contextFinished?.();
          queued.resolve();
          await new Promise<void>((resolve) =>
            request.signal.addEventListener('abort', () => resolve(), {
              once: true,
            }),
          );
          return;
        }
        assert.equal(request.context.at(-1)?.content, 'Edited question');
        yield { type: 'text.final', text: 'Fresh answer' };
      },
      true,
      {
        acceptsSupplements: true,
        outboundPush: 'metered',
        sourceEditDelayMs: 0,
      },
    );
    await f.platform.emit(inbound('source', 'Question'));
    await queued.promise;
    await f.platform.emit(
      inbound('source', 'Edited question', { edited: true }),
    );
    await f.gateway.idle();
    assert.equal(runs, 2);
    assert.deepEqual(
      f.platform.sent.map(({ text }) => text),
      ['Fresh answer'],
    );
  },
);

test(
  'send.progress sends once, coalesces edits and deletes after final delivery',
  { timeout: 5_000 },
  async (t) => {
    const edited = Promise.withResolvers<void>();
    const queued = Promise.withResolvers<void>();
    const calls: { at: number; id?: string; kind: string; text?: string }[] =
      [];
    const f = await fixture(t, async function* (request) {
      const progress = request.tools.find(
        ({ name }) => name === 'send.progress',
      )!;
      for (const text of [
        'Starting\nsearch',
        'Starting search',
        'Reading',
        'Finishing',
      ])
        assert.deepEqual(await progress.run({ text }), { queued: true });
      queued.resolve();
      await edited.promise;
      await progress.run({ text: 'Finishing' });
      yield { type: 'text.final', text: 'Answer' };
    });
    // The throttle grants a call and the adapter runs it in one turn of
    // microtasks, but a busy host can pause the process between the two, which
    // shortens the gap the adapter would measure on the real clock. Holding the
    // clock still until the turn ends lets the adapter record the time the
    // throttle granted, so the gaps below are the throttle's own spacing.
    const realNow = performance.now.bind(performance);
    let heldNow: number | undefined;
    t.mock.method(performance, 'now', () => {
      if (heldNow === undefined) {
        heldNow = realNow();
        process.nextTick(() => (heldNow = undefined));
      }
      return heldNow;
    });
    const { platform } = f.platform;
    platform.capabilities.outboundRate = {
      minIntervalMs: 25,
      editIntervalMs: 40,
    };
    const send = platform.send.bind(platform);
    platform.send = async (message, options) => {
      calls.push({ kind: 'send', text: message.text, at: performance.now() });
      // The edit interval starts once the message is shown, after all four
      // statuses, so they fall within it however slow the host is.
      if (message.text === 'Starting search') await queued.promise;
      return send(message, options);
    };
    platform.editMessage = async (target, { text }) => {
      assert.deepEqual(target, {
        chatId: 'room',
        messageId: 'bot-1',
        threadId: '17',
      });
      calls.push({ kind: 'edit', text, at: performance.now() });
      edited.resolve();
    };
    platform.deleteMessage = async ({ messageId }) => {
      calls.push({ kind: 'delete', id: messageId, at: performance.now() });
    };
    await f.platform.emit(inbound('source', 'Question', { threadId: '17' }));
    await f.gateway.idle();
    assert.deepEqual(
      calls.map(({ kind, text, id }) => [kind, text, id]),
      [
        ['send', 'Starting search', undefined],
        ['edit', 'Finishing', undefined],
        ['send', 'Answer', undefined],
        ['delete', undefined, 'bot-1'],
      ],
    );
    assert.ok(calls[1]!.at - calls[0]!.at >= 39);
    for (let i = 2; i < calls.length; i++)
      assert.ok(calls[i]!.at - calls[i - 1]!.at >= 24);
    const topic = { ...chat, chatId: 'room_17' };
    assert.equal(f.platform.sent[0]?.replyTo, 'source');
    assert.equal(f.store.getMessage(topic, 'bot-1'), undefined);
    const task = f.store.listChatTasks(topic)[0]!;
    const record = await f.gateway.admin.task(task.id);
    assert.deepEqual(
      record?.events
        .filter(({ kind }) => kind === 'progress')
        .map(({ data }) => data),
      [
        { messageId: 'bot-1', text: 'Starting search' },
        { messageId: 'bot-1', text: 'Finishing' },
      ],
    );
  },
);

test(
  'text written before tool calls becomes the progress message',
  { timeout: 5_000 },
  async (t) => {
    const calls: [string, string | undefined][] = [];
    const edited = Promise.withResolvers<void>();
    const f = await fixture(t, async function* () {
      yield { type: 'text.delta', text: 'Checking\nthe docs.' };
      yield { type: 'tool.started', callId: 'a', name: 'lookup' };
      yield {
        type: 'tool.finished',
        callId: 'a',
        name: 'lookup',
        status: 'ok',
      };
      yield { type: 'text.delta', text: 'x'.repeat(200) };
      yield {
        type: 'tool.finished',
        callId: 'b',
        name: 'lookup',
        status: 'ok',
      };
      await edited.promise;
      yield { type: 'text.final', text: 'Answer' };
    });
    const { platform } = f.platform;
    platform.capabilities.outboundRate = {
      minIntervalMs: 0,
      editIntervalMs: 0,
    };
    const send = platform.send.bind(platform);
    platform.send = (message, options) => {
      calls.push(['send', message.text]);
      return send(message, options);
    };
    platform.editMessage = async (_target, { text }) => {
      calls.push(['edit', text]);
      edited.resolve();
    };
    platform.deleteMessage = async ({ messageId }) => {
      calls.push(['delete', messageId]);
    };
    await f.platform.emit(inbound('source', 'Question'));
    await f.gateway.idle();
    assert.deepEqual(calls, [
      ['send', 'Checking the docs.'],
      ['edit', 'x'.repeat(159) + '…'],
      ['send', 'Answer'],
      ['delete', 'bot-1'],
    ]);
  },
);

test(
  'send.progress replaces commentary for the rest of the task',
  { timeout: 5_000 },
  async (t) => {
    const calls: [string, string | undefined][] = [];
    const f = await fixture(t, async function* (request) {
      const progress = request.tools.find(
        ({ name }) => name === 'send.progress',
      )!;
      yield { type: 'text.delta', text: 'Looking it up.' };
      yield { type: 'tool.started', callId: 'x', name: 'lookup' };
      yield {
        type: 'tool.finished',
        callId: 'x',
        name: 'lookup',
        status: 'ok',
      };
      yield { type: 'text.delta', text: 'Dropped for own status.' };
      await progress.run({ text: 'Own status' });
      yield { type: 'text.delta', text: 'More commentary.' };
      yield { type: 'tool.started', callId: 'b', name: 'lookup' };
      yield {
        type: 'tool.finished',
        callId: 'b',
        name: 'lookup',
        status: 'ok',
      };
      yield { type: 'text.final', text: 'Answer' };
    });
    const { platform } = f.platform;
    platform.capabilities.outboundRate = {
      minIntervalMs: 0,
      editIntervalMs: 0,
    };
    const send = platform.send.bind(platform);
    platform.send = (message, options) => {
      calls.push(['send', message.text]);
      return send(message, options);
    };
    platform.editMessage = async (_target, { text }) => {
      calls.push(['edit', text]);
    };
    platform.deleteMessage = async ({ messageId }) => {
      calls.push(['delete', messageId]);
    };
    await f.platform.emit(inbound('source', 'Question'));
    await f.gateway.idle();
    assert.deepEqual(calls, [
      ['send', 'Looking it up.'],
      ['edit', 'Own status'],
      ['send', 'Answer'],
      ['delete', 'bot-1'],
    ]);
  },
);

for (const ending of ['silent', 'error', 'abort', 'rerun'] as const) {
  test(
    `send.progress cleans up on ${ending}`,
    { timeout: 5_000 },
    async (t) => {
      const started = Promise.withResolvers<void>();
      const deleted: string[] = [];
      let runs = 0;
      const f = await fixture(
        t,
        async function* (request) {
          const progress = request.tools.find(
            ({ name }) => name === 'send.progress',
          )!;
          if (++runs === 2) {
            assert.deepEqual(await progress.run({ text: 'Another status' }), {
              skipped: true,
            });
            yield { type: 'text.final', text: 'Edited answer' };
            return;
          }
          await progress.run({ text: 'Working' });
          started.resolve();
          if (ending === 'error') throw new Error('Agent failed');
          if (ending === 'abort' || ending === 'rerun')
            await new Promise<void>((resolve) =>
              request.signal.addEventListener('abort', () => resolve(), {
                once: true,
              }),
            );
          yield { type: 'text.final', text: 'NO_REPLY: no answer' };
        },
        true,
        { acceptsSupplements: true, sourceEditDelayMs: 0 },
      );
      f.platform.platform.editMessage = async () =>
        assert.fail('unexpected edit');
      f.platform.platform.deleteMessage = async ({ messageId }) => {
        deleted.push(messageId);
      };
      await f.platform.emit(inbound('source', 'Question'));
      await started.promise;
      if (ending === 'abort') await f.platform.emit(inbound('stop', '/stop'));
      if (ending === 'rerun')
        await f.platform.emit(
          inbound('source', 'Edited question', { edited: true }),
        );
      await f.gateway.idle();
      assert.deepEqual(deleted, ['bot-1']);
      const task = f.store.listChatTasks(chat)[0]!;
      assert.equal(
        task.status,
        {
          silent: 'completed',
          error: 'failed',
          abort: 'cancelled',
          rerun: 'sent',
        }[ending],
      );
      assert.equal(f.store.getMessage(chat, 'bot-1'), undefined);
    },
  );
}

for (const ending of ['shutdown', 'reload'] as const) {
  test(
    `adapter session aborts before detach on ${ending} during a progress cooldown`,
    { timeout: 5_000 },
    async (t) => {
      const timeout = AbortSignal.timeout.bind(AbortSignal);
      t.mock.method(AbortSignal, 'timeout', (ms: number) =>
        timeout(ms === 15_000 ? 2_000 : ms),
      );
      const throttled = Promise.withResolvers<void>();
      const stopping = Promise.withResolvers<void>();
      const finishStop = Promise.withResolvers<void>();
      const deleted: string[] = [];
      const f = await fixture(t, async function* (request) {
        const progress = request.tools.find(
          ({ name }) => name === 'send.progress',
        )!;
        await progress.run({ text: 'Working' });
        await progress.run({ text: 'Waiting' });
        await new Promise<void>((resolve) =>
          request.signal.addEventListener('abort', () => resolve(), {
            once: true,
          }),
        );
      });
      const { platform, signal: session } = f.platform;
      platform.capabilities.outboundRate = {
        minIntervalMs: 0,
        editIntervalMs: 0,
      };
      platform.editMessage = async () => {
        throttled.resolve();
        throw Object.assign(new Error('Rate limited'), {
          retryAfterMs: 30_000,
        });
      };
      platform.deleteMessage = async ({ messageId }) => {
        deleted.push(messageId);
      };
      const stop = platform.stop.bind(platform);
      platform.stop = async () => {
        stopping.resolve();
        await finishStop.promise;
        await stop();
      };
      await f.platform.emit(inbound('source', 'Question'));
      await throttled.promise;
      const end =
        ending === 'shutdown'
          ? f.gateway.stop()
          : f
              .configure(true, { platform: false })
              .then(() => f.gateway.waitForPlatformDetach(platform.id));
      void end.catch(() => {});
      try {
        await stopping.promise;
        assert.equal(session?.aborted, true);
        await assert.rejects(
          f.platform.emit(inbound('quiesced', 'Old receiver')),
          { name: 'AbortError' },
        );
      } finally {
        finishStop.resolve();
      }
      await end;
      assert.deepEqual(deleted, []);
      assert.ok(
        f.logs.some(({ event }) => event === 'outbound.progress_delete_failed'),
      );
      assert.equal(f.store.getMessage(chat, 'quiesced'), undefined);
    },
  );
}

const pendingInstruction = pendingApprovalResult.instruction;

const mockGitCheck = {
  async runCommand(command: readonly string[]) {
    assert.deepEqual(command, ['git', '--version']);
    return { exitCode: 0, stdout: 'git version 2.0.0', stderr: '' };
  },
};

test(
  'progress deletion waits for cooldown off the task queue and gets a fresh request timeout',
  { timeout: 5_000 },
  async (t) => {
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const throttled = Promise.withResolvers<void>();
    const nextTask = Promise.withResolvers<void>();
    let calls = 0;
    let editAt = 0;
    let deleteAt = 0;
    const f = await fixture(
      t,
      async function* (request) {
        if (++calls === 1) {
          const progress = request.tools.find(
            ({ name }) => name === 'send.progress',
          )!;
          await progress.run({ text: 'Working' });
          await progress.run({ text: 'Waiting' });
          await throttled.promise;
        } else nextTask.resolve();
        yield { type: 'text.final', text: 'NO_REPLY: Finished' };
      },
      true,
      { setup: mockGitCheck },
    );
    t.mock.method(AbortSignal, 'timeout', (ms: number) =>
      timeout(ms === 10_000 ? 40 : ms),
    );
    const { platform } = f.platform;
    platform.capabilities.outboundRate = {
      minIntervalMs: 0,
      editIntervalMs: 0,
    };
    platform.editMessage = async () => {
      editAt = performance.now();
      throttled.resolve();
      throw Object.assign(new Error('Rate limited'), { retryAfterMs: 150 });
    };
    platform.deleteMessage = async ({ messageId }, signal) => {
      assert.equal(messageId, 'bot-1');
      signal?.throwIfAborted();
      deleteAt = performance.now();
    };
    await f.platform.emit(inbound('source', 'Question'));
    await until(
      t,
      () => f.store.listChatTasks(chat)[0]?.status === 'completed',
    );
    await f.platform.emit(inbound('next', 'Next question'));
    await nextTask.promise;
    assert.equal(deleteAt, 0);
    await f.gateway.idle();
    assert.ok(deleteAt - editAt >= 149);
  },
);

test(
  'stopping a task retains the late receipt of its admitted progress send for deletion',
  { timeout: 5_000 },
  async (t) => {
    const admitted = Promise.withResolvers<AbortSignal>();
    const respond = Promise.withResolvers<void>();
    const deleted: string[] = [];
    const f = await fixture(t, async function* (request) {
      assert.deepEqual(
        await request.tools
          .find(({ name }) => name === 'send.progress')!
          .run({ text: 'Working' }),
        { queued: true },
      );
      request.signal.throwIfAborted();
      await new Promise<void>((resolve) =>
        request.signal.addEventListener('abort', () => resolve(), {
          once: true,
        }),
      );
    });
    const { platform } = f.platform;
    const send = platform.send.bind(platform);
    platform.send = async (message, options) => {
      if (message.text === 'Working') {
        admitted.resolve(options!.signal!);
        await respond.promise;
        options?.signal?.throwIfAborted();
      }
      return send(message, options);
    };
    platform.editMessage = async () => {};
    platform.deleteMessage = async ({ messageId }) => {
      deleted.push(messageId);
    };
    await f.platform.emit(inbound('source', 'Question'));
    const active = await admitted.promise;
    await f.platform.emit(inbound('stop', '/stop'));
    assert.equal(f.store.listChatTasks(chat)[0]?.status, 'cancelled');
    assert.equal(active.aborted, false);
    respond.resolve();
    await f.gateway.idle();
    assert.deepEqual(deleted, [
      f.platform.sent.find(({ text }) => text === 'Working')?.messageId,
    ]);
  },
);

test(
  'the outbound limiter releases a stalled adapter call at the hard cap',
  { timeout: 5_000 },
  async (t) => {
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const hardLimit = new AbortController();
    t.mock.method(AbortSignal, 'timeout', (ms: number) =>
      ms === 60_000 ? hardLimit.signal : timeout(ms),
    );
    const rate = new OutboundRate();
    const { platform } = createPlatform();
    const admitted = Promise.withResolvers<AbortSignal>();
    const native = Promise.withResolvers<string>();
    const late = Promise.withResolvers<PromiseSettledResult<string>>();
    const stalled = rate.run(
      platform,
      'room',
      new AbortController().signal,
      (signal) => {
        admitted.resolve(signal);
        return native.promise;
      },
      { timeoutMs: 20, onLateResult: late.resolve },
    );
    const active = await admitted.promise;
    const next = rate.run(
      platform,
      'room',
      new AbortController().signal,
      async () => 'sent',
    );
    await Promise.all([
      assert.rejects(stalled, { name: 'TimeoutError' }),
      delay(30),
    ]);
    assert.equal(active.aborted, true);
    assert.equal(await Promise.race([next, delay(20, 'waiting')]), 'waiting');
    hardLimit.abort();
    assert.equal(await next, 'sent');
    native.resolve('late receipt');
    assert.deepEqual(await late.promise, {
      status: 'fulfilled',
      value: 'late receipt',
    });
  },
);

test(
  'a timed-out intermediate send keeps its place until its late receipt is recorded',
  { timeout: 5_000 },
  async (t) => {
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const deadline = new AbortController();
    const admitted = Promise.withResolvers<void>();
    const callerReturned = Promise.withResolvers<void>();
    const respond = Promise.withResolvers<void>();
    const f = await fixture(
      t,
      async function* (request) {
        const send = request.tools.find(({ name }) => name === 'send.message')!;
        await assert.rejects(send.run({ text: 'Slow update' }));
        callerReturned.resolve();
        yield { type: 'text.final', text: 'Final' };
      },
      true,
      { outboundPush: 'free', setup: mockGitCheck },
    );
    t.mock.method(AbortSignal, 'timeout', (ms: number) =>
      ms === 10_000 ? deadline.signal : timeout(ms),
    );
    const { platform } = f.platform;
    const send = platform.send.bind(platform);
    platform.send = async (message, options) => {
      if (message.text === 'Slow update') {
        admitted.resolve();
        await respond.promise;
        assert.equal(options?.signal?.aborted, true);
      } else if (message.text === 'Final') {
        assert.equal(f.store.getMessage(chat, 'bot-1')?.text, 'Slow update');
      }
      return send(message, options);
    };
    await f.platform.emit(inbound('source', 'Question'));
    await admitted.promise;
    deadline.abort(new DOMException('The operation timed out', 'TimeoutError'));
    await callerReturned.promise;
    await delay(20);
    assert.deepEqual(f.platform.sent, []);
    respond.resolve();
    await f.gateway.idle();
    assert.deepEqual(
      f.platform.sent.map(({ text }) => text),
      ['Slow update', 'Final'],
    );
    const task = f.store.listChatTasks(chat)[0]!;
    assert.equal(task.status, 'sent');
    const record = await f.gateway.admin.task(task.id);
    assert.deepEqual(
      record?.events.flatMap((event) =>
        event.kind === 'delivery' ? [event.data.messageId] : [],
      ),
      ['bot-1', 'bot-2'],
    );
  },
);

test(
  'a partial receipt after the final send deadline is added to history and the finished task',
  { timeout: 5_000 },
  async (t) => {
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    t.mock.method(AbortSignal, 'timeout', (ms: number) =>
      timeout(ms === 30_000 ? 50 : ms),
    );
    const respond = Promise.withResolvers<void>();
    const aborted = Promise.withResolvers<void>();
    const f = await fixture(t, async function* () {
      yield { type: 'text.final', text: 'First and second chunks' };
    });
    const { platform } = f.platform;
    platform.send = async (_message, options) => {
      const signal = options!.signal!;
      await new Promise<void>((resolve) =>
        signal.addEventListener(
          'abort',
          () => {
            aborted.resolve();
            resolve();
          },
          { once: true },
        ),
      );
      await respond.promise;
      throw new SendFailure(
        {
          deliveryUnknown: true,
          parts: [{ messageId: 'first', text: 'First chunk' }],
        },
        signal.reason,
      );
    };
    await f.platform.emit(inbound('source', 'Question'));
    await aborted.promise;
    await f.gateway.idle();
    const task = f.store.listChatTasks(chat)[0]!;
    assert.equal(task.status, 'delivery-unknown');
    assert.ok(f.store.getTaskExecution(task.id));
    respond.resolve();
    await until(t, () => f.store.getMessage(chat, 'first') !== undefined);
    assert.equal(f.store.getMessage(chat, 'first')?.text, 'First chunk');
    assert.equal(f.store.getTask(task.id)?.status, 'delivery-unknown');
    const record = await f.gateway.admin.task(task.id);
    assert.deepEqual(
      record?.events.flatMap((event) =>
        event.kind === 'delivery' ? [event.data.messageId] : [],
      ),
      ['first'],
    );
  },
);

for (const unavailable of ['edit', 'delete', 'metered'] as const) {
  test(`send.progress is omitted with ${unavailable} unavailable`, async (t) => {
    const seen: string[] = [];
    const f = await fixture(
      t,
      async function* (request) {
        seen.push(...request.tools.map(({ name }) => name));
        yield { type: 'text.final', text: 'Answer' };
      },
      true,
      { outboundPush: unavailable === 'metered' ? 'metered' : 'free' },
    );
    if (unavailable !== 'edit')
      f.platform.platform.editMessage = async () => {};
    if (unavailable !== 'delete')
      f.platform.platform.deleteMessage = async () => {};
    await f.platform.emit(inbound('source', 'Question'));
    await f.gateway.idle();
    assert.ok(seen.includes('send.message'));
    assert.ok(!seen.includes('send.progress'));
  });
}

test(
  'task sends honor progress backoff and retry a definitively rejected final reply',
  { timeout: 5_000 },
  async (t) => {
    const throttled = Promise.withResolvers<void>();
    const timestamps = new Map<string, number>();
    const f = await fixture(t, async function* (request) {
      const progress = request.tools.find(
        ({ name }) => name === 'send.progress',
      )!;
      const send = request.tools.find(({ name }) => name === 'send.message')!;
      await progress.run({ text: 'Working' });
      await progress.run({ text: 'Waiting' });
      await throttled.promise;
      await send.run({ text: 'Intermediate' });
      yield { type: 'text.final', text: 'Final' };
    });
    const { platform } = f.platform;
    platform.capabilities.outboundRate = {
      minIntervalMs: 0,
      editIntervalMs: 0,
    };
    platform.editMessage = async () => {
      timestamps.set('edit', performance.now());
      throttled.resolve();
      throw Object.assign(new Error('Rate limited'), { retryAfterMs: 45 });
    };
    platform.deleteMessage = async () => {};
    const send = platform.send.bind(platform);
    platform.send = async (message, options) => {
      if (message.text === 'Final' && !timestamps.has('first final')) {
        timestamps.set('first final', performance.now());
        throw new SendFailure(
          { parts: [], deliveryUnknown: false, retryAfterMs: 45 },
          new Error('Rate limited'),
        );
      }
      timestamps.set(message.text, performance.now());
      return send(message, options);
    };
    await f.platform.emit(inbound('source', 'Question'));
    await f.gateway.idle();
    assert.deepEqual(
      f.platform.sent.map(({ text }) => text),
      ['Working', 'Intermediate', 'Final'],
    );
    assert.ok(timestamps.get('Intermediate')! - timestamps.get('edit')! >= 44);
    assert.ok(timestamps.get('Final')! - timestamps.get('first final')! >= 44);
    assert.equal(f.store.listChatTasks(chat)[0]?.status, 'sent');
  },
);

for (const cutoff of ['final', 'time'] as const) {
  test(
    `group context ends at the ${cutoff} cutoff and excludes unrelated messages`,
    { timeout: 5_000 },
    async (t) => {
      let now = 10_000;
      const entered = Promise.withResolvers<void>();
      const progressed = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      const batches: (readonly ContextBlock[])[] = [];
      const f = await fixture(
        t,
        async function* (request, io) {
          if (request.context.at(-1)?.content !== 'Question') return;
          assert.ok(io.contextSupplements);
          await request.tools
            .find(({ name }) => name === 'send.reaction')!
            .run({ emoji: '👍' });
          entered.resolve();
          for await (const batch of io.contextSupplements(request.signal)) {
            batches.push(batch.blocks);
            batch.delivered();
            break;
          }
          if (cutoff === 'final') {
            await request.tools
              .find(({ name }) => name === 'send.sticker')!
              .run({ fileId: 'progress' });
            io.contextFinished?.();
          }
          progressed.resolve();
          await finish.promise;
          yield { type: 'text.final', text: 'Answer' };
        },
        true,
        { acceptsSupplements: true, now: () => now },
      );
      f.platform.platform.capabilities.reactions = true;
      f.platform.platform.sendReaction = async () => {};
      f.platform.platform.capabilities.stickers = true;
      f.platform.platform.sendSticker = async () => ({ messageId: 'progress' });

      const group = { chatKind: 'group' } as const;
      await f.platform.emit(inbound('private', '/incognito Private', group));
      await f.gateway.idle();
      await f.platform.emit(inbound('earlier', 'Unrelated history', group));
      await f.platform.emit(
        inbound('source', 'Question', { ...group, mentionsBot: true }),
      );
      await entered.promise;
      await f.platform.emit(
        inbound('earlier', 'Unrelated history edit', {
          ...group,
          edited: true,
        }),
      );
      await f.platform.emit(
        inbound('private', 'Private root edit', { ...group, edited: true }),
      );
      await f.platform.emit(
        inbound('unallowed', 'From non-owner', {
          ...group,
          userId: 'stranger',
        }),
      );
      await f.platform.emit(
        inbound('elsewhere', 'Addressed elsewhere', {
          ...group,
          addressedToOther: true,
        }),
      );
      await f.platform.emit(
        inbound('unrelated', 'Replies elsewhere', {
          ...group,
          replyTo: { id: 'earlier' },
        }),
      );
      await f.platform.emit(
        inbound('incognito', 'Private reply', {
          ...group,
          replyTo: { id: 'private' },
        }),
      );
      await f.platform.emit(
        inbound('incognito', 'Private reply edit', { ...group, edited: true }),
      );
      await f.platform.emit(inbound('command', '/status', group));
      await f.platform.emit(
        inbound('album', 'First album item', { ...group, albumId: 'album' }),
      );
      await f.platform.emit(
        inbound('album-part', 'Later album item', {
          ...group,
          albumId: 'album',
        }),
      );
      await progressed.promise;
      assert.deepEqual(
        batches.flatMap((blocks) =>
          blocks.flatMap(({ message }) => (message ? [message.id] : [])),
        ),
        ['album'],
      );
      assert.doesNotMatch(batches[0]![0]!.content, /replaces the earlier text/);
      if (cutoff === 'time') now += 60_001;
      await f.platform.emit(inbound('late', 'Too late', group));
      await f.platform.emit(
        inbound('source', 'Question edited too late', {
          ...group,
          edited: true,
        }),
      );
      await f.platform.emit(
        inbound('album', 'Context edited too late', { ...group, edited: true }),
      );
      finish.resolve();
      await f.gateway.idle();
      assert.equal(
        f.store.getMessage(chat, 'source')?.text,
        'Question edited too late',
      );
      assert.equal(
        f.store.getMessage(chat, 'album')?.text,
        'Context edited too late',
      );
      const task = f.store
        .listChatTasks(chat)
        .find(({ sourceMessageId }) => sourceMessageId === 'source')!;
      assert.deepEqual(
        f.store
          .getTaskExecution(task.id)
          ?.supplements.map(({ messageId }) => messageId),
        ['album'],
      );
    },
  );
}

for (const cap of ['messages', 'characters'] as const) {
  test(
    `group context counts follow-ups and edits toward the ${cap} cap`,
    { timeout: 5_000 },
    async (t) => {
      let now = 10_000;
      const entered = Promise.withResolvers<void>();
      const firstBatch = Promise.withResolvers<void>();
      const nextBatch = Promise.withResolvers<void>();
      const read = Promise.withResolvers<void>();
      const batches: (readonly ContextBlock[])[] = [];
      const f = await fixture(
        t,
        async function* (request, io) {
          assert.ok(io.contextSupplements);
          entered.resolve();
          await read.promise;
          for await (const batch of io.contextSupplements(request.signal)) {
            batches.push(batch.blocks);
            batch.delivered();
            if (batches.length === 2) break;
            firstBatch.resolve();
            await nextBatch.promise;
          }
          yield { type: 'text.final', text: 'Answer' };
        },
        true,
        { acceptsSupplements: true, now: () => now },
      );
      const group = { chatKind: 'group' } as const;
      await f.platform.emit(
        inbound('source', 'Question', { ...group, mentionsBot: true }),
      );
      await entered.promise;
      const limit = cap === 'messages' ? 20 : 2;
      const text = cap === 'messages' ? 'x' : 'x'.repeat(2_000);
      await f.platform.emit(
        inbound('source', text, { ...group, edited: true }),
      );
      for (let i = 0; i < limit; i++)
        await f.platform.emit(inbound(`follow-${i}`, text, group));
      read.resolve();
      await firstBatch.promise;
      assert.equal(batches[0]?.length, limit + 2);
      assert.equal(batches[0]?.[1]?.message?.id, 'source');
      await f.platform.emit(
        inbound('follow-0', 'Small', { ...group, edited: true }),
      );
      now += 60_001;
      nextBatch.resolve();
      await f.gateway.idle();
      assert.deepEqual(
        batches[1]?.map(({ source, trust, content }) => [
          source,
          trust,
          content,
        ]),
        [
          [
            'system',
            'trusted',
            '1 more message was posted; use history.search if needed.',
          ],
        ],
      );
    },
  );
}

test(
  'oldest queued normal task gets its reference context once in the first request',
  { timeout: 5_000 },
  async (t) => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const requests: AgentRequest[] = [];
    const f = await fixture(
      t,
      async function* (request, io) {
        requests.push(request);
        if (requests.length === 1) {
          // No context window: the stream carries only other tasks' actions.
          assert.equal(io.contextFinished, undefined);
          entered.resolve();
          await release.promise;
        }
        yield { type: 'sessionId', sessionId: 'native' };
        yield { type: 'text.final', text: 'Answer' };
      },
      true,
      { acceptsSupplements: true },
    );
    const group = { chatKind: 'group' } as const;
    await f.platform.emit(inbound('limit', '/parallel 1', group));
    await f.platform.emit(inbound('ask', '/ask One-off', group));
    await entered.promise;
    await f.platform.emit(
      inbound('first', 'First question', { ...group, mentionsBot: true }),
    );
    await f.platform.emit(
      inbound('second', 'Second question', { ...group, mentionsBot: true }),
    );
    await f.platform.emit(inbound('follow-up', 'Tokyo', group));
    await f.platform.emit(
      inbound('first', 'Edited first question', { ...group, edited: true }),
    );
    await f.platform.emit(
      inbound('follow-up', 'Osaka', { ...group, edited: true }),
    );
    release.resolve();
    await f.gateway.idle();
    assert.equal(requests.length, 3);
    assert.deepEqual(
      requests[1]!.context
        .slice(-3)
        .map(({ source, message }) => [source, message?.id]),
      [
        ['message', 'first'],
        ['system', undefined],
        ['message', 'follow-up'],
      ],
    );
    assert.deepEqual(
      requests[1]!.context
        .filter(({ message }) =>
          ['first', 'follow-up'].includes(message?.id ?? ''),
        )
        .map(({ content }) => content),
      ['Edited first question', 'Osaka'],
    );
    const first = f.store
      .listChatTasks(chat)
      .find(({ sourceMessageId }) => sourceMessageId === 'first')!;
    assert.deepEqual(
      f.store
        .getTaskExecution(first.id)
        ?.supplements.map(({ messageId }) => messageId),
      ['follow-up'],
    );
    assert.ok(
      !requests[2]!.context.some(({ message }) => message?.id === 'follow-up'),
    );
  },
);

test(
  'unacknowledged group context is retried inside the source task',
  { timeout: 5_000 },
  async (t) => {
    const entered = Promise.withResolvers<void>();
    const requests: AgentRequest[] = [];
    const f = await fixture(
      t,
      async function* (request, io) {
        requests.push(request);
        if (requests.length === 1) {
          entered.resolve();
          assert.ok(io.contextSupplements);
          for await (const batch of io.contextSupplements(request.signal)) {
            assert.equal(batch.blocks.at(-1)?.content, 'Tokyo');
            break;
          }
          yield { type: 'text.final', text: 'Outdated answer' };
        } else {
          yield { type: 'text.final', text: 'Answer for Tokyo' };
        }
        yield { type: 'sessionId', sessionId: 'native' };
      },
      true,
      { acceptsSupplements: true },
    );
    const group = { chatKind: 'group' } as const;
    await f.platform.emit(
      inbound('source', 'Question', { ...group, mentionsBot: true }),
    );
    await entered.promise;
    await f.platform.emit(inbound('follow-up', 'Tokyo', group));
    await f.gateway.idle();
    assert.equal(requests.length, 2);
    assert.equal(requests[1]?.resumeSessionId, 'native');
    assert.deepEqual(
      f.platform.sent.map(({ replyTo, text }) => [replyTo, text]),
      [['source', 'Answer for Tokyo']],
    );
    const [task] = f.store.listChatTasks(chat);
    assert.deepEqual(
      f.store
        .getTaskExecution(task!.id)
        ?.supplements.map(({ messageId, contextOnly }) => [
          messageId,
          contextOnly,
        ]),
      [['follow-up', true]],
    );
  },
);

for (const kind of [
  'btw',
  'scheduled',
  'incognito-thread',
  'unsupported',
] as const) {
  test(`group context skips ${kind} tasks`, { timeout: 5_000 }, async (t) => {
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    let runs = 0;
    const f = await fixture(
      t,
      async function* (request, io) {
        if (request.context.at(-1)?.content === 'Seed') {
          yield { type: 'text.final', text: 'Private answer' };
          return;
        }
        runs++;
        // No context window: the stream carries only other tasks' actions.
        assert.equal(io.contextFinished, undefined);
        entered.resolve();
        await finish.promise;
        yield { type: 'text.final', text: 'Answer' };
      },
      true,
      { acceptsSupplements: kind !== 'unsupported' },
    );
    const group = { chatKind: 'group' } as const;
    if (kind === 'scheduled') {
      await f.platform.emit(inbound('history', 'Earlier message', group));
      const at = Date.now() + 10;
      assert.ok(
        f.store.createSchedule(
          {
            ...chat,
            id: 'group-context-scheduled',
            action: { kind: 'agent', prompt: 'Question' },
            address: { chatId: chat.chatId },
            target: { chatId: chat.chatId },
            trigger: { kind: 'once', at },
            nextDueAt: at,
            status: 'active',
            timezone: 'UTC',
            missed: 'latest',
            createdBy: 'owner',
            deliveryApprovedBy: null,
            mentions: [],
          },
          Infinity,
        ),
      );
    } else if (kind === 'incognito-thread') {
      await f.platform.emit(inbound('seed', '/incognito Seed', group));
      await f.gateway.idle();
      const privateReply = f.platform.sent.at(-1)!;
      await f.platform.emit(
        inbound('source', 'Question', {
          ...group,
          mentionsBot: true,
          replyTo: { id: privateReply.messageId },
        }),
      );
    } else {
      await f.platform.emit(
        inbound('source', kind === 'btw' ? '/btw Question' : 'Question', {
          ...group,
          mentionsBot: true,
        }),
      );
    }
    await entered.promise;
    await f.platform.emit(inbound('follow-up', 'Tokyo', group));
    finish.resolve();
    await f.gateway.idle();
    assert.equal(runs, 1);
    const [task] = f.store.listChatTasks(chat);
    assert.deepEqual(f.store.getTaskExecution(task!.id)?.supplements, []);
  });
}

test(
  'tool execution requires a linked decision for each single request',
  { timeout: 5_000 },
  async (t) => {
    let runCount = 0;
    const f = await fixture(t, async function* (request) {
      runCount++;
      const tool = request.tools[0];
      assert.ok(tool);
      const result = await tool.run(
        { id: 'p' },
        {
          chat: { adapterId: 'forged', chatId: 'other' },
          principal: { adapterId: 'forged', userId: 'forged' },
          signal: request.signal,
          taskId: 'forged',
        },
      );
      yield { type: 'text.final', text: `Tool for ${String(result)}` };
    });

    await f.platform.emit(inbound('allow', '/allowlist add'));
    await f.platform.emit(
      inbound('source', 'use tool', {
        chatKind: 'group',
        mentionsBot: true,
        userId: 'member',
      }),
    );
    await until(t, () => f.platform.sent.length === 2);
    const prompt = f.platform.sent.at(-1);
    assert.match(prompt?.text ?? '', /Approval requested/);
    assert.ok(prompt?.buttons?.[0]);
    assert.deepEqual(
      prompt.buttons.map(({ label }) => label),
      ['Approve', 'Deny'],
    );
    const content = '🔔 Sample text\n你好😀';
    assert.ok(prompt.text.endsWith('\nContent:\n' + content));
    assert.deepEqual(prompt.entities, [
      {
        type: 'pre',
        offset: prompt.text.length - content.length,
        length: content.length,
      },
    ]);
    await f.platform.emit(inbound('unlinked', '好', { chatKind: 'group' }));
    await f.platform.emit(
      inbound('forged', 'yes', {
        chatKind: 'group',
        userId: 'member',
        replyTo: { id: prompt.messageId },
      }),
    );
    assert.equal(f.platform.sent.length, 2);
    await f.platform.emit({
      type: 'callback',
      chatId: chat.chatId,
      userId: 'owner',
      callbackId: prompt.buttons[0].id,
      messageId: prompt.messageId,
    });
    await f.gateway.idle();
    assert.equal(f.platform.sent.at(-1)?.text, 'Tool for member');

    await f.platform.emit(
      inbound('second', 'use again', {
        chatKind: 'group',
        mentionsBot: true,
        userId: 'member',
      }),
    );
    await until(t, () => f.platform.sent.length === 4);
    const second = f.platform.sent.at(-1);
    assert.ok(second?.buttons?.[0]);
    await f.platform.emit(
      inbound('second-approval', 'always', {
        replyTo: { id: second.messageId },
      }),
    );
    await f.gateway.idle();
    assert.equal(runCount, 2);
    assert.equal(f.platform.sent.length, 5);
    assert.equal(f.platform.sent.at(-1)?.text, 'Tool for member');
    assert.deepEqual(
      f.store.listGrants().map(({ mode }) => mode),
      ['once', 'once'],
    );
  },
);

for (const mode of ['reload', 'restart'] as const) {
  test(
    `a pending schedule stays actionable after gateway ${mode}`,
    { timeout: 5_000 },
    async (t) => {
      t.mock.method(Date, 'now', () => Date.parse('2026-11-26T11:59:00+08:00'));
      const f = await fixture(
        t,
        async function* (request) {
          if (request.context.at(-1)?.content !== 'Schedule a reminder') return;
          const tool = request.tools.find(
            ({ name }) => name === 'schedule.create',
          );
          assert.ok(tool);
          await tool.run({
            action: { kind: 'message', text: 'Recurring reminder' },
            trigger: { kind: 'interval', at: Date.now() + 60_000, minutes: 30 },
          });
        },
        true,
        { durable: mode === 'restart' },
      );
      await f.platform.emit(
        inbound('owner-dm', 'Hello', { chatId: 'owner', mentionsBot: false }),
      );
      const topic = {
        chatKind: 'group' as const,
        chatTitle: 'Test group',
        threadId: '8',
      };
      await f.platform.emit(inbound('allow-topic', '/allowlist add', topic));
      await f.platform.emit(
        inbound('original', 'Schedule a reminder', {
          ...topic,
          mentionsBot: true,
          userId: 'member',
        }),
      );
      await until(t, () =>
        f.store.listApprovals().some(({ promptMessageId }) => promptMessageId),
      );
      const [approval] = f.store.listApprovals();
      const prompt = f.platform.sent.find(
        ({ messageId }) => messageId === approval?.promptMessageId,
      );
      assert.ok(approval && prompt?.buttons?.[0]);
      assert.equal(approval.status, 'pending');
      assert.equal(prompt.chatId, chat.chatId);
      assert.equal(prompt.threadId, topic.threadId);
      assert.match(prompt.text, /^Mentions: none$/m);
      assert.ok(
        prompt.text
          .split('\n')
          .includes('When: from today 12:00, every 30 minutes'),
      );
      assert.match(
        prompt.text,
        /^Reason: This will send recurring messages to the group\.$/m,
      );
      const scope = { ...chat, chatId: chat.chatId + '_8' };

      let store = f.store;
      let platform = f.platform;
      let gateway = f.gateway;
      try {
        if (mode === 'reload') {
          await f.reconfigure(false);
          await until(t, () => f.agentStops === 1);
        } else {
          await f.gateway.stop();
          await f.configure(false);
          store = new SqliteStore(f.dbPath);
          platform = createPlatform('restarted');
          gateway = new Gateway({
            log: () => {},
            registry: new PluginRegistry([
              { name: 'test', adapters: { fake: () => platform.platform } },
            ]),
            store,
            workspace: join(f.path, '..'),
          });
          await gateway.start();
        }
        assert.equal(store.getTask(approval.taskId)?.status, 'cancelled');
        assert.equal(store.getApproval(approval.id)?.status, 'pending');
        assert.equal(
          store.getApproval(approval.id)?.expiresAt,
          approval.expiresAt,
        );
        assert.deepEqual(store.listSchedules(scope), []);
        if (mode === 'reload') {
          await platform.emit({
            type: 'callback',
            chatId: prompt.chatId,
            threadId: prompt.threadId,
            userId: 'owner',
            callbackId: prompt.buttons[0].id,
            messageId: prompt.messageId,
          });
        } else {
          await platform.emit(
            inbound('accept-schedule', 'yes', {
              ...topic,
              replyTo: { id: prompt.messageId },
            }),
          );
        }
        const [schedule] = store.listSchedules(scope);
        assert.ok(schedule);
        assert.equal(schedule.createdBy, 'member');
        assert.equal(schedule.deliveryApprovedBy, 'owner');
        assert.equal(store.getApproval(approval.id)?.status, 'approved');
        assert.equal(
          platform.feedback.at(-1)?.pre?.length,
          'Recurring reminder'.length,
        );
        const outcome = platform.sent.at(-1);
        assert.equal(
          outcome?.text,
          `Schedule #${schedule.id.slice(0, 6)} was created. It runs from today 12:00, every 30 minutes.`,
        );
        assert.equal(outcome?.chatId, chat.chatId);
        assert.equal(outcome?.threadId, '8');
        assert.equal(outcome?.replyTo, 'original');
        await platform.emit(
          inbound('repeated-decision', 'yes', {
            ...topic,
            replyTo: { id: prompt.messageId },
          }),
        );
        assert.equal(store.listSchedules(scope).length, 1);
        assert.equal(store.listGrants().length, 1);
      } finally {
        if (gateway !== f.gateway) {
          await gateway.stop();
          store.close();
        }
      }
    },
  );
}

test(
  'schedule expiry edits the approval prompt, notifies the original topic and rejects late presses',
  { timeout: 5_000 },
  async (t) => {
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const due = now + 30_000;
    const f = await fixture(
      t,
      async function* (request) {
        if (request.context.at(-1)?.content !== 'Schedule a reminder') return;
        const tool = request.tools.find(
          ({ name }) => name === 'schedule.create',
        );
        assert.ok(tool);
        await assert.rejects(
          tool.run({
            action: { kind: 'message', text: 'Reminder' },
            trigger: { kind: 'interval', at: due, minutes: 30 },
          }),
          /一直沒等到確認，先幫你取消了，需要的話再跟我說一次就好/,
        );
        yield { type: 'text.final', text: '' };
      },
      true,
      { locale: 'zh-TW', reactions: true },
    );
    await f.platform.emit(inbound('owner-dm', 'Hello', { chatId: 'owner' }));
    const topic = { chatKind: 'group' as const, threadId: '8' };
    await f.platform.emit(inbound('allow-topic', '/allowlist add', topic));
    await f.platform.emit(
      inbound('original', 'Schedule a reminder', {
        ...topic,
        mentionsBot: true,
        userId: 'member',
      }),
    );
    await until(t, () => f.platform.reactions.length === 1);
    const original = { chatId: chat.chatId, messageId: 'original' };
    assert.deepEqual(f.platform.reactions, [
      { ...original, status: 'pending' },
    ]);
    const [approval] = f.store.listApprovals();
    assert.ok(approval?.continuation?.kind === 'schedule');
    const prompt = f.platform.sent.find(
      ({ messageId }) => messageId === approval.promptMessageId,
    );
    assert.ok(prompt?.buttons?.[0]);
    const ref = approval.continuation.change.schedule.id.slice(0, 6);
    assert.equal(approval.expiresAt, due);
    assert.equal(prompt.chatId, chat.chatId);
    assert.equal(prompt.threadId, topic.threadId);
    now = due;
    await until(t, () =>
      f.platform.sent.some(
        ({ text }) =>
          text ===
          `排程 #${ref} 一直沒等到確認，先幫你取消了，需要的話再跟我說一次就好`,
      ),
    );
    const notice = f.platform.sent.at(-1);
    assert.equal(notice?.chatId, chat.chatId);
    assert.equal(notice?.threadId, '8');
    assert.equal(notice?.replyTo, 'original');
    assert.deepEqual(f.platform.reactions.at(-1), {
      ...original,
      status: 'none',
    });
    assert.equal(f.store.getApproval(approval.id)?.status, 'expired');
    assert.ok(f.trace.recent.some(({ name }) => name === 'approval.expired'));
    const [edit] = f.platform.feedback;
    assert.equal(edit?.chatId, prompt.chatId);
    assert.equal(edit?.messageId, prompt.messageId);
    assert.equal(edit?.prompt, prompt.text);
    assert.equal(edit?.decisionText, '⌛ 已逾時');

    await f.platform.emit({
      type: 'callback',
      chatId: prompt.chatId,
      threadId: prompt.threadId,
      userId: 'owner',
      callbackId: prompt.buttons[0].id,
      messageId: prompt.messageId,
      queryId: 'late',
    });
    await f.gateway.idle();
    const [, late] = f.platform.feedback;
    assert.equal(late?.notice, '已逾時');
    assert.equal(late?.queryId, 'late');
    assert.equal(late?.decisionText, undefined);
    assert.equal(f.platform.sent.at(-1), notice);
    assert.deepEqual(f.store.listGrants(), []);
    assert.deepEqual(f.store.listSchedules({ ...chat, chatId: 'room_8' }), []);
  },
);

test('declining a schedule in the owner DM sends the outcome to the requesting topic', async (t) => {
  const f = await fixture(
    t,
    async function* (request) {
      if (request.context.at(-1)?.content !== 'Schedule a reminder') return;
      await assert.rejects(
        request.tools
          .find(({ name }) => name === 'schedule.create')!
          .run({
            action: { kind: 'message', text: 'Reminder' },
            trigger: { kind: 'once', at: Date.now() + 60_000 },
            needsApproval: true,
          }),
        /The schedule could not be saved/,
      );
    },
    true,
    { locale: 'zh-TW', reactions: true },
  );
  await f.platform.emit(inbound('owner-dm', 'Hello', { chatId: 'owner' }));
  const topic = { chatKind: 'group' as const, threadId: '8' };
  await f.platform.emit(inbound('allow-topic', '/allowlist add', topic));
  await f.platform.emit(
    inbound('request', 'Schedule a reminder', {
      ...topic,
      mentionsBot: true,
      userId: 'member',
    }),
  );
  await until(t, () =>
    f.store.listApprovals().some(({ promptMessageId }) => promptMessageId),
  );
  const [approval] = f.store.listApprovals();
  assert.equal(approval?.resource.type, 'schedule');
  const ref = approval.resource.id.slice(0, 6);
  const card = f.platform.sent.find(({ approval }) => approval);
  assert.equal(card?.chatId, 'owner');
  await f.platform.emit(
    inbound('decision', 'deny', {
      chatId: card.chatId,
      replyTo: { id: card.messageId },
    }),
  );
  await f.gateway.idle();
  const replies = f.platform.sent.filter(
    ({ replyTo }) => replyTo === 'request',
  );
  assert.deepEqual(
    replies.map(({ chatId, text, threadId }) => ({ chatId, text, threadId })),
    [
      {
        chatId: chat.chatId,
        text: `排程 #${ref} 這次先不排入喔，有需要的話可以調整一下再跟我說～`,
        threadId: topic.threadId,
      },
    ],
  );
});

test(
  'a metered platform without buttons accepts a quoted text approval',
  { timeout: 5_000 },
  async (t) => {
    const calls: unknown[] = [];
    const f = await fixture(
      t,
      async function* (request) {
        const tool = request.tools.find(({ name }) => name === 'scoped_tool');
        assert.ok(tool);
        await tool.run({ id: 'text-approval' });
      },
      true,
      {
        outboundPush: 'metered',
        onScopedTool: (args, userId) => calls.push({ args, userId }),
      },
    );
    f.platform.platform.capabilities.inlineButtons = false;
    const group = { chatKind: 'group' as const };
    await f.platform.emit(
      inbound('allow-text-approval', '/allowlist add', group),
    );
    await f.platform.emit(
      inbound('request-text-approval', 'Use the scoped tool', {
        ...group,
        mentionsBot: true,
        userId: 'member',
      }),
    );
    await until(t, () =>
      f.store.listApprovals().some(({ promptMessageId }) => promptMessageId),
    );
    const prompt = f.platform.sent.find(({ approval }) => approval);
    assert.ok(prompt);
    assert.equal(prompt.buttons, undefined);
    assert.match(prompt.text, /Reply directly.*approve.*deny/);
    await f.platform.emit(
      inbound('approve-by-quote', 'approve', {
        ...group,
        replyTo: { id: prompt.messageId },
      }),
    );
    await f.gateway.idle();
    assert.deepEqual(calls, [
      { args: { id: 'text-approval' }, userId: 'member' },
    ]);
  },
);

test(
  'a detached framework tool runs once with the original arguments and requester',
  { timeout: 5_000 },
  async (t) => {
    const calls: unknown[] = [];
    const f = await fixture(
      t,
      async function* (request) {
        const tool = request.tools.find(({ name }) => name === 'scoped_tool');
        assert.ok(tool);
        await tool.run({ id: 'original-scope' });
      },
      true,
      { onScopedTool: (args, userId) => calls.push({ args, userId }) },
    );
    const group = { chatKind: 'group' as const };
    await f.platform.emit(inbound('allow-tools', '/allowlist add', group));
    await f.platform.emit(
      inbound('use-tool', 'Use the scoped tool', {
        ...group,
        mentionsBot: true,
        userId: 'member',
      }),
    );
    await until(t, () =>
      f.store.listApprovals().some(({ promptMessageId }) => promptMessageId),
    );
    const [approval] = f.store.listApprovals();
    assert.ok(approval?.promptMessageId);
    await f.platform.emit(inbound('disable-trigger', '/trigger off', group));
    await f.configure(false);
    await until(t, () => f.agentStops === 1);
    const replyTo = approval.promptMessageId;
    assert.equal(f.store.getApproval(approval.id)?.status, 'pending');
    await f.platform.emit(
      inbound('tool-yes', 'yes', {
        ...group,
        repliesToBot: true,
        replyTo: { id: replyTo },
      }),
    );
    await f.platform.emit(
      inbound('tool-yes-again', 'yes', { ...group, replyTo: { id: replyTo } }),
    );
    assert.deepEqual(calls, [
      { args: { id: 'original-scope' }, userId: 'member' },
    ]);
    assert.equal(f.platform.sent.at(-1)?.text, 'The action is complete.');
    assert.equal(f.platform.sent.at(-1)?.replyTo, 'use-tool');
    assert.equal(f.store.getChat(chat)?.triggerMode, 'off');
  },
);

for (const mode of ['reaction', 'fallback', 'answer'] as const) {
  test(
    `a generic approval timeout returns pending and the turn continues with ${mode} feedback`,
    { timeout: 5_000 },
    async (t) => {
      const wait = new AbortController();
      const timeout = AbortSignal.timeout;
      t.mock.method(AbortSignal, 'timeout', (ms: number) =>
        ms === 120_000 ? wait.signal : timeout(ms),
      );
      let toolResult: unknown;
      let aborted: boolean | undefined;
      const f = await fixture(
        t,
        async function* (request) {
          const tool = request.tools.find(({ name }) => name === 'scoped_tool');
          assert.ok(tool);
          if (mode === 'answer')
            yield { type: 'text.final', text: 'The independent answer is 42.' };
          toolResult = await tool.run({ id: 'test' });
          aborted = request.signal.aborted;
          yield {
            type: 'text.final',
            text: 'That part is waiting for confirmation.',
          };
        },
        true,
        {
          plugins:
            mode === 'answer'
              ? [
                  {
                    name: 'tool-result-hook',
                    hooks: {
                      'tool.after': {
                        mode: 'sync',
                        timeoutMs: 200,
                        run: () => delay(10),
                      },
                    },
                  },
                ]
              : undefined,
          reactions:
            mode === 'fallback'
              ? undefined
              : async (_, status) => {
                  if (mode === 'reaction' && status === 'pending')
                    throw new Error('Reaction unavailable');
                },
        },
      );
      await f.platform.emit(inbound('original', 'Use the scoped tool'));
      await until(t, () =>
        f.store.listApprovals().some(({ promptMessageId }) => promptMessageId),
      );
      const [approval] = f.store.listApprovals();
      assert.ok(approval?.promptMessageId);
      assert.equal(f.platform.sent.length, 1);
      const original = { chatId: chat.chatId, messageId: 'original' };
      if (mode !== 'fallback')
        assert.deepEqual(f.platform.reactions, [
          { ...original, status: 'pending' },
        ]);
      wait.abort();
      await f.gateway.idle();
      assert.equal(aborted, false);
      assert.deepEqual(toolResult, {
        pending: true,
        summary: 'The requested action will go ahead once confirmed.',
        instruction: pendingInstruction,
      });
      assert.deepEqual(
        f.platform.sent.slice(1).map(({ text }) => text),
        ['That part is waiting for confirmation.'],
      );
      assert.equal(f.store.getApproval(approval.id)?.status, 'pending');
      if (mode === 'reaction') {
        assert.ok(
          f.logs.some(({ event }) => event === 'approval.reaction_failed'),
        );
        assert.ok(
          f.trace.recent.some(
            ({ name, status }) =>
              name === 'approval.reaction' && status === 'error',
          ),
        );
      }
      await f.platform.emit(
        inbound('deny', 'deny', { replyTo: { id: approval.promptMessageId } }),
      );
      assert.equal(f.store.getApproval(approval.id)?.status, 'denied');
      assert.deepEqual(
        f.platform.reactions,
        mode === 'fallback'
          ? []
          : [
              { ...original, status: 'pending' },
              { ...original, status: 'denied' },
            ],
      );
      assert.equal(
        f.platform.sent.at(-1)?.text,
        'Not going ahead this time — feel free to adjust it and ask me again.',
      );
    },
  );
}

test(
  'a platform can detach and reattach while the gateway remains running',
  { timeout: 5_000 },
  async (t) => {
    const f = await fixture(t, async function* () {
      yield await Promise.resolve({ type: 'text.final', text: 'answer' });
    });
    await f.reconfigure(true, { platform: false });
    await assert.rejects(
      f.platform.emit(inbound('detached', 'cannot arrive')),
      /adapter attached/,
    );
    assert.equal(f.agentStarts, 1);
    assert.equal(f.agentStops, 0);

    await f.reconfigure(true);
    await until(t, () => f.platform.starts === 2);
    await f.platform.emit(inbound('reattached', 'can arrive'));
    await f.gateway.idle();
    assert.equal(f.platform.sent.at(-1)?.text, 'answer');
  },
);

test(
  'supplements still reach an agent that cannot read them while streaming',
  { timeout: 5_000 },
  async (t) => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const requests: AgentRequest[] = [];
    const f = await fixture(t, async function* (request) {
      requests.push(request);
      if (requests.length === 1) {
        entered.resolve();
        await release.promise;
      }
      yield { type: 'sessionId', sessionId: 'native' };
      yield {
        type: 'text.final',
        text: requests.length === 1 ? 'First' : 'Supplement',
      };
    });
    await f.platform.emit(inbound('original', 'original'));
    await entered.promise;
    await f.platform.emit(
      inbound('supplement', 'more detail', { replyTo: { id: 'original' } }),
    );
    release.resolve();
    await f.gateway.idle();
    assert.equal(requests[1]?.resumeSessionId, 'native');
    assert.deepEqual(
      requests[1]?.context
        .filter(({ source }) => source === 'message')
        .map((block) => block.content),
      ['more detail'],
    );
    assert.deepEqual(
      requests[1]?.context.filter(isStableInstruction),
      requests[0]?.context.filter(isStableInstruction),
    );
    assert.deepEqual(
      f.platform.sent.map((message) => message.text),
      ['First\n\nSupplement'],
    );
    await f.trace.flush();
    const [task] = f.store.listChatTasks(chat);
    const record = await f.gateway.admin.task(task!.id);
    assert.deepEqual(
      record?.task.agentRuns?.map(({ prompt }) => [
        prompt?.resumed,
        prompt?.historyChars,
        prompt?.newChars,
      ]),
      [
        [false, 0, 'original'.length],
        [true, 0, 'more detail'.length],
      ],
    );
  },
);

test(
  'topic history, workspaces and approvals stay scoped while edits update text',
  { timeout: 5_000 },
  async (t) => {
    const requests: AgentRequest[] = [];
    let approvals = 0;
    const f = await fixture(t, async function* (request, io) {
      requests.push(request);
      if (request.context.at(-1)?.content === 'approve something') {
        const approved = await io.requestApproval({
          action: 'test.topic',
          resource: { type: 'global' },
        });
        if (approved) approvals++;
      }
      yield { type: 'text.final', text: 'answer' };
    });
    const room = {
      chatId: '-1001',
      chatKind: 'supergroup' as const,
      mentionsBot: true,
    };
    await f.platform.emit(
      inbound('info', 'old text', {
        ...room,
        threadId: '7',
        userId: 'member',
        mentionsBot: false,
      }),
    );
    await f.platform.emit(
      inbound('info', 'edited text', {
        ...room,
        threadId: '7',
        edited: true,
        userId: 'member',
      }),
    );
    await f.platform.emit(
      inbound('info', 'second topic', {
        ...room,
        threadId: '8',
        userId: 'member',
        mentionsBot: false,
      }),
    );
    assert.equal(requests.length, 0);
    await f.platform.emit(
      inbound('source', 'approve something', { ...room, threadId: '7' }),
    );
    await until(t, () => f.platform.sent.length === 1);
    const prompt = f.platform.sent[0];
    assert.ok(prompt?.buttons?.[0]);
    const callback = {
      type: 'callback' as const,
      chatId: room.chatId,
      userId: 'owner',
      messageId: prompt.messageId,
      callbackId: prompt.buttons[0].id,
    };
    await f.platform.emit({ ...callback, threadId: '8' });
    assert.equal(approvals, 0);
    await f.platform.emit({ ...callback, threadId: '7' });
    await f.gateway.idle();
    assert.equal(approvals, 1);
    await f.platform.emit(
      inbound('source', 'next one', { ...room, threadId: '8' }),
    );
    await f.gateway.idle();

    assert.ok(requests[0]?.workdir.endsWith('/-1001_7'));
    assert.ok(requests[1]?.workdir.endsWith('/-1001_8'));
    assert.ok(
      requests[0]?.context.some((block) => block.content === 'edited text'),
    );
    assert.equal(
      requests[0]?.context.some((block) =>
        ['old text', 'second topic'].includes(block.content),
      ),
      false,
    );
    assert.ok(
      requests[1]?.context.some((block) => block.content === 'second topic'),
    );
    assert.equal(
      requests[1]?.context.some((block) => block.content === 'edited text'),
      false,
    );
    assert.deepEqual(
      f.platform.sent.map((message) => [message.chatId, message.threadId]),
      [
        ['-1001', '7'],
        ['-1001', '7'],
        ['-1001', '8'],
      ],
    );
  },
);

test(
  'approval images ride on a captioned card, go before the card, or fall back to text',
  { timeout: 10_000 },
  async (t) => {
    const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]);
    const image = {
      data: jpeg,
      mime: 'image/jpeg' as const,
      path: '.tsugimori/browser/test-approval.jpg',
    };
    const f = await fixture(t, async function* (request, io) {
      const mode = request.context.at(-1)!.content;
      await io.requestApproval({
        action: 'test.image',
        description: 'https://x.com · Click · Post',
        image:
          mode === 'capture failed' ? { failed: 'capture-timeout' } : image,
        liveAction: true,
        resource: { type: 'global' },
      });
      yield { type: 'text.final', text: 'done' };
    });
    const { platform } = f.platform;
    const order: string[] = [];
    const uploads: ImageUpload[] = [];
    const sendOptions: Parameters<PlatformAdapter['send']>[1][] = [];
    let imageResult: 'delivered' | 'queued' | 'fail' = 'delivered';
    platform.sendImage = async (upload) => {
      uploads.push(upload);
      order.push('image');
      if (imageResult === 'fail') throw new Error('upload rejected');
      if (imageResult === 'queued')
        return { id: `queued-${uploads.length}`, queued: true };
      const messageId = `photo-${uploads.length}`;
      return {
        messageId,
        parts: [{ messageId, text: upload.caption ?? '[image]' }],
      };
    };
    const send = platform.send.bind(platform);
    platform.send = (message, options) => {
      if (message.approval) {
        order.push('card');
        sendOptions.push(options);
      }
      return send(message, options);
    };
    const cards = () => f.platform.sent.filter(({ approval }) => approval);
    const decide = async (
      messageId: string,
      buttons: OutboundMessage['buttons'],
      choice: 'once' | 'deny',
    ) => {
      const button = buttons?.find(({ id }) =>
        id.startsWith(`approval:${choice}:`),
      );
      assert.ok(button);
      await f.platform.emit({
        type: 'callback',
        chatId: chat.chatId,
        userId: 'owner',
        messageId,
        callbackId: button.id,
      });
      await f.gateway.idle();
    };
    const skipped = () =>
      f.logs
        .filter(({ event }) => event === 'approval.image_skipped')
        .map(({ reason }) => reason);

    // A platform that puts buttons on photos sends one captioned card.
    platform.capabilities.images = {
      buttons: true,
      maxBytes: 1024,
      maxCaption: 1024,
    };
    await f.platform.emit(inbound('caption', 'caption'));
    await until(t, () => uploads.length === 1);
    const photo = uploads[0]!;
    assert.deepEqual(Buffer.from(photo.file.bytes), Buffer.from(jpeg));
    assert.equal(photo.file.mime, 'image/jpeg');
    assert.equal(photo.approval, true);
    assert.match(photo.caption ?? '', /https:\/\/x\.com · Click · Post/);
    assert.ok(photo.buttons?.length);
    assert.equal(cards().length, 0);
    await until(t, () =>
      Boolean(f.store.findApprovalByPrompt(chat, 'photo-1')),
    );
    const record = f.store.findApprovalByPrompt(chat, 'photo-1');
    assert.equal(record?.imagePath, image.path);
    assert.equal(record?.promptFormat?.image, true);
    await decide('photo-1', photo.buttons, 'once');
    const edited = f.platform.feedback.at(-1);
    assert.equal(edited?.messageId, 'photo-1');
    assert.equal(edited?.image, true);
    assert.equal(edited?.decision, 'approve');
    assert.equal(edited?.prompt, photo.caption);

    // Without buttons on photos, the image goes first and the card follows.
    platform.capabilities.images = { maxBytes: 1024, maxCaption: 1024 };
    order.length = 0;
    await f.platform.emit(inbound('separate', 'separate'));
    await until(t, () => cards().length === 1);
    assert.deepEqual(order, ['image', 'card']);
    assert.equal(uploads[1]?.caption, undefined);
    assert.equal(uploads[1]?.buttons, undefined);
    assert.equal(uploads[1]?.approval, undefined);
    const separate = cards()[0]!;
    assert.match(separate.text, /Click · Post/);
    assert.equal(sendOptions.at(-1)?.media, undefined);
    await until(t, () =>
      Boolean(f.store.findApprovalByPrompt(chat, separate.messageId)),
    );
    assert.equal(
      f.store.findApprovalByPrompt(chat, separate.messageId)?.promptFormat
        ?.image,
      undefined,
    );
    await decide(separate.messageId, separate.buttons, 'deny');
    assert.equal(f.platform.feedback.at(-1)?.image, undefined);

    // A batching platform sends the queued image and the card together.
    platform.capabilities.images = { maxBytes: 1024, queued: true };
    imageResult = 'queued';
    order.length = 0;
    await f.platform.emit(inbound('batched', 'batched'));
    await until(t, () => cards().length === 2);
    assert.deepEqual(order, ['image', 'card']);
    const batched = cards()[1]!;
    const handle = { id: 'queued-3', queued: true };
    assert.deepEqual(sendOptions.at(-1)?.media, [handle]);
    assert.deepEqual(sendOptions.at(-1)?.parts, [
      { media: handle },
      { text: batched.text },
    ]);
    await decide(batched.messageId, batched.buttons, 'deny');

    // A missing screenshot or a failed upload still sends the text card.
    platform.capabilities.images = {
      buttons: true,
      maxBytes: 1024,
      maxCaption: 1024,
    };
    imageResult = 'delivered';
    await f.platform.emit(inbound('no-image', 'capture failed'));
    await until(t, () => cards().length === 3);
    assert.equal(uploads.length, 3);
    await decide(cards()[2]!.messageId, cards()[2]!.buttons, 'deny');
    imageResult = 'fail';
    await f.platform.emit(inbound('upload-failed', 'upload failed'));
    await until(t, () => cards().length === 4);
    assert.equal(uploads.length, 4);
    assert.match(cards()[3]!.text, /Click · Post/);
    await decide(cards()[3]!.messageId, cards()[3]!.buttons, 'deny');
    assert.deepEqual(skipped(), ['capture-timeout', 'send-failed']);
  },
);

test(
  'approval cards show paths relative to the chat, workspace or basename',
  { timeout: 5_000 },
  async (t) => {
    const f = await fixture(t, async function* (request, io) {
      const path = request.context.at(-1)!.content;
      await io.requestApproval({
        action: 'test.file',
        description: (displayPath) => `Target: ${displayPath(path)}`,
        resource: { type: 'path', path },
      });
    });
    const workspace = await realpath(dirname(f.path));
    const workdir = join(workspace, 'chats', adapterId, chat.chatId);
    const group = { chatKind: 'group' as const };
    await f.platform.emit(inbound('allow-paths', '/allowlist add', group));
    const cases = [
      [join(workdir, 'rules', 'short-replies.md'), 'rules/short-replies.md'],
      [join(workspace, 'AGENTS.md'), 'AGENTS.md'],
      [
        join(workdir + '-other', 'rules', 'other.md'),
        `chats/${adapterId}/${chat.chatId}-other/rules/other.md`,
      ],
      [join(workspace + '-other', 'private', 'notes.md'), 'notes.md'],
    ] as const;
    const cards = () => f.platform.sent.filter(({ approval }) => approval);
    for (const [index, [path, displayed]] of cases.entries()) {
      await f.platform.emit(
        inbound(`path-${index}`, path, { ...group, mentionsBot: true }),
      );
      await until(t, () => cards().length === index + 1);
      const card = cards().at(-1)!;
      assert.ok(
        card.text.split('\n').includes(`Path: ${displayed}`),
        card.text,
      );
      assert.ok(card.text.endsWith(`Target: ${displayed}`), card.text);
      assert.equal(card.text.includes(workspace), false);
      await until(t, () =>
        Boolean(f.store.findApprovalByPrompt(chat, card.messageId)),
      );
      assert.deepEqual(
        f.store.findApprovalByPrompt(chat, card.messageId)?.resource,
        {
          type: 'path',
          path,
        },
      );
      await f.platform.emit({
        type: 'callback',
        chatId: card.chatId,
        messageId: card.messageId,
        callbackId: card.buttons![1]!.id,
        userId: 'owner',
      });
      await f.gateway.idle();
    }
  },
);

test(
  'history tools scope reads and searches to the task topic and page through original text',
  { timeout: 5_000 },
  async (t) => {
    let checked: Promise<void> | undefined;
    const f = await fixture(t, async function* (request) {
      checked = verify(request);
      await checked;
      yield { type: 'text.final', text: 'History inspected' };
    });
    const room = { chatId: '-1001', chatKind: 'group', threadId: '7' } as const;
    const topic = { adapterId, chatId: '-1001_7' };
    const original = `${'x'.repeat(6_000)} NeedLE%_ at the end ${'y'.repeat(450)} VARIANT`;
    const oversized = '😀"\n'.repeat(13_000);
    const firstTime = Date.UTC(2026, 0, 1, 17);
    let now = firstTime;
    t.mock.method(Date, 'now', () => now);
    await f.platform.emit(
      inbound('first', original, {
        ...room,
        userId: 'member',
        userDisplay: 'Jamie',
      }),
    );
    now += 1_000;
    await f.platform.emit(
      inbound('other-topic', 'needle%_ in a different topic', {
        ...room,
        threadId: '8',
      }),
    );
    await f.platform.emit(
      inbound('other-chat', 'needle%_ in a different group', {
        ...room,
        chatId: '-1002',
      }),
    );
    await f.platform.emit(
      inbound('dm', 'needle%_ in a DM', { chatId: 'member', userId: 'member' }),
    );
    const otherAdapter = { ...topic, adapterId: 'fake:other' };
    const foreign = f.store.recordInbound(
      { ...otherAdapter, kind: 'group', title: null },
      { adapterId: otherAdapter.adapterId, userId: 'member', display: null },
      {
        ...otherAdapter,
        direction: 'inbound',
        messageId: 'foreign',
        userId: 'member',
        threadId: '7',
        replyTo: null,
        text: 'needle%_ on another adapter',
        raw: null,
      },
    )!;
    await f.platform.emit(inbound('deleted', 'needle%_ removed', room));
    await f.platform.emit({ type: 'delete', ...room, messageId: 'deleted' });
    await f.platform.emit(inbound('large', oversized, room));
    await f.platform.emit(
      inbound('literal', 'needlexy without punctuation', room),
    );
    f.store.recordOutbound({
      ...topic,
      direction: 'outbound',
      messageId: 'sent',
      replyTo: null,
      threadId: '7',
      userId: null,
      text: 'Another needle%_ match',
      raw: null,
    });

    const first = f.store.getMessage(topic, 'first')!.seq;
    const large = f.store.getMessage(topic, 'large')!.seq;
    const literal = f.store.getMessage(topic, 'literal')!.seq;
    const sent = f.store.getMessage(topic, 'sent')!.seq;
    const deleted = f.store.getMessage(topic, 'deleted')!.seq;
    const otherChat = f.store.getMessage(
      { adapterId, chatId: '-1002_7' },
      'other-chat',
    )!.seq;
    const verify = async (request: AgentRequest) => {
      const search = request.tools.find(
        ({ name }) => name === 'history.search',
      );
      const read = request.tools.find(({ name }) => name === 'history.read');
      assert.ok(search && read);
      interface Page {
        continuation?: { offset: number; seq: number };
        messages: {
          direction: string;
          displayName: string | null;
          matched?: string[];
          seq: number;
          text: string;
          textOffset?: number;
          time: string;
          userId: string | null;
        }[];
        missing?: number[];
        next?: {
          beforeSeq?: number;
          offset?: number;
          seq?: number;
          seqs?: number[];
        };
        truncated: boolean;
        trust: string;
      }
      const query = { query: 'needle%_', limit: 1 };
      const newest = (await search.run(query)) as Page;
      assert.equal(newest.trust, 'untrusted');
      assert.equal(newest.truncated, false);
      assert.equal(newest.messages[0]?.seq, sent);
      assert.equal(newest.messages[0]?.direction, 'outbound');
      assert.equal(newest.messages[0]?.userId, null);
      assert.deepEqual(newest.messages[0]?.matched, ['needle%_']);
      assert.ok(newest.next);
      const older = (await search.run({ ...query, ...newest.next })) as Page;
      assert.equal(older.next, undefined);
      assert.deepEqual(
        older.messages.map(({ seq }) => seq),
        [first],
      );
      assert.match(older.messages[0]!.text, /NeedLE%_ at the end/);
      assert.deepEqual(older.messages[0]?.matched, ['needle%_']);
      const bySender = (await search.run({
        query: 'needle%_',
        userId: 'member',
      })) as Page;
      assert.deepEqual(bySender.messages, older.messages);
      const byTime = (await search.run({
        query: 'needle%_',
        fromTime: firstTime,
        toTime: firstTime,
      })) as Page;
      assert.deepEqual(byTime.messages, older.messages);
      await assert.rejects(
        search.run({ ...query, limit: 51 }),
        /Invalid tool arguments/,
      );
      await assert.rejects(
        search.run({ ...query, chatId: room.chatId }),
        /Invalid tool arguments/,
      );
      const terms = ['variant', 'needle%_', 'PUNCTUATION'];
      const any = (await search.run({ query: terms, limit: 2 })) as Page;
      assert.deepEqual(
        any.messages.map(({ seq, matched }) => [seq, matched]),
        [
          [sent, ['needle%_']],
          [literal, ['PUNCTUATION']],
        ],
      );
      assert.deepEqual(any.next, { beforeSeq: literal });
      const anyOlder = (await search.run({
        query: terms,
        ...any.next,
      })) as Page;
      assert.deepEqual(
        anyOlder.messages.map(({ seq, matched }) => [seq, matched]),
        [[first, ['variant', 'needle%_']]],
      );
      assert.equal(anyOlder.next, undefined);
      const all = (await search.run({
        query: ['variant', 'NEEDLE%_'],
        match: 'all',
      })) as Page;
      assert.deepEqual(
        all.messages.map(({ seq, matched, text }) => [seq, matched, text]),
        [[first, ['variant', 'NEEDLE%_'], original.slice(5_921, 6_321)]],
      );
      const longTerm = (await search.run({ query: oversized })) as Page;
      assert.deepEqual(
        longTerm.messages.map(({ seq, matched, text }) => [seq, matched, text]),
        [[large, [oversized], [...oversized].slice(0, 400).join('')]],
      );
      for (const invalid of [[], [''], Array<string>(11).fill('needle%_')])
        await assert.rejects(
          search.run({ query: invalid }),
          /Invalid tool arguments/,
        );

      const found = (await read.run({ seq: first })) as Page;
      assert.deepEqual(found.messages, [
        {
          seq: first,
          direction: 'inbound',
          displayName: 'Jamie',
          id: 'first',
          at: firstTime,
          sender: { id: 'member', name: 'Jamie' },
          attachments: [],
          replyTo: undefined,
          time: '2026-01-02, 01:00:00 GMT+8',
          userId: 'member',
          text: original,
        },
      ]);
      assert.deepEqual(
        ((await read.run({ seq: foreign.seq })) as Page).messages,
        [],
      );
      await assert.rejects(
        read.run({ seq: first, threadId: '8' }),
        /Invalid tool arguments/,
      );
      const batch = (await read.run({
        seqs: [
          sent,
          deleted,
          foreign.seq,
          first,
          otherChat,
          Number.MAX_SAFE_INTEGER,
        ],
      })) as Page;
      assert.deepEqual(
        batch.messages.map(({ seq }) => seq),
        [first, sent],
      );
      assert.deepEqual(batch.missing, [
        deleted,
        foreign.seq,
        otherChat,
        Number.MAX_SAFE_INTEGER,
      ]);
      assert.equal(batch.next, undefined);
      for (const invalid of [
        { seq: first, seqs: [sent] },
        { throughSeq: sent, seqs: [first] },
        { offset: 0, seqs: [first] },
        {},
      ])
        await assert.rejects(read.run(invalid), ToolFailure);
      for (const invalid of [[], [0], Array<number>(21).fill(first)])
        await assert.rejects(
          read.run({ seqs: invalid }),
          /Invalid tool arguments/,
        );

      const full = (await read.run({ seqs: [sent, first, large] })) as Page;
      assert.deepEqual(
        full.messages.map(({ seq }) => seq),
        [first],
      );
      assert.deepEqual(full.missing, []);
      assert.equal(full.truncated, true);
      assert.deepEqual(full.next, { seqs: [large, sent] });
      const cut = (await read.run(full.next!)) as Page;
      assert.deepEqual(
        cut.messages.map(({ seq }) => seq),
        [large],
      );
      assert.equal(cut.truncated, true);
      assert.ok(JSON.stringify(cut).length <= 40_000);
      assert.deepEqual(cut.next, { seqs: [sent] });
      const part = cut.messages[0]!.text;
      assert.ok(part.length > 0 && part.isWellFormed());
      assert.equal(part, oversized.slice(0, part.length));
      assert.deepEqual(cut.continuation, { seq: large, offset: part.length });
      const standalone = (await read.run({ seqs: [large] })) as Page;
      assert.deepEqual(standalone.next, cut.continuation);
      const unavailable = Array.from(
        { length: 19 },
        (_, i) => Number.MAX_SAFE_INTEGER - i,
      );
      const largestBatch = (await read.run({
        seqs: [large, ...unavailable],
      })) as Page;
      assert.deepEqual(largestBatch.missing, unavailable);
      assert.ok(JSON.stringify(largestBatch).length <= 40_000);
      const remainder = (await read.run(cut.continuation!)) as Page;
      assert.equal(remainder.messages[0]?.textOffset, part.length);
      assert.equal(part + remainder.messages[0]?.text, oversized);
      const last = (await read.run(cut.next!)) as Page;
      assert.deepEqual(
        last.messages.map(({ seq }) => seq),
        [sent],
      );

      const range = (await read.run({ seq: first, throughSeq: sent })) as Page;
      assert.deepEqual(
        range.messages.map(({ seq }) => seq),
        [first],
      );
      assert.equal(range.truncated, true);
      assert.equal(range.next?.seq, large);
      let page = range;
      let recovered = '';
      const seen: number[] = [];
      for (let i = 0; page.next && i < 5; i++) {
        page = (await read.run(page.next)) as Page;
        assert.ok(JSON.stringify(page).length <= 40_000);
        for (const message of page.messages) {
          if (message.seq === large) {
            assert.equal(message.textOffset ?? 0, recovered.length);
            assert.equal(message.text.isWellFormed(), true);
            recovered += message.text;
          } else seen.push(message.seq);
        }
      }
      assert.equal(page.next, undefined);
      assert.equal(recovered, oversized);
      assert.deepEqual(seen, [literal, sent]);
    };
    await f.platform.emit(
      inbound('trigger', 'Look up the conversation', {
        ...room,
        mentionsBot: true,
      }),
    );
    await f.gateway.idle();
    assert.ok(checked, 'the chat turn can call the history tools');
    await checked;
  },
);

test('an undeliverable task failure notice logs its redacted error', async (t) => {
  const secret = 'fixture-credential-value';
  const f = await fixture(
    t,
    async function* () {
      yield* [];
      throw new AgentFailure('refusal', 'Refused');
    },
    true,
    { credentials: { apiKey: secret } },
  );
  f.platform.platform.send = async () => {
    throw new SendFailure(
      { deliveryUnknown: false, parts: [] },
      new Error(`Chat blocked for ${secret}`),
    );
  };
  await f.platform.emit(inbound('fails', 'Fail please'));
  await f.gateway.idle();
  const failure = f.logs.find(
    ({ event }) => event === 'outbound.failure_notice_failed',
  );
  assert.ok(failure?.taskId);
  assert.match(
    failure.error ?? '',
    /^Error: Platform send failed\n {4}at [^]*\nCaused by: Error: Chat blocked for \[redacted\]\n {4}at /u,
  );
  assert.equal(JSON.stringify(f.logs).includes(secret), false);
});

test('a failed summary update logs its redacted error', async (t) => {
  const secret = 'fixture-credential-value';
  const f = await fixture(
    t,
    async function* (request) {
      yield {
        type: 'text.final',
        text: request.purpose === 'summary' ? 'Summary' : 'Done',
      };
    },
    true,
    {
      credentials: { apiKey: secret },
      context: { recentMessages: 2, summary: { minMessages: 2 } },
    },
  );
  t.mock.method(f.store, 'saveSummary', () => {
    throw new Error(`Database locked by ${secret}`);
  });
  const group = { chatKind: 'group' } as const;
  for (const id of ['one', 'two', 'three', 'four'])
    await f.platform.emit(inbound(id, `Message ${id}`, group));
  await f.platform.emit(
    inbound('trigger', 'Summarize', { ...group, mentionsBot: true }),
  );
  await f.gateway.idle();
  await until(t, () =>
    f.logs.some(({ event }) => event === 'summary.update_failed'),
  );
  const failure = f.logs.find(({ event }) => event === 'summary.update_failed');
  assert.match(
    failure?.error ?? '',
    /^Error: Database locked by \[redacted\]\n {4}at /u,
  );
});

test(
  'summary character caps preserve short excerpts and catch up at the saved cursor',
  { timeout: 5_000 },
  async (t) => {
    const summaries: AgentRequest[] = [];
    const f = await fixture(
      t,
      async function* (request) {
        if (request.purpose !== 'summary') return;
        summaries.push(request);
        yield {
          type: 'text.final',
          text: summaries.length === 1 ? 's'.repeat(400) : 'Caught up',
        };
      },
      true,
      {
        context: { recentMessages: 2, summary: { minMessages: 2 } },
      },
    );
    await f.reconfigure(true, {
      context: {
        recentMessages: 2,
        summary: { minMessages: 2, maxMessageChars: 500, maxBatchChars: 1_000 },
      },
    });
    const original = `HEAD${'a'.repeat(13_000)}TAIL`;
    const group = { chatKind: 'group' } as const;
    const short = 'short excerpt';
    const medium = 'm'.repeat(500);
    for (const [id, text] of [
      ['short', short],
      ['long', original],
      ['medium', medium],
      ['another-short', short],
      ['remaining', medium],
      ['recent', 'Recently said'],
    ] as const)
      await f.platform.emit(inbound(id, text, group));
    const long = f.store.getMessage(chat, 'long')!;
    const savedCursors: number[] = [];
    const saveSummary = f.store.saveSummary.bind(f.store);
    t.mock.method(
      f.store,
      'saveSummary',
      (summary: Parameters<typeof saveSummary>[0]) => {
        savedCursors.push(summary.throughSeq);
        return saveSummary(summary);
      },
    );
    await f.platform.emit(
      inbound('trigger', 'Summarize later', { ...group, mentionsBot: true }),
    );
    await f.gateway.idle();
    await until(t, () => f.store.getSummary(chat)?.text === 'Caught up');
    assert.equal(summaries.length, 2);
    assert.deepEqual(savedCursors, [
      long.seq,
      f.store.getMessage(chat, 'another-short')!.seq,
    ]);
    const excerpts = (request: AgentRequest) =>
      request.context
        .filter(({ source }) => source === 'message')
        .map(({ content }) => (JSON.parse(content) as { text: string }).text);
    const [untouched, shortened] = excerpts(summaries[0]!);
    assert.equal(untouched, short);
    assert.ok(shortened && shortened.length <= 500);
    const match = shortened.match(
      /^(HEADa*)…\[omitted ([\d,]+) chars, message #(\d+)\]…(a*TAIL)$/,
    );
    assert.ok(match);
    const [, head, count, seq, tail] = match;
    assert.equal(Number(seq), long.seq);
    assert.equal(
      Number(count!.replaceAll(',', '')),
      original.length - head!.length - tail!.length,
    );
    assert.ok(Math.abs(head!.length - 2 * tail!.length) <= 2);
    assert.deepEqual(excerpts(summaries[1]!), [medium, short]);
    assert.equal(f.store.getMessage(chat, 'long')?.text, original);
    assert.match(
      summaries[0]!.context[0]!.content,
      /sender, topic and message number/,
    );
    assert.ok(summaries.every(({ tools }) => tools.length === 0));
  },
);

test(
  'summaries run after delivery and fresh turns keep the summary cutoff and raw window',
  { timeout: 5000 },
  async (t) => {
    const release = Promise.withResolvers<void>();
    t.after(() => release.resolve());
    const summaryRequest = Promise.withResolvers<AgentRequest>();
    const prompts: AgentRequest[] = [];
    const f = await fixture(
      t,
      async function* (request) {
        if (request.purpose === 'summary') {
          summaryRequest.resolve(request);
          await release.promise;
          yield { type: 'text.final', text: '近期對話摘要' };
          return;
        }
        prompts.push(request);
        yield { type: 'text.final', text: 'Chat reply' };
      },
      true,
      {
        context: {
          recentMessages: 2,
          summary: { minMessages: 3, model: 'economy' },
        },
        locale: 'zh-TW',
      },
    );

    const group = { chatKind: 'group' as const };
    await f.platform.emit(inbound('sticker', '', group));
    await f.platform.emit(inbound('history-1', 'First old message', group));
    await f.platform.emit(inbound('service', '　', group));
    await f.platform.emit(inbound('history-2', 'Recent message', group));
    await f.platform.emit(
      inbound('current-1', 'Answer this', { ...group, mentionsBot: true }),
    );
    await f.gateway.idle();
    assert.equal(f.platform.sent.at(-1)?.text, 'Chat reply');
    const summary = await summaryRequest.promise;
    assert.equal(summary.model, 'economy');
    assert.equal(summary.tools.length, 0);
    assert.match(
      summary.context[0]?.content ?? '',
      /Traditional Chinese \(Taiwan, zh-TW\)/,
    );
    assert.equal(
      summary.context.filter(({ source }) => source === 'message').length,
      1,
    );
    assert.match(summary.context.at(-1)?.content ?? '', /First old message/);
    assert.equal(f.store.getSummary(chat)?.text, '');
    release.resolve();
    await until(t, () => f.store.getSummary(chat)?.text === '近期對話摘要');
    await f.platform.emit(
      inbound('current-2', 'Follow up', { ...group, mentionsBot: true }),
    );
    await f.gateway.idle();
    assert.deepEqual(
      prompts
        .at(-1)
        ?.context.filter(
          ({ source }) => source === 'summary' || source === 'message',
        )
        .map(({ content }) => content),
      [
        '近期對話摘要',
        'Recent message',
        'Answer this',
        'Chat reply',
        'Follow up',
      ],
    );
  },
);

test(
  'summary threshold, effort and timeout use defaults and hot reload while each batch stays capped',
  { timeout: 5000 },
  async (t) => {
    const timeout = t.mock.method(AbortSignal, 'timeout');
    const summaries: AgentRequest[] = [];
    const prompts: AgentRequest[] = [];
    const f = await fixture(
      t,
      async function* (request) {
        if (request.purpose === 'summary') {
          summaries.push(request);
          yield { type: 'text.final', text: `Summary ${summaries.length}` };
        } else {
          prompts.push(request);
        }
      },
      true,
      { context: { recentMessages: 2 } },
    );
    const group = { chatKind: 'group' as const };
    const history = Array.from({ length: 20 }, (_, i) => `History ${i}`);
    for (const message of history)
      await f.platform.emit(inbound(message, message, group));
    const turn = async (id: string) => {
      await f.platform.emit(inbound(id, id, { ...group, mentionsBot: true }));
      await f.gateway.idle();
      await setImmediate();
    };
    const messages = (request: AgentRequest) =>
      request.context.filter(({ source }) => source === 'message');

    await turn('Below threshold');
    assert.equal(summaries.length, 0);
    assert.deepEqual(
      messages(prompts[0]!).map(({ content }) => content),
      [...history, 'Below threshold'],
    );

    await turn('At threshold');
    await until(t, () => f.store.getSummary(chat)?.text === 'Summary 1');
    assert.equal(summaries.length, 1);
    assert.equal(messages(summaries[0]!).length, 20);
    assert.equal(summaries[0]?.thinking, 'low');
    assert.ok(timeout.mock.calls.some(({ arguments: [ms] }) => ms === 120_000));

    await f.reconfigure(true, {
      context: {
        recentMessages: 2,
        summary: {
          maxMessages: 30,
          minIntervalMinutes: 0,
          minMessages: 41,
          thinking: 'medium',
          timeoutMs: 45_000,
        },
      },
    });
    for (let i = 0; i < 39; i++)
      await f.platform.emit(inbound(`More ${i}`, `More ${i}`, group));
    await turn('Below new threshold');
    assert.equal(summaries.length, 1);

    await turn('At new threshold');
    await until(t, () => f.store.getSummary(chat)?.text === 'Summary 2');
    assert.equal(summaries.length, 2);
    assert.equal(messages(summaries[1]!).length, 30);
    assert.equal(summaries[1]?.thinking, 'medium');
    assert.ok(timeout.mock.calls.some(({ arguments: [ms] }) => ms === 45_000));
  },
);

test(
  'summary rechecks once at the end of the interval with the latest queued backlog',
  { timeout: 5000 },
  async (t) => {
    const summaries: AgentRequest[] = [];
    const prompts: AgentRequest[] = [];
    const firstSummary = 'x'.repeat(4_000);
    const f = await fixture(
      t,
      async function* (request) {
        if (request.purpose === 'summary') {
          summaries.push(request);
          yield {
            type: 'text.final',
            text: summaries.length === 1 ? firstSummary : 'Second',
          };
        } else {
          prompts.push(request);
        }
      },
      true,
      { context: { recentMessages: 2 } },
    );
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
    const group = { chatKind: 'group' as const };
    const turn = async (id: string) => {
      await f.platform.emit(inbound(id, id, { ...group, mentionsBot: true }));
      await f.gateway.idle();
      await setImmediate();
    };
    const messages = (request: AgentRequest) =>
      request.context.filter(({ source }) => source === 'message');

    for (let i = 0; i < 205; i++)
      await f.platform.emit(inbound(`History ${i}`, `History ${i}`, group));
    assert.equal(f.store.beginSummary(chat).updatedAt, null);
    await turn('First turn');
    assert.equal(summaries.length, 1);
    assert.equal(messages(summaries[0]!).length, 200);
    assert.equal(f.store.getSummary(chat)?.text, firstSummary);
    assert.equal(f.store.getSummary(chat)?.updatedAt, 0);

    for (let i = 0; i < 54; i++)
      await f.platform.emit(inbound(`Backlog ${i}`, `Backlog ${i}`, group));
    await turn('Second turn');
    assert.equal(summaries.length, 1);
    assert.equal(messages(prompts.at(-1)!).length, 42);
    assert.equal(messages(prompts.at(-1)!)[0]?.content, 'Backlog 13');

    const intervalMs = 15 * 60_000;
    t.mock.timers.tick(intervalMs - 1);
    await f.platform.emit(inbound('Backlog 54', 'Backlog 54', group));
    await turn('Third turn');
    assert.equal(summaries.length, 1);

    const getSummary = t.mock.method(f.store, 'getSummary');
    t.mock.timers.tick(1);
    await setImmediate();
    assert.equal(summaries.length, 2);
    assert.equal(getSummary.mock.callCount(), 1);
    assert.match(messages(summaries[1]!).at(-1)?.content ?? '', /Second turn/);
    assert.equal(f.store.getSummary(chat)?.text, 'Second');
    assert.equal(f.store.getSummary(chat)?.updatedAt, intervalMs);

    getSummary.mock.resetCalls();
    t.mock.timers.tick(intervalMs);
    await setImmediate();
    assert.equal(getSummary.mock.callCount(), 0);
    assert.equal(summaries.length, 2);
  },
);

test(
  'summary catches up without waiting while a full batch remains',
  { timeout: 5000 },
  async (t) => {
    const summaries: AgentRequest[] = [];
    const f = await fixture(
      t,
      async function* (request) {
        if (request.purpose === 'summary') {
          summaries.push(request);
          yield { type: 'text.final', text: `Summary ${summaries.length}` };
        }
      },
      true,
      { context: { recentMessages: 2 } },
    );
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
    const group = { chatKind: 'group' as const };
    const messages = (request: AgentRequest) =>
      request.context.filter(({ source }) => source === 'message');

    for (let i = 0; i < 450; i++)
      await f.platform.emit(inbound(`History ${i}`, `History ${i}`, group));
    await f.platform.emit(
      inbound('Turn', 'Turn', { ...group, mentionsBot: true }),
    );
    await f.gateway.idle();
    await until(t, () => f.store.getSummary(chat)?.text === 'Summary 2');
    await setImmediate();
    assert.equal(summaries.length, 2);
    assert.equal(messages(summaries[0]!).length, 200);
    assert.equal(messages(summaries[1]!).length, 200);
    assert.equal(
      JSON.parse(messages(summaries[1]!)[0]!.content).text,
      'History 200',
    );
  },
);

test(
  'a different DM requires linked native recipient approval and scheduled agents respect incognito',
  { timeout: 6000 },
  async (t) => {
    const seen: AgentRequest[] = [];
    const f = await fixture(t, async function* (request) {
      seen.push(request);
      const message = request.context
        .filter(({ source }) => source === 'message')
        .at(-1)?.content;
      if (message === 'Create recipient reminder') {
        const tool = request.tools.find(
          ({ name }) => name === 'schedule.create',
        );
        const result = await tool?.run({
          action: { kind: 'message', text: '**Recipient reminder**' },
          trigger: { kind: 'once', at: Date.now() + 300 },
          targetChatId: 'recipient-dm',
          needsApproval: false,
        });
        assert.equal((result as { status: string }).status, 'scheduled');
        yield { type: 'text.final', text: 'Recipient reminder scheduled' };
      } else if (message === 'Create agent run') {
        await request.tools
          .find(({ name }) => name === 'schedule.create')
          ?.run({
            action: {
              kind: 'agent',
              prompt: 'Report now',
              model: 'scheduled-model',
            },
            trigger: { kind: 'once', at: Date.now() + 300 },
          });
        yield { type: 'text.final', text: 'Agent job scheduled' };
      } else if (message === '[Scheduled task] Report now') {
        yield { type: 'text.final', text: 'Agent job delivered' };
      }
    });
    const recipient = { chatId: 'recipient-dm', userId: 'recipient' };
    await f.platform.emit(inbound('declare-dm', 'Hello', recipient));
    await f.platform.emit(inbound('allow', '/allowlist add'));
    await f.platform.emit(
      inbound('schedule-recipient', 'Create recipient reminder', {
        chatKind: 'group',
        userId: 'member',
        mentionsBot: true,
      }),
    );
    await until(t, () =>
      f.platform.sent.some(({ chatId }) => chatId === recipient.chatId),
    );
    const prompt = f.platform.sent.find(
      ({ chatId }) => chatId === recipient.chatId,
    );
    assert.ok(prompt?.buttons?.[0]);
    assert.equal(f.store.listSchedules(chat).length, 0);
    await f.platform.emit(inbound('unlinked-approval', 'yes', recipient));
    await f.platform.emit({
      type: 'callback',
      chatId: recipient.chatId,
      messageId: prompt.messageId,
      callbackId: prompt.buttons[0].id,
      userId: 'impostor',
    });
    assert.equal(f.store.listSchedules(chat).length, 0);
    await f.platform.emit({
      type: 'callback',
      chatId: recipient.chatId,
      messageId: prompt.messageId,
      callbackId: prompt.buttons[0].id,
      userId: recipient.userId,
    });
    await f.gateway.idle();
    assert.equal(
      f.store.listSchedules(chat)[0]?.deliveryApprovedBy,
      recipient.userId,
    );
    await f.platform.emit(inbound('schedule-agent', 'Create agent run'));
    await f.gateway.idle();
    await f.platform.emit(inbound('private-schedule', '/incognito'));
    await until(
      t,
      () =>
        f.platform.sent.some(({ text }) => text === 'Agent job delivered') &&
        f.platform.sent.some(
          ({ chatId, text }) =>
            chatId === recipient.chatId && text === '**Recipient reminder**',
        ),
    );
    assert.equal(
      f.platform.sent.find(({ text }) => text === '**Recipient reminder**')
        ?.format,
      undefined,
    );
    assert.equal(
      f.platform.sent.find(({ text }) => text === 'Agent job scheduled')
        ?.format,
      'markdown',
    );
    await f.gateway.idle();
    const scheduledTask = f.store
      .listChatTasks(chat)
      .find(({ sourceMessageId }) => sourceMessageId.startsWith('schedule:'));
    assert.ok(scheduledTask);
    assert.equal(f.store.triggerForTask(scheduledTask)?.reason, 'scheduled');
    const scheduled = f.platform.sent.find(
      ({ text }) => text === 'Agent job delivered',
    );
    assert.equal(scheduled?.format, 'markdown');
    assert.equal(scheduled.allowTextMentions, false);
    assert.equal(seen.at(-1)?.model, 'scheduled-model');
    const request = seen.at(-1)!;
    assert.ok(request.tools.every(({ name }) => name !== 'schedule.create'));
    assert.ok(request.tools.every(({ name }) => !name.startsWith('history.')));
    assert.doesNotMatch(
      JSON.stringify(request.context),
      /Create recipient reminder|Recipient reminder scheduled/,
    );
    assert.ok(
      f.trace.recent.some(
        ({ name, attrs }) =>
          name === 'agent.run' &&
          attrs.taskId === scheduledTask.id &&
          attrs.incognito === true,
      ),
    );
    assert.ok(f.trace.recent.some(({ name }) => name === 'inbound.scheduled'));
  },
);

test(
  'keeps the agent’s own reply when the schedule card goes to the owner DM and preserves mention ranges',
  { timeout: 6000 },
  async (t) => {
    const wait = new AbortController();
    const pendingReaction = Promise.withResolvers<void>();
    t.after(() => pendingReaction.resolve());
    const timeout = AbortSignal.timeout;
    t.mock.method(AbortSignal, 'timeout', (ms: number) =>
      ms === 120_000 ? wait.signal : timeout(ms),
    );
    const realNow = Date.now;
    let advance = 0;
    t.mock.method(Date, 'now', () => realNow() + advance);
    const text = '😀 [原稿名稱](tg://user?id=79)，請和 @other_user 一起喝水。';
    const deliveredText = '😀 原稿名稱，請和 @other_user 一起喝水。';
    let result: unknown;
    let at = 0;
    const f = await fixture(
      t,
      async function* (request) {
        if (
          request.context.filter(({ source }) => source === 'message').at(-1)
            ?.content !== 'Schedule this'
        )
          return;
        const tool = request.tools.find(
          ({ name }) => name === 'schedule.create',
        );
        assert.match(
          tool?.description ?? '',
          /mentions as native platform user IDs/,
        );
        at = Date.now() + 121_500;
        assert.ok(
          request.context.some(
            ({ source, content }) =>
              source === 'system' &&
              content.includes('only when the user asks to manage'),
          ),
        );
        result = await tool?.run({
          action: { kind: 'message', text },
          mentions: ['80'],
          trigger: { kind: 'once', at },
          needsApproval: true,
          reason: '提醒 Telegram ID 79\n可能打擾開會。',
        });
        yield { type: 'text.final', text: '會再告知處理結果。' };
      },
      true,
      {
        locale: 'zh-TW',
        platformDeclarations: { mentionSyntax: telegramMentionSyntax },
        reactions: async (_, status) => {
          if (status === 'pending') await pendingReaction.promise;
        },
      },
    );
    await f.platform.emit(
      inbound('owner-dm', 'Register', {
        chatId: 'owner',
        userDisplay: '管理員',
      }),
    );
    const group = { chatKind: 'group' as const, chatTitle: '測試聊天室' };
    await f.platform.emit(
      inbound('member-1', 'Hi', {
        ...group,
        userId: '79',
        userDisplay: '小林',
        userUsername: 'old_username',
      }),
    );
    await f.platform.emit(
      inbound('member-2', 'Hi', {
        ...group,
        userId: '80',
        userDisplay: '小白',
      }),
    );
    await f.platform.emit(
      inbound('schedule', 'Schedule this', {
        ...group,
        mentionsBot: true,
        userDisplay: '管理員',
      }),
    );
    await until(t, () => f.platform.reactions.length === 1);
    const original = { chatId: chat.chatId, messageId: 'schedule' };
    assert.deepEqual(f.platform.reactions, [
      { ...original, status: 'pending' },
    ]);
    const prompt = f.platform.sent.find(({ buttons }) => Boolean(buttons));
    assert.ok(prompt);
    assert.equal(prompt.chatId, 'owner');
    assert.deepEqual(
      prompt.buttons?.map(({ label }) => label),
      ['同意', '拒絕'],
    );
    assert.equal(prompt.parseTextMentions, false);
    const lines = prompt.text.split('\n');
    assert.equal(lines[0], '🔔 需要你同意：排程提醒');
    assert.ok(lines.includes('位置：測試聊天室'));
    assert.ok(lines.includes('對象：@小林、@小白、＠other_user'));
    assert.ok(lines.includes('發起：管理員'));
    const clock = new Intl.DateTimeFormat('zh-TW', {
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
      timeZone: 'Asia/Taipei',
    }).format(at);
    assert.ok(lines.includes('時間：今天 ' + clock + '（一次）'));
    assert.deepEqual(lines.slice(-2), ['內容：', deliveredText]);
    const pre = {
      offset: prompt.text.length - deliveredText.length,
      length: deliveredText.length,
    };
    assert.deepEqual(prompt.entities, [
      {
        type: 'mention',
        userId: '79',
        offset: prompt.text.indexOf('@小林'),
        length: 3,
      },
      {
        type: 'mention',
        userId: '80',
        offset: prompt.text.indexOf('@小白'),
        length: 3,
      },
      { ...pre, type: 'pre' },
    ]);
    assert.deepEqual(
      lines.filter((line) => line.startsWith('原因：')),
      ['原因：會提及特定的人；提醒 小林 可能打擾開會。'],
    );
    assert.doesNotMatch(prompt.text, /代理程式提供的理由|代理程式要求主人審核/);
    assert.doesNotMatch(lines.join('\n'), /tg:\/\/|"kind"|room/);
    const [approval] = f.store.listApprovals();
    assert.equal(approval?.expiresAt, at);
    assert.ok(Object.is(result, undefined));
    // Nothing is said in the source chat while the turn still runs.
    assert.equal(f.platform.sent.length, 1);
    advance = 120_000;
    wait.abort();
    await f.gateway.idle();
    // The agent's own reply stands; the gateway adds no pending notice.
    const notice = f.platform.sent[1];
    assert.equal(notice?.chatId, chat.chatId);
    assert.equal(notice?.replyTo, 'schedule');
    assert.equal(notice?.text, '會再告知處理結果。');
    const sentBeforeTimeout = f.platform.sent.length;
    assert.equal(sentBeforeTimeout, 2);
    const pending = result as {
      instruction: string;
      ok: boolean;
      pending: boolean;
      ref: string;
      status: string;
      summary: string;
    };
    assert.equal(pending.pending, true);
    assert.equal(pending.status, 'pending_approval');
    assert.match(
      pending.instruction,
      /applied automatically once confirmed.*Finish the rest of the request now.*without naming the owner or any approver/,
    );
    assert.match(pending.ref, /^[a-f0-9]{6}$/);
    assert.match(pending.summary, /^確認後會排入：/);
    assert.match(pending.summary, /＠other_user/);
    assert.doesNotMatch(
      pending.summary,
      /管理員|主人|同意|核准|tg:\/\/|mentions|@other_user|\b79\b|\b80\b/,
    );
    assert.equal(f.platform.sent.length, sentBeforeTimeout);
    assert.equal(f.store.getApproval(approval.id)?.status, 'pending');
    await f.platform.emit(
      inbound('unlinked-schedule-approval', '允許一次', { chatId: 'owner' }),
    );
    assert.equal(f.store.listSchedules(chat).length, 0);
    const decide = f.platform.emit(
      inbound('linked-schedule-approval', '一律允許', {
        chatId: 'owner',
        replyTo: { id: prompt.messageId },
      }),
    );
    await until(
      t,
      () => f.store.getApproval(approval.id)?.status === 'approved',
    );
    assert.equal(f.platform.reactions.length, 1);
    assert.equal(f.platform.sent.length, sentBeforeTimeout);
    pendingReaction.resolve();
    await decide;
    await f.gateway.idle();
    assert.equal(f.platform.feedback.at(-1)?.decisionText, '✅ 已同意');
    assert.deepEqual(
      f.store.listGrants().map(({ mode }) => mode),
      ['once'],
    );
    assert.deepEqual(f.platform.feedback.at(-1)?.pre, pre);
    const schedule = f.store.listSchedules(chat)[0];
    assert.equal(schedule?.deliveryApprovedBy, 'owner');
    assert.deepEqual(f.platform.reactions.at(-1), {
      ...original,
      status: 'approved',
    });
    assert.equal(f.platform.sent.at(-1)?.text, `已建立排程 #${pending.ref}。`);
    assert.equal(f.platform.sent.at(-1)?.replyTo, 'schedule');
    assert.deepEqual(schedule?.mentions, ['79', '80']);
    assert.equal(pending.ref, schedule?.id.slice(0, 6));
    assert.deepEqual(schedule?.action, {
      kind: 'message',
      text: deliveredText,
      mentions: [
        {
          userId: '79',
          displayName: '小林',
          ranges: [{ offset: 3, length: 4 }],
        },
        { userId: '80', displayName: '小白', ranges: [] },
      ],
    });
    await f.platform.emit(
      inbound('member-1-rename', 'Hello again', {
        ...group,
        userId: '79',
        userDisplay: '小林',
        userUsername: 'new_username',
      }),
    );
    assert.equal(f.platform.getUser('79')?.username, 'new_username');
    // The reminder is due, so the next scheduler tick delivers it.
    advance = 121_500;
    await until(t, () =>
      f.platform.sent.some((message) => message.text === deliveredText),
    );
    const delivered = f.platform.sent.find(
      (message) => message.text === deliveredText,
    );
    assert.equal(delivered?.chatId, chat.chatId);
    assert.deepEqual(delivered?.entities, [
      { type: 'mention', userId: '79', offset: 3, length: 4 },
    ]);
  },
);

test(
  'guide.read loads a discovered skill and confines supporting reads to its folder',
  { timeout: 5_000 },
  async (t) => {
    const research = 'skills/research/SKILL.md';
    const procedure =
      '---\nname: research\ndescription: "Research: Check primary sources."\n---\nRead primary sources. token=fixture-credential';
    const f = await fixture(t, async function* ({ context, tools }) {
      const guide = tools.find(({ name }) => name === 'guide.read');
      assert.ok(guide);
      assert.ok(
        context.some(({ content }) =>
          content.includes(
            'call guide.read on skills/<name>/SKILL.md before doing the task',
          ),
        ),
      );
      assert.ok(
        context.some(({ content }) =>
          content.includes('- research: Research: Check primary sources.'),
        ),
      );
      const read = (path: string) => guide.run({ path });
      assert.deepEqual(await read(research), {
        path: research,
        content: procedure,
      });
      const memeGuide = await read('skills/search-memes/SKILL.md');
      assert.match(
        JSON.stringify(memeGuide),
        /\/references\/spongebob\/captions\.tsv.*search the web.*send\.image/u,
      );
      for (const path of [
        '.env',
        '.hidden/x.md',
        'data/x.md',
        'agents/x.md',
        'runtime/x.md',
        'chats/a/b/rules/x.md',
        'node_modules/x.md',
        '../x.md',
        'a/../AGENTS.md',
        'skills/research/./reference.txt',
        'skills/research//reference.txt',
        '/skills/research/SKILL.md',
        'skills/research\\SKILL.md',
        'skills/research/\0reference.txt',
        'skills/research/.env',
        'skills/research/escape.md',
        'linked/code.md',
        'skills/research/directory.md',
      ]) {
        assert.deepEqual(await read(path), { error: 'forbidden' }, path);
      }
      assert.deepEqual(await read('skills/research/missing.md'), {
        error: 'not_found',
      });
      assert.deepEqual(await read('skills/research/large.txt'), {
        path: 'skills/research/large.txt',
        content: 'x'.repeat(65_535) + '\n[truncated: 65538 bytes total]',
      });
      yield { type: 'text.final', text: 'Reviewed.' };
    });
    const workspace = dirname(f.path);
    const outside = await mkdtemp(join(tmpdir(), 'tsugimori-guide-outside-'));
    t.after(() => rm(outside, { force: true, recursive: true }));
    await mkdir(join(workspace, 'skills/research/directory.md'), {
      recursive: true,
    });
    const memeGuide = 'skills/search-memes/SKILL.md';
    const path = join(workspace, memeGuide);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(
      path,
      await readFile(
        new URL(`../../../examples/workspace/${memeGuide}`, import.meta.url),
      ),
    );
    await writeFile(join(workspace, research), procedure);
    await writeFile(
      join(workspace, 'skills/research/large.txt'),
      'x'.repeat(65_535) + '界',
    );
    await writeFile(join(outside, 'code.md'), 'Outside the workspace');
    await symlink(
      join(outside, 'code.md'),
      join(workspace, 'skills/research/escape.md'),
    );
    await symlink(outside, join(workspace, 'linked'));
    await f.platform.emit(
      inbound('guide', 'Research this using primary sources'),
    );
    await f.gateway.idle();
    assert.equal(f.platform.sent.at(-1)?.text, 'Reviewed.');
    const task = f.gateway.admin.chat(chat)?.tasks[0];
    assert.ok(task);
    const calls = f.store.taskToolCalls([task.id]);
    assert.equal(calls[0]?.name, 'guide.read');
    assert.deepEqual(JSON.parse(calls[0]!.args!), { path: research });
    assert.match(calls[0]?.result ?? '', /\[redacted\]/);
    assert.doesNotMatch(calls[0]?.result ?? '', /fixture-credential/);
    assert.match(calls.at(-1)?.result ?? '', /truncated \d+ bytes/);
  },
);

test('skill changes refresh only the sessions that use them', async (t) => {
  const requests: AgentRequest[] = [];
  const other = { ...chat, chatId: 'other-skill-room' };
  const relativePath = 'skills/research/SKILL.md';
  const chatPath = `chats/${adapterId}/${chat.chatId}/${relativePath}`;
  const skill = (description: string, body: string) =>
    `---\nname: research\ndescription: ${description}\n---\n${body}\n`;
  const global = skill('Use shared sources.', 'Shared procedure');
  const local = skill('Use room sources.', 'Room procedure');
  const edited = local.replace('Room procedure', 'Room references');
  const f = await fixture(t, async function* (request) {
    requests.push(request);
    const id = request.context.at(-1)!.message!.id;
    const read = (path: string) =>
      request.tools.find(({ name }) => name === 'guide.read')!.run({ path });
    if (id === 'override') {
      assert.deepEqual(await read(relativePath), {
        path: relativePath,
        content: local,
      });
      assert.deepEqual(await read(chatPath), {
        path: chatPath,
        content: local,
      });
      assert.deepEqual(await read('skills/research/shared.txt'), {
        error: 'not_found',
      });
    }
    if (id === 'other-chat') {
      assert.deepEqual(await read(relativePath), {
        path: relativePath,
        content: global,
      });
      assert.deepEqual(await read(chatPath), { error: 'forbidden' });
    }
    if (id === 'body-edit')
      assert.deepEqual(await read(relativePath), {
        path: relativePath,
        content: edited,
      });
    yield { type: 'sessionId', sessionId: request.resumeSessionId ?? id };
    yield { type: 'text.final', text: 'Done.' };
  });
  const write = async (path: string, text: string) => {
    const file = join(dirname(f.path), path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, text);
  };
  const send = async (id: string, room = chat) => {
    await f.platform.emit(inbound(id, 'What do the sources say?', room));
    await f.gateway.idle();
    assert.equal(f.platform.sent.at(-1)?.text, 'Done.');
    return requests.at(-1)!;
  };
  const skillList = (request: AgentRequest) =>
    request.context.find(
      ({ source, content }) =>
        source === 'rule' && content.includes('- research:'),
    );
  const hash = (room = chat) =>
    f.store.getSession(room, 'test')!.instructionsHash;

  assert.equal(skillList(await send('first')), undefined);
  const initialHash = hash();
  await write(relativePath, global);
  await write('skills/research/shared.txt', 'Shared resource');
  assert.equal(skillList(await send('shared'))?.scope, 'stable');
  assert.notEqual(hash(), initialHash);
  await send('other-shared', other);
  const sharedHash = hash(other);
  assert.equal(hash(), sharedHash);

  await write(chatPath, local);
  const override = skillList(await send('override'));
  assert.equal(override?.scope, 'inline');
  assert.equal(override?.content, 'Chat skills\n- research: Use room sources.');
  const overrideHash = hash();
  assert.notEqual(overrideHash, sharedHash);

  const otherChat = await send('other-chat', other);
  assert.equal(otherChat.resumeSessionId, 'other-shared');
  assert.equal(
    skillList(otherChat)?.content,
    'Workspace skills\n- research: Use shared sources.',
  );
  assert.equal(hash(other), sharedHash);

  await write(chatPath, edited);
  assert.deepEqual(skillList(await send('body-edit')), override);
  assert.notEqual(hash(), overrideHash);
  await rm(join(dirname(f.path), chatPath));
  assert.equal(skillList(await send('remove-override'))?.scope, 'stable');
  assert.equal(hash(), sharedHash);
});

test('skill discovery skips invalid files and caps sorted descriptions', async (t) => {
  const f = await fixture(t, async function* ({ context }) {
    const list = context.find(({ content }) =>
      content.startsWith('Workspace skills\n'),
    );
    assert.deepEqual(
      list?.content.split('\n').slice(1),
      Array.from(
        { length: 50 },
        (_, i) => `- skill-${String(i).padStart(2, '0')}: ${'界'.repeat(200)}`,
      ),
    );
    yield { type: 'text.final', text: 'Done.' };
  });
  const directory = join(dirname(f.path), 'skills');
  const write = async (name: string, text?: string) => {
    const folder = join(directory, name);
    await mkdir(folder, { recursive: true });
    if (text) await writeFile(join(folder, 'SKILL.md'), text);
  };
  for (let i = 50; i >= 0; i--) {
    const name = `skill-${String(i).padStart(2, '0')}`;
    await write(
      name,
      `---\nname: ${name}\ndescription: ${'界'.repeat(202)}\n---\n`,
    );
  }
  await write('missing');
  await write(
    'wrong-name',
    '---\nname: mismatch\ndescription: Wrong name.\n---\n',
  );
  await write(
    'broken-yaml',
    '---\nname: broken-yaml\ndescription: [missing brace\n---\n',
  );
  await f.platform.emit(inbound('skill-cap', 'List skills'));
  await f.gateway.idle();
  assert.equal(f.platform.sent.at(-1)?.text, 'Done.');
  assert.deepEqual(
    f.logs
      .filter(({ event }) => event === 'skills.invalid')
      .map(({ target }) => target)
      .sort(),
    [
      'skills/broken-yaml/SKILL.md',
      'skills/missing/SKILL.md',
      'skills/wrong-name/SKILL.md',
    ],
  );
  assert.ok(f.logs.some(({ event }) => event === 'skills.cap_exceeded'));
});

test(
  'records NO_REPLY reasons and omits standalone markers from final replies',
  { timeout: 5_000 },
  async (t) => {
    const f = await fixture(t, async function* (request) {
      const text = request.context.at(-1)!.content;
      if (text === 'silent') {
        for (const part of [' ', 'NO_', 'REP', 'LY', '\n'])
          yield { type: 'text.delta', text: part };
      } else if (text.startsWith('separate: ')) {
        for (const message of text.slice('separate: '.length).split('|'))
          yield { type: 'text.final', text: message };
      } else {
        yield { type: 'text.final', text };
      }
    });
    await f.platform.emit(inbound('skipped', 'silent'));
    await f.gateway.idle();
    assert.equal(f.platform.sent.length, 0);
    const task = f.gateway.admin.chat(chat)?.tasks[0];
    assert.equal(task?.status, 'completed');
    assert.equal(task?.silent, true);
    assert.ok(
      f.store.taskTrace(task!.id).some(({ attrs }) => attrs.reply === 'silent'),
    );
    assert.equal(f.gateway.admin.trace(task!.id)?.task.silent, true);
    assert.ok(
      f.store
        .listChatMessages(chat)
        .every(({ direction }) => direction === 'inbound'),
    );

    assert.equal(
      (await f.gateway.admin.task(task!.id))?.outcome?.silentReason,
      '',
    );
    await f.platform.emit(
      inbound('reason', 'NO_REPLY:  Addressed to a human   '),
    );
    await f.gateway.idle();
    const reasonTask = f.store
      .listChatTasks(chat)
      .find(({ sourceMessageId }) => sourceMessageId === 'reason');
    assert.ok(reasonTask);
    const reasonRecord = await f.gateway.admin.task(reasonTask.id);
    assert.equal(reasonRecord?.outcome?.silentReason, 'Addressed to a human');
    assert.equal(reasonRecord?.output, 'NO_REPLY:  Addressed to a human   ');

    for (const [id, text] of [
      ['silent-paragraphs', 'NO_REPLY: first\n\nNO_REPLY: second'],
      ['silent-messages', 'separate: NO_REPLY: first|NO_REPLY: second'],
    ] as const) {
      await f.platform.emit(inbound(id, text));
      await f.gateway.idle();
      const record = f.store
        .listChatTasks(chat)
        .find(({ sourceMessageId }) => sourceMessageId === id);
      assert.ok(record);
      const outcome = (await f.gateway.admin.task(record.id))?.outcome;
      assert.equal(outcome?.kind, 'silent');
      assert.equal(outcome?.silentReason, 'first');
    }
    assert.equal(f.platform.sent.length, 0);

    for (const [id, text, expected] of [
      ['punctuated', 'NO_REPLY.', 'NO_REPLY.'],
      ['longer', 'NO_REPLY is a marker', 'NO_REPLY is a marker'],
      ['multiline', 'NO_REPLY: first\nsecond', 'NO_REPLY: first\nsecond'],
      ['mixed-paragraphs', 'NO_REPLY: a\n\nreal reply', 'real reply'],
      ['mixed-messages', 'separate: NO_REPLY: a|real reply', 'real reply'],
      ['marker-between', 'First\n\nNO_REPLY: a\n\nSecond', 'First\n\nSecond'],
    ] as const) {
      await f.platform.emit(inbound(id, text));
      await f.gateway.idle();
      assert.equal(f.platform.sent.at(-1)?.text, expected);
      assert.equal(f.gateway.admin.chat(chat)?.tasks[0]?.silent, false);
    }
    assert.equal(f.platform.sent.length, 6);
  },
);

test('owners can create, replace and delete chat rules directly and only gateway edits enter Git history', async (t) => {
  const path = 'rules/convention.md';
  const f = await fixture(t, async function* (request) {
    const tool = request.tools.find(({ name }) => name === 'rules.write')!;
    const text = request.context.at(-1)!.content;
    if (text === 'First convention')
      await writeFile(
        join(request.workdir, 'rules', 'unrelated.md'),
        'Local edit',
      );
    assert.deepEqual(
      await tool.run(
        text === 'delete rule' ? { path, delete: true } : { path, text },
      ),
      { path },
    );
    yield { type: 'text.final', text: 'Saved rule' };
  });
  const workdir = join(dirname(f.path), 'chats', adapterId, chat.chatId);
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', workdir, ...args], { encoding: 'utf8' }).trim();
  for (const [id, text] of [
    ['create', 'First convention'],
    ['replace', 'Second convention'],
    ['delete', 'delete rule'],
  ] as const) {
    await f.platform.emit(inbound(id, text));
    await f.gateway.idle();
    if (id !== 'delete')
      assert.equal(await readFile(join(workdir, path), 'utf8'), text);
  }
  await assert.rejects(readFile(join(workdir, path)), { code: 'ENOENT' });
  assert.equal(git('log', '--format=%an', '--', path), 'owner\nowner\nowner');
  assert.equal(git('show', `HEAD~1:${path}`), 'Second convention');
  assert.equal(git('log', '--format=%an', '--', 'rules/unrelated.md'), '');
  assert.equal(f.platform.sent.filter(({ approval }) => approval).length, 0);
});

test(
  'preview selection uses the platform owner and requires a port from that chat execution',
  { timeout: 5000 },
  async (t) => {
    const opened: { audience: string; name: string }[] = [];
    const closed: string[] = [];
    const referenceDirectories: (string | undefined)[] = [];
    const provider: IngressProvider = {
      id: 'cloudflare',
      audiences: () => ['link', 'restricted'],
      async start() {},
      async stop() {},
      async checks() {
        return [];
      },
      setupSteps: [],
      async verify() {
        return { email: 'owner@example.test' };
      },
      async openLink({ name, audience }) {
        opened.push({ name, audience });
        return { url: 'https://quick.example.test' };
      },
      async ensure({ name, audience, hostname }) {
        opened.push({ name, audience });
        return { url: 'https://' + hostname };
      },
      async closeLink({ name }) {
        closed.push(name);
      },
      async remove({ name }) {
        closed.push(name);
      },
    };
    const reservation = createServer();
    await new Promise<void>((resolve) =>
      reservation.listen(0, '127.0.0.1', resolve),
    );
    const ingressPort = (reservation.address() as { port: number }).port;
    await new Promise<void>((resolve) => reservation.close(() => resolve()));
    const controller = new AbortController();
    const services = new WeakMap<object, Set<number>>();
    const plugin: PluginDefinition = {
      name: 'fake-exec',
      execBackends: [
        {
          id: 'local-sandbox',
          capabilities: () => ({
            packages: false,
            persistent: false,
            fork: false,
            network: 'proxy',
            remote: false,
          }),
          async prepare(scope) {
            referenceDirectories.push(scope.references);
            const ports = new Set<number>();
            const env = {
              async exposePort(port: number) {
                if (!ports.has(port)) throw new Error('unknown sandbox port');
                return {
                  host: '127.0.0.1',
                  port: 12345,
                  closed: controller.signal,
                };
              },
              async readFile() {
                return new Uint8Array();
              },
              async writeFile() {},
            };
            services.set(env, ports);
            return env;
          },
          async run(env, { backgroundPort }) {
            if (backgroundPort) services.get(env)!.add(backgroundPort);
            return { exitCode: null, stdout: '', stderr: '' };
          },
          async stop() {
            controller.abort();
          },
          async discard() {
            controller.abort();
          },
        },
      ],
    };
    const f = await fixture(
      t,
      async function* (request) {
        const open = request.tools.find(({ name }) => name === 'preview.open');
        assert.ok(open);
        await assert.rejects(open.run({ port: 8787, ttl: 1 }));
        await request.tools
          .find(({ name }) => name === 'exec.run')
          ?.run({ cmd: ['fake-app'], backgroundPort: 3000 });
        await open.run({ port: 3000, ttl: 1440 });
        yield { type: 'text.final', text: 'Preview created' };
      },
      true,
      {
        plugins: [
          plugin,
          { name: 'fixture-ingress', ingressProviders: [provider] },
        ],
        ingress: {
          provider: 'cloudflare',
          listen: '127.0.0.1:' + ingressPort,
          owner: { email: 'owner@example.test' },
          cloudflare: { previewDomain: 'example.test' },
        },
        preview: {},
      },
    );
    await f.platform.emit(inbound('allow', '/allowlist add'));
    const group = { chatKind: 'group' as const, mentionsBot: true };
    await f.platform.emit(
      inbound('member-preview', 'Start preview', {
        ...group,
        userId: 'member',
      }),
    );
    await f.gateway.idle();
    await f.platform.emit(inbound('owner-preview', 'Start preview', group));
    await f.gateway.idle();
    assert.deepEqual(referenceDirectories, [
      join(dirname(f.path), 'references'),
    ]);
    assert.deepEqual(
      opened.map(({ audience }) => audience),
      ['link', 'restricted'],
    );
    const ids = opened.map(({ name }) => name.slice('preview.'.length));
    assert.ok(
      f.store
        .listPreviews()
        .every(
          ({ url, expiresAt, createdAt }) =>
            !url.includes('token') &&
            expiresAt - createdAt <= 3600000 &&
            expiresAt - createdAt >= 3599000,
        ),
    );
    await f.platform.emit(inbound('owner-preview-close', '/preview', group));
    const menu = f.platform.sent.at(-1);
    assert.ok(menu?.buttons?.length);
    assert.deepEqual(
      menu.buttons.map(({ label }) => label).sort(),
      [...ids].sort(),
    );
    await f.platform.emit({
      type: 'callback',
      chatId: chat.chatId,
      messageId: menu.messageId,
      callbackId: menu.buttons.find(({ label }) => label === ids[0])!.id,
      queryId: 'close-preview',
      userId: 'owner',
    });
    assert.equal(f.platform.feedback.at(-1)?.decisionText, 'Preview closed.');
    assert.deepEqual(closed, [opened[0]!.name]);
    controller.abort();
    await until(t, () => f.store.listPreviews().length === 0);
    assert.deepEqual(
      closed,
      opened.map(({ name }) => name),
    );
  },
);

test(
  'recurring approval covers the same schedule and delivery within resource limits',
  { timeout: 5_000 },
  async (t) => {
    type ReminderInput = {
      id?: string;
      minutes?: number;
      recipient?: string;
      text?: string;
    };
    const results = new Map<string, { ref: string; status: string }>();
    const inputs = new Map<string, ReminderInput>();
    const at = Date.now() + 60_000;
    const f = await fixture(
      t,
      async function* (request) {
        const command = request.context
          .filter(({ source }) => source === 'message')
          .at(-1)?.content;
        if (!command) return;
        const input = inputs.get(command);
        if (!input) return;
        const tool = request.tools.find(
          ({ name }) =>
            name === (input.id ? 'schedule.update' : 'schedule.create'),
        );
        assert.ok(tool);
        const result = (await tool.run({
          ...(input.id ? { id: input.id } : {}),
          action: {
            kind: 'message',
            text: input.text ?? '喝水',
          },
          mentions: [input.recipient ?? '79'],
          trigger: { kind: 'interval', at, minutes: input.minutes ?? 30 },
        })) as { ref: string; status: string };
        results.set(command, result);
        yield { type: 'text.final', text: result.status };
      },
      true,
      { locale: 'zh-TW' },
    );
    const group = {
      chatKind: 'group' as const,
      chatTitle: 'Development',
      mentionsBot: true,
    };
    async function submit(
      message: string,
      input: ReminderInput,
      userId = 'member',
    ) {
      inputs.set(message, input);
      await f.platform.emit(inbound(message, message, { ...group, userId }));
    }
    const prompts = () =>
      f.platform.sent.filter(({ buttons }) => buttons?.length);
    async function decide(
      prompt: ReturnType<typeof prompts>[number],
      choice: number,
    ) {
      const button = prompt.buttons?.[choice];
      assert.ok(button);
      await f.platform.emit({
        type: 'callback',
        chatId: chat.chatId,
        callbackId: button.id,
        messageId: prompt.messageId,
        userId: 'owner',
      });
    }
    await f.platform.emit(inbound('allow-reminders', '/allowlist add', group));
    await submit('Create reminder', {});
    await until(t, () => prompts().length === 1);
    const [first] = prompts();
    assert.ok(first);
    assert.deepEqual(
      first.buttons?.map(({ label }) => label),
      ['同意', '拒絕'],
    );
    assert.equal(results.has('Create reminder'), false);
    assert.equal(f.store.listSchedules(chat).length, 0);
    await decide(first, 0);
    await f.gateway.idle();
    assert.equal(results.get('Create reminder')?.status, 'scheduled');
    assert.equal(f.platform.feedback[0]?.decisionText, '✅ 已同意');
    const [schedule] = f.store.listSchedules(chat);
    assert.ok(schedule);
    const [grant] = f.store.listGrants();
    assert.equal(grant?.mode, 'once');
    assert.ok(grant.consumedAt);
    assert.equal(grant.scope.type, 'schedule');
    assert.equal(grant.scope.id, schedule.id);

    await submit('Create identical reminder', {});
    await until(t, () => prompts().length === 2);
    assert.equal(results.has('Create identical reminder'), false);
    const duplicate = prompts()[1];
    assert.ok(duplicate);
    await decide(duplicate, 1);
    assert.equal(f.platform.feedback.at(-1)?.decisionText, '❌ 已拒絕');
    assert.equal(f.store.listSchedules(chat).length, 1);

    await submit(
      'Edit text and cadence',
      { id: schedule.id, minutes: 45, text: '休息一下' },
      'owner',
    );
    await until(
      t,
      () => prompts().length > 2 || results.has('Edit text and cadence'),
    );
    assert.equal(prompts().length, 2);
    await f.gateway.idle();
    assert.equal(results.get('Edit text and cadence')?.status, 'scheduled');

    await submit('Edit recipient', { id: schedule.id, recipient: '80' });
    await until(t, () => prompts().length === 3);
    const changedRecipient = prompts()[2];
    assert.ok(changedRecipient);
    await decide(changedRecipient, 1);
    await f.gateway.idle();
    assert.deepEqual(f.store.getSchedule(schedule.id)?.mentions, ['79']);

    await submit('Edit below the minimum interval', {
      id: schedule.id,
      minutes: 1,
    });
    await until(t, () => prompts().length === 4);
    const highFrequency = prompts()[3];
    assert.ok(highFrequency);
    assert.match(highFrequency.text, /執行間隔可能短於設定的下限/);
    await decide(highFrequency, 1);
    await f.gateway.idle();
    assert.deepEqual(f.store.getSchedule(schedule.id)?.trigger, {
      kind: 'interval',
      at,
      minutes: 45,
    });
    assert.equal(f.store.listSchedules(chat).length, 1);
  },
);

test(
  'a delayed legacy fixed reminder converts its link and keeps all other text',
  { timeout: 4_000 },
  async (t) => {
    const f = await fixture(
      t,
      async function* () {
        yield { type: 'text.final', text: 'Unexpected agent run' };
      },
      false,
      { platformDeclarations: { mentionSyntax: telegramMentionSyntax } },
    );
    await f.platform.emit(
      inbound('allow-old-reminders', '/allowlist add', { chatKind: 'group' }),
    );
    const at = Date.now() - 60_000;
    assert.ok(
      f.store.createSchedule(
        {
          ...chat,
          action: {
            kind: 'message',
            text: '🔔 [月光](tg://user?id=79)，喝水！\n**保留原文**',
          },
          address: { chatId: chat.chatId },
          target: { chatId: chat.chatId },
          createdBy: 'owner',
          deliveryApprovedBy: 'owner',
          id: 'legacy',
          mentions: [],
          missed: 'latest',
          nextDueAt: at,
          status: 'active',
          timezone: 'UTC',
          trigger: { kind: 'once', at },
        },
        20,
      ),
    );
    const note = `[Delayed schedule, originally due ${new Date(at).toISOString()}]\n\n`;
    const expected = note + '🔔 月光，喝水！\n**保留原文**';
    await until(t, () => f.platform.sent.some(({ text }) => text === expected));
    assert.deepEqual(f.platform.sent.at(-1)?.entities, [
      { type: 'mention', offset: note.length + 3, length: 2, userId: '79' },
    ]);
  },
);

test('commands addressed to another bot are recorded without running an agent', async (t) => {
  let runs = 0;
  const f = await fixture(t, async function* () {
    runs++;
    yield { type: 'text.final', text: 'Agent reply' };
  });
  Object.assign(f.platform.platform, { botIdentity: { username: 'our_bot' } });
  const event = inbound('foreign', '/status@other_bot args', {
    mentionsBot: true,
    repliesToBot: true,
  });
  await f.platform.emit(event);
  await f.gateway.idle();
  assert.equal(f.store.getMessage(chat, event.messageId)?.text, event.text);
  assert.equal(runs, 0);
  assert.deepEqual(f.platform.sent, []);
});

test('LINE isSelf mentions and the bot identity reach the agent and the mention survives in history', async (t) => {
  const requests: AgentRequest[] = [];
  const f = await fixture(
    t,
    async function* (request) {
      requests.push(request);
      yield { type: 'text.final', text: 'Done' };
    },
    true,
    {
      context: { recentMessages: 10, summary: { enabled: false } },
      platformKind: 'line',
    },
  );
  const api = new LineApi(
    async () =>
      Response.json({
        userId: 'bot',
        basicId: '@test-bot',
        displayName: '日太０２',
      }),
    'fixture',
  );
  Object.assign(f.platform.platform, {
    botIdentity: await api.identity(AbortSignal.timeout(1000)),
  });
  await f.platform.emit(
    inbound('allow', '/allowlist add', { chatKind: 'group' }),
  );
  for (const id of ['mention', 'follow-up']) {
    const mapped = mapEvent(
      {
        type: 'message',
        source: { type: 'group', groupId: chat.chatId, userId: 'member' },
        message: {
          id,
          type: 'text',
          text: '@日太０２ 來張海綿寶寶梗圖看看實力。',
          mention: { mentionees: [{ type: 'user', isSelf: true }] },
        },
      },
      { emit: f.platform.emit },
    );
    assert.ok(mapped);
    await f.platform.emit(mapped.inbound);
    await f.gateway.idle();
  }
  const [first, second] = requests;
  assert.ok(first && second);
  assert.ok(
    first.context.some(
      ({ source, trust, content }) =>
        source === 'system' &&
        trust === 'trusted' &&
        content.includes('"日太０２" ("@test-bot")'),
    ),
  );
  const current = first.context.find(
    ({ message }) => message?.id === 'mention',
  );
  assert.ok(current?.message);
  assert.equal(JSON.parse(renderContextLine(current)).mentionsYou, true);
  assert.equal('repliesToYou' in current.message, false);
  const historical = second.context.find(
    ({ message }) => message?.id === 'mention',
  );
  assert.equal(historical?.message?.mentionsYou, true);
  const task = f.store
    .listChatTasks({ ...chat, adapterId: f.adapterId })
    .find(({ sourceMessageId }) => sourceMessageId === 'follow-up');
  assert.ok(task);
  const execution = await f.gateway.admin.task(task.id);
  assert.equal(
    execution?.context.find(({ message }) => message?.id === 'mention')?.kind,
    'history',
  );
  assert.equal(
    f.store.getMessage({ ...chat, adapterId: f.adapterId }, 'mention')?.metadata
      ?.mentionsBot,
    true,
  );
});

test('a Telegram owner reply carries repliesToYou without a mention', async (t) => {
  const requests: AgentRequest[] = [];
  const f = await fixture(t, async function* (request) {
    requests.push(request);
    yield { type: 'text.final', text: 'Done' };
  });
  f.platform.platform.capabilities.ownerReplyTriggers = true;
  const bot = { id: '42', username: 'testbot', displayName: 'Test Bot' };
  const update = mapUpdate(
    {
      message: {
        chat: { id: -1001, type: 'group' },
        from: { id: 79 },
        message_id: 2,
        reply_to_message: { message_id: 1, from: { id: 42, is_bot: true } },
        text: 'Follow-up reply',
      },
    },
    bot,
  );
  assert.equal(update?.type, 'message');
  await f.platform.emit({ ...update, userId: 'owner' });
  await f.gateway.idle();
  const current = requests[0]?.context.find(
    ({ message }) => message?.id === '2',
  );
  assert.ok(current?.message);
  assert.equal(JSON.parse(renderContextLine(current)).repliesToYou, true);
  assert.equal('mentionsYou' in current.message, false);
});

test('a forward in a group does not address the bot through its text', async (t) => {
  const requests: AgentRequest[] = [];
  const f = await fixture(t, async function* (request) {
    requests.push(request);
    yield { type: 'text.final', text: 'Done' };
  });
  const bot = { id: '42', username: 'testbot', displayName: 'Test Bot' };
  const tagged = '@testbot 查一下這個';
  const forwardOrigin = {
    type: 'user',
    sender_user: { id: 9, first_name: '日太' },
    date: 1796701101,
  };
  const telegram = (
    messageId: number,
    text: string,
    extra: Record<string, unknown> = {},
    room: Record<string, unknown> = { id: -1001, type: 'supergroup' },
  ) => {
    const update = mapUpdate(
      {
        message: {
          chat: room,
          from: { id: 79 },
          message_id: messageId,
          text,
          entities: text.startsWith('@testbot')
            ? [{ type: 'mention', offset: 0, length: 8 }]
            : [{ type: 'bot_command', offset: 0, length: text.indexOf(' ') }],
          ...extra,
        },
      },
      bot,
    );
    assert.equal(update?.type, 'message');
    return { ...update, userId: 'owner' };
  };
  const group = { adapterId, chatId: '-1001' };
  const decision = (room: ChatRef, messageId: string) => {
    const seq = f.store.getMessage(room, messageId)!.seq;
    return f.store.triggersForMessages([seq]).get(seq);
  };
  const current = (messageId: string) =>
    requests
      .flatMap(({ context }) => context)
      .find(({ message }) => message?.id === messageId)?.message;

  // A forward that tags the bot in a group: no task, stored as a forward.
  await f.platform.emit(telegram(1, tagged, { forward_origin: forwardOrigin }));
  await f.gateway.idle();
  assert.equal(requests.length, 0);
  assert.equal(decision(group, '1')?.reason, 'forwarded');
  assert.equal(decision(group, '1')?.triggered, false);
  const stored = f.store.getMessage(group, '1');
  assert.equal(stored?.text, tagged);
  assert.equal(stored?.metadata?.forwarded, true);
  assert.equal(stored?.metadata?.forwardOrigin?.sender?.name, '日太');
  assert.equal(stored?.metadata?.mentionsBot, undefined);

  // Commands in a group forward do not run, with or without the bot's name.
  await f.platform.emit(
    telegram(2, '/trigger always', { forward_origin: forwardOrigin }),
  );
  await f.platform.emit(
    telegram(3, '/trigger@testbot always', { forward_origin: forwardOrigin }),
  );
  await f.gateway.idle();
  assert.equal(f.store.getChat(group)?.triggerMode ?? null, null);
  assert.equal(decision(group, '2')?.reason, 'forwarded');
  assert.equal(decision(group, '3')?.reason, 'forwarded');
  assert.equal(
    f.platform.sent.filter(({ chatId }) => chatId === '-1001').length,
    0,
  );
  assert.equal(requests.length, 0);

  // The same text sent, not forwarded, still mentions the bot.
  await f.platform.emit(telegram(4, tagged));
  await f.gateway.idle();
  assert.equal(decision(group, '4')?.reason, 'mention');
  assert.equal(current('4')?.mentionsYou, true);

  // A reply that tags the bot on the forward triggers and reads it; the
  // forward in its history still does not mention the bot.
  await f.platform.emit(
    telegram(5, '@testbot 這是什麼', {
      reply_to_message: {
        message_id: 1,
        from: { id: 79 },
        forward_origin: forwardOrigin,
        text: tagged,
      },
    }),
  );
  await f.gateway.idle();
  assert.equal(decision(group, '5')?.reason, 'mention');
  assert.equal(current('5')?.mentionsYou, true);
  assert.equal(current('5')?.replyTo?.text, tagged);
  const forward = requests
    .at(-1)
    ?.context.find(({ message }) => message?.id === '1')?.message;
  assert.equal(forward?.forwarded && typeof forward.forwarded, 'object');
  assert.equal(forward && 'mentionsYou' in forward, false);

  // A forward in a DM is sent for the bot to read and keeps its mention.
  await f.platform.emit(
    telegram(
      6,
      tagged,
      { forward_origin: forwardOrigin },
      { id: 79, type: 'private' },
    ),
  );
  await f.gateway.idle();
  assert.equal(decision({ adapterId, chatId: '79' }, '6')?.triggered, true);
  assert.equal(current('6')?.mentionsYou, true);
});

test('a forward in a group triggers only by the chat setting', () => {
  const forward = inbound('f', '@testbot /status', {
    chatKind: 'group',
    forwarded: true,
  });
  assert.deepEqual(decideTrigger(forward, true, true), {
    triggered: false,
    reason: 'forwarded',
  });
  assert.deepEqual(decideTrigger(forward, true, true, false, 'always'), {
    triggered: true,
    reason: 'always',
  });
  assert.deepEqual(decideTrigger(forward, true, true, false, 'off'), {
    triggered: false,
    reason: 'off',
  });
});

test('records and redacts framework and external tool details without changing agent history', async (t) => {
  const savedValue = 'fixture saved phrase';
  const processValue = 'fixture process phrase';
  const previous = process.env.FIXTURE_TOOL_ENV;
  process.env.FIXTURE_TOOL_ENV = processValue;
  t.after(() => {
    if (previous === undefined) delete process.env.FIXTURE_TOOL_ENV;
    else process.env.FIXTURE_TOOL_ENV = previous;
  });
  const secrets = [
    savedValue,
    processValue,
    'exampleBearer123',
    'sk-fixture-token',
    'ghp_fixturetoken',
    'xoxb-fixture',
    'eyJhbGciOi.eyJzdWIiOi.c2lnbmF0dXJl',
    'af'.repeat(16),
    'aB9+'.repeat(8),
    'named value',
    'nested value',
  ];
  const original = {
    note: `${savedValue}; ${processValue}; Bearer exampleBearer123; sk-fixture-token; ghp_fixturetoken; xoxb-fixture; host console.example.test; eyJhbGciOi.eyJzdWIiOi.c2lnbmF0dXJl; key=${secrets[7]}; secret=${secrets[8]}`,
    apiKey: 'named value',
    nested: { PASSWORD: 'nested value' },
  };
  const f = await fixture(
    t,
    async function* (request) {
      if (request.purpose === 'summary') {
        assert.ok(!JSON.stringify(request.context).includes('head-before-cap'));
        return;
      }
      const tool = request.tools.find(({ name }) => name === 'fixture.echo')!;
      assert.deepEqual(
        await tool.run(original, undefined, 'framework-1'),
        original,
      );
      await assert.rejects(
        tool.run(null, undefined, 'framework-invalid'),
        /Invalid tool arguments/,
      );
      yield { type: 'tool.started', callId: 'native-1', name: 'native.read' };
      yield {
        type: 'tool.input',
        callId: 'native-1',
        args: { authorization: 'named value', data: savedValue },
      };
      yield {
        type: 'tool.finished',
        callId: 'native-1',
        name: 'native.read',
        status: 'error',
        result:
          'head-before-cap ' +
          'x'.repeat(400) +
          ` ${processValue} tail-after-cap`,
      };
      yield { type: 'usage', inputTokens: 14, outputTokens: 3 };
      yield { type: 'text.final', text: 'finished' };
    },
    true,
    {
      credentials: { FIXTURE_PASSWORD: savedValue },
      web: { toolDetails: { maxChars: 200 } },
      agentOptions: { customEnv: 'FIXTURE_TOOL_ENV' },
      plugins: [
        {
          name: 'echo',
          tools: [
            {
              name: 'fixture.echo',
              description: 'Echo',
              schema: { type: 'object' },
              run: async (args) => args,
            },
          ],
        },
      ],
    },
  );
  await f.platform.emit(
    inbound('capture', 'Capture this', { userDisplay: 'Owner name' }),
  );
  await f.gateway.idle();
  const [task] = f.store.listChatTasks(chat);
  assert.ok(task);
  const calls = f.store.taskToolCalls([task.id]);
  assert.deepEqual(
    calls.map(({ callId, status }) => [callId, status]),
    [
      ['framework-1', 'ok'],
      ['framework-invalid', 'error'],
      ['native-1', 'error'],
    ],
  );
  assert.ok(
    calls.every(
      ({ startedAt, endedAt }) => endedAt !== null && endedAt >= startedAt,
    ),
  );
  const [echo, invalid, native] = calls;
  assert.match(echo!.args!, /\[redacted\]/);
  assert.match(echo!.args!, /console\.example\.test/);
  assert.match(invalid!.result!, /Invalid tool arguments/);
  assert.match(native!.args!, /"authorization": "\[redacted\]"/);
  assert.match(
    f.gateway.admin.toolCall(task.id, native!.seq)!.result!,
    /^head-before-cap .*…\[omitted \d+ chars\]….*\[redacted\] tail-after-cap$/,
  );
  for (const { args, result } of calls) {
    assert.ok(Buffer.byteLength(args ?? '') <= 64 * 1024);
    assert.ok(Buffer.byteLength(result ?? '') <= 64 * 1024);
    for (const secret of secrets) {
      assert.ok(!args?.includes(secret));
      assert.ok(!result?.includes(secret));
    }
  }
  assert.deepEqual(
    f.store.listChatMessages(chat).map(({ text }) => text),
    ['finished', 'Capture this'],
  );
  const view = f.gateway.admin.chat(chat)!;
  assert.equal(
    view.messages.find(({ direction }) => direction === 'inbound')?.displayName,
    'Owner name',
  );
  assert.equal(view.tasks[0]?.sourceSeq, view.messages.at(-1)?.seq);
  assert.equal(view.tasks[0]?.inputTokens, 14);
  assert.equal(view.tasks[0]?.tools.length, 3);
  const preview = view.tasks[0]?.tools.find(
    ({ name }) => name === 'native.read',
  );
  assert.equal(preview?.argsPreview, 'authorization: [redacted]');
  assert.equal(preview?.args, null);
  assert.equal(preview?.result, null);
  const { chats, totals } = f.gateway.admin.overview(Date.now());
  assert.deepEqual(totals, {
    chats: 1,
    tasksToday: 1,
    failedToday: 0,
    pendingApprovals: 0,
  });
  assert.equal(chats[0]?.messageCount, 2);
});

test('disabled tool details keep names in trace and skip argument and result storage', async (t) => {
  const f = await fixture(
    t,
    async function* (request) {
      const tool = request.tools.find(({ name }) => name === 'fixture.echo')!;
      await tool.run('hidden framework data');
      yield {
        type: 'tool.started',
        callId: 'native',
        name: 'native.read',
        args: 'hidden native data',
      };
      yield {
        type: 'tool.finished',
        callId: 'native',
        name: 'native.read',
        status: 'ok',
        result: 'hidden native result',
      };
      yield { type: 'text.final', text: 'finished' };
    },
    true,
    {
      web: { toolDetails: { enabled: false } },
      plugins: [
        {
          name: 'echo',
          tools: [
            {
              name: 'fixture.echo',
              description: 'Echo',
              schema: { type: 'string' },
              run: async (args) => args,
            },
          ],
        },
      ],
    },
  );
  await f.platform.emit(inbound('capture-disabled', 'Capture this'));
  await f.gateway.idle();
  await f.trace.flush();
  const [task] = f.store.listChatTasks(chat);
  assert.ok(task);
  assert.deepEqual(f.store.taskToolCalls([task.id]), []);
  const view = f.gateway.admin.trace(task.id)!;
  assert.deepEqual(
    view.task.tools.map(({ name, args, result }) => [name, args, result]),
    [
      ['fixture.echo', null, null],
      ['native.read', null, null],
    ],
  );
  assert.doesNotMatch(JSON.stringify(view), /hidden/);
});

test('redacts web search results before capping their stored size', async (t) => {
  const fixtureSecret = 'fixture web search credential';
  const f = await fixture(
    t,
    async function* () {
      yield {
        type: 'tool.finished',
        callId: 'search-1',
        name: 'web_search',
        status: 'ok',
        args: { type: 'search', query: fixtureSecret },
        result: {
          status: 'completed',
          durationMs: 25,
          results: [
            {
              title: 'Example page',
              url: 'https://example.com/',
              snippet: fixtureSecret + ' 界'.repeat(2_000),
            },
          ],
        },
      };
      yield { type: 'text.final', text: 'finished' };
    },
    true,
    { credentials: { FIXTURE_PASSWORD: fixtureSecret } },
  );
  await f.platform.emit(inbound('web-search', 'Search'));
  await f.gateway.idle();
  const [task] = f.store.listChatTasks(chat);
  assert.ok(task);
  const [call] = f.store.taskToolCalls([task.id]);
  assert.ok(call?.result);
  assert.equal(call.status, 'ok');
  assert.ok(Buffer.byteLength(call.result) <= 4 * 1024);
  assert.match(call.result, /"durationMs": 25/);
  assert.match(call.result, /"snippet": "\[redacted\]/);
  assert.match(call.result, /…\[truncated \d+ bytes\]$/u);
  assert.ok(!call.result.includes(fixtureSecret));
  assert.equal(JSON.parse(call.args!).query, '[redacted]');
  assert.match(
    f.gateway.admin.toolCall(task.id, call.seq)?.result ?? '',
    /Example page/,
  );
});

test(
  'framework tool records pending and denied status with a linked approval',
  { timeout: 5000 },
  async (t) => {
    const f = await fixture(t, async function* (request) {
      const tool = request.tools.find(({ name }) => name === 'scoped_tool')!;
      await assert.rejects(
        tool.run({ id: 'requires-approval' }, undefined, 'gated'),
        /The action could not be completed/,
      );
      yield { type: 'text.final', text: 'finished' };
    });
    await f.platform.emit(inbound('gated-trigger', 'Use the scoped tool'));
    await until(t, () =>
      f.store.listApprovals().some(({ promptMessageId }) => promptMessageId),
    );
    const [record] = f.store.listApprovals();
    assert.ok(record?.promptMessageId);
    const pending = f.store.taskToolCalls([record.taskId])[0];
    assert.equal(pending?.status, 'pending-approval');
    assert.equal(pending?.endedAt, null);
    assert.equal(pending?.approvalId, record.id);
    assert.match(
      f.gateway.admin.approvals().approvals[0]!.args!,
      /requires-approval/,
    );
    await f.platform.emit(
      inbound('gated-deny', 'deny', {
        replyTo: { id: record.promptMessageId },
      }),
    );
    await f.gateway.idle();
    assert.equal(f.store.taskToolCalls([record.taskId])[0]?.status, 'denied');
    assert.equal(f.gateway.admin.approvals().approvals[0]?.status, 'denied');
  },
);

test('admin overview uses indexed activity and trims previews across 1,000 chats', async (t) => {
  const f = await fixture(t, async function* () {
    yield { type: 'text.final', text: 'fixture' };
  });
  const now = Date.now();
  for (let i = 0; i < 1000; i++) {
    const ref = { adapterId, chatId: 'room-' + i };
    f.store.recordInbound(
      { ...ref, kind: 'group', title: 'Room ' + i },
      { adapterId, userId: 'fixture-user', display: 'Fixture sender' },
      {
        ...ref,
        messageId: 'message-' + i,
        direction: 'inbound',
        userId: 'fixture-user',
        replyTo: null,
        threadId: null,
        text: '文'.repeat(100),
        raw: null,
      },
    );
    f.store.createTask({
      ...ref,
      id: 'task-' + i,
      sourceMessageId: 'message-' + i,
      agentId: 'test',
      model: 'fixture-model',
      createdAt: now,
      startedAt: now,
      finishedAt: null,
      status: 'running',
    });
  }
  f.store.updateTask('task-500', { startedAt: Date.now() + 1_000 });
  // Each chat's latest activity comes from an index instead of a table scan.
  const plan = f.store.adminOverviewChatsQueryPlan();
  for (const table of ['messages', 'tasks'])
    assert.ok(
      plan.some(
        (step) =>
          step.startsWith(`SEARCH ${table} USING `) && step.includes('INDEX'),
      ) && !plan.some((step) => step.startsWith(`SCAN ${table}`)),
      plan.join('\n'),
    );
  const overview = f.gateway.admin.overview(Date.now(), 'test');
  assert.equal(overview.totals.chats, 1000);
  assert.equal(overview.totals.tasksToday, 1000);
  assert.equal(overview.chats.length, 200);
  assert.equal(overview.chats[0]?.chatId, 'room-500');
  assert.deepEqual(overview.chats[0]?.preview, {
    sender: 'Fixture sender',
    text: '文'.repeat(79) + '…',
  });
  const [agent] = f.gateway.admin.agents(Date.now());
  assert.equal(agent?.chats, 1000);
  assert.equal(agent?.active, 1000);
  assert.equal(agent?.recent.length, 3);
  assert.equal(agent?.login, 'unknown');
});

test('admin subscriptions receive committed activity with no message or tool contents', async (t) => {
  const f = await fixture(t, async function* () {
    yield { type: 'text.final', text: 'fixture' };
  });
  const events: AdminEvent[] = [];
  const unsubscribe = f.gateway.admin.subscribe((event) => {
    if (event.kind === 'message')
      assert.equal(
        f.store.listChatMessages(chat).some(({ seq }) => seq === event.seq),
        true,
      );
    if (event.kind === 'task')
      assert.equal(f.store.getTask(event.id)?.status, event.status);
    events.push(event);
  });
  const message = f.store.recordInbound(
    { ...chat, kind: 'group', title: 'Room' },
    { adapterId, userId: 'fixture-user', display: 'Fixture' },
    {
      ...chat,
      messageId: 'message',
      direction: 'inbound',
      userId: 'fixture-user',
      replyTo: null,
      threadId: null,
      text: 'private message',
      raw: null,
    },
  )!;
  const now = Date.now();
  f.store.createTask({
    ...chat,
    id: 'task',
    sourceMessageId: 'message',
    agentId: 'test',
    model: 'fixture',
    status: 'running',
    createdAt: now,
    startedAt: now,
    finishedAt: null,
  });
  const seq = f.store.createToolCall({
    taskId: 'task',
    name: 'tool',
    callId: 'call',
    startedAt: now,
    endedAt: null,
    args: 'private args',
    result: null,
    status: null,
    approvalId: null,
  })!;
  assert.deepEqual(f.gateway.admin.overview(now).chats[0]?.activeTasks, [
    { id: 'task', currentTool: 'tool' },
  ]);
  f.store.createApproval({
    ...chat,
    id: 'approval',
    taskId: 'task',
    action: 'tool',
    requester: 'fixture-user',
    resource: { type: 'global' },
    status: 'pending',
    requestedAt: now,
    approverId: null,
    continuation: null,
    expiresAt: now + 1000,
    decidedAt: null,
    decidedBy: null,
    promptFormat: null,
    promptMessageId: null,
  });
  f.store.updateToolCall(seq, {
    status: 'ok',
    endedAt: now + 1,
    result: 'private result',
  });
  f.store.cancelApproval('approval', now + 2);
  const summary = f.store.beginSummary(chat);
  f.store.saveSummary({
    ...summary,
    throughSeq: message.seq,
    text: 'private summary',
  });
  f.store.setChatRoute(chat, { thinking: 'high' });
  f.store.updateTask('task', { status: 'completed', finishedAt: now + 3 });
  const schedule: ScheduleRecord = {
    ...chat,
    id: 'scheduled',
    address: { chatId: chat.chatId },
    target: { chatId: chat.chatId },
    action: { kind: 'message', text: 'private schedule' },
    trigger: { kind: 'once', at: now },
    nextDueAt: now,
    status: 'active',
    timezone: 'UTC',
    missed: 'latest',
    createdBy: 'fixture-user',
    deliveryApprovedBy: null,
    mentions: [],
  };
  const run = {
    scheduleId: schedule.id,
    dueAt: now,
    startedAt: now,
    finishedAt: null,
    status: 'claimed' as const,
  };
  assert.equal(f.store.createSchedule(schedule, Infinity), true);
  assert.equal(f.store.claimScheduleRun(schedule, run, null), true);
  f.store.finishScheduleRun({ ...run, status: 'sent', finishedAt: now + 4 });
  assert.deepEqual(
    events.filter((event) => event.kind === 'schedule'),
    [
      { kind: 'schedule', id: schedule.id, status: 'active', lastRun: null },
      { kind: 'schedule', id: schedule.id, status: 'done', lastRun: now },
      { kind: 'schedule', id: schedule.id, status: 'done', lastRun: now },
    ],
  );

  assert.deepEqual(
    events.map((event) => event.kind),
    [
      'message',
      'task',
      'tool',
      'approval',
      'tool',
      'approval',
      'summary',
      'chat',
      'task',
      'schedule',
      'schedule',
      'schedule',
    ],
  );
  assert.doesNotMatch(JSON.stringify(events), /private/);
  assert.equal(f.gateway.admin.toolCall('task', seq)?.result, 'private result');
  assert.equal(f.gateway.admin.chat(chat)?.tasks[0]?.tools[0]?.result, null);
  await f.configure(true, { model: 'reloaded-model' });
  await until(t, () => events.some((event) => event.kind === 'reload'));
  const afterReload = events.length;
  unsubscribe();
  f.store.setChatRoute(chat, { thinking: 'low' });
  assert.equal(events.length, afterReload);
});

test(
  'records the input, transcript, resolved model and delivery, including a supplement',
  { timeout: 5_000 },
  async (t) => {
    const waiting = Promise.withResolvers<void>();
    const f = await fixture(
      t,
      async function* (request, io) {
        if (request.purpose) return;
        yield { type: 'sessionId', sessionId: 'session-demo' };
        yield { type: 'model', model: 'resolved-test', reasoning: 'high' };
        yield { type: 'reasoning', text: 'Consider ' };
        yield { type: 'reasoning', text: 'sk-fixture-reasoning' };
        yield { type: 'text.delta', text: 'Checking ' };
        yield { type: 'text.delta', text: 'the request' };
        yield {
          type: 'tool.started',
          name: 'fake.tool',
          callId: 'call',
          args: 'sk-args-secret ' + '界'.repeat(23_000),
        };
        yield {
          type: 'tool.finished',
          name: 'fake.tool',
          callId: 'call',
          status: 'ok',
          result: 'sk-result-secret ' + '界'.repeat(23_000),
        };
        waiting.resolve();
        for await (const addition of io.supplements) {
          assert.equal(addition.text, 'One more detail');
          break;
        }
        yield { type: 'text.final', text: 'Done sk-fixture-output' };
      },
      true,
      { durable: true },
    );
    const group = { chatKind: 'group', userId: 'member' } as const;
    const sticker = {
      index: 0,
      kind: 'sticker',
      set: '11537',
      stickerId: '52002734',
      stickerFormat: 'static',
      emoji: '✨',
      keywords: ['over board', 'Sparkle', 'emo', 'Satisfied', 'good'],
    } as const;
    const attachment = { ...sticker, keywords: [...sticker.keywords] };
    await f.platform.emit(inbound('summarized', 'Summarized message', group));
    await f.platform.emit(
      inbound('history', 'Historical message', {
        ...group,
        attachments: [{ ...attachment, fileId: 'private-history-file' }],
      }),
    );
    const historical = f.store.getMessage(chat, 'history')!;
    const first = f.store.beginSummary(chat);
    assert.ok(
      f.store.saveSummary({
        ...first,
        text: 'Earlier summary',
        throughSeq: historical.seq - 1,
      }),
    );
    const summary = f.store.getSummary(chat)!;
    f.store.setChatRoute(chat, { model: 'default' });
    await f.platform.emit(
      inbound('request', '', {
        chatKind: 'group',
        mentionsBot: true,
        attachments: [{ ...attachment, fileId: 'private-new-file' }],
        replyTo: { id: 'history', quote: 'Historical message' },
      }),
    );
    await waiting.promise;

    const task = f.store.listChatTasks(chat)[0]!;
    assert.equal(task.model, 'resolved-test');
    await until(t, () => f.store.getTaskEvents(task.id).length === 3);
    const reopened = new SqliteStore(f.dbPath);
    try {
      assert.equal(reopened.getTaskExecution(task.id), undefined);
      assert.deepEqual(
        reopened.getTaskEvents(task.id).map(({ kind }) => kind),
        ['reasoning', 'text', 'tool'],
      );
    } finally {
      reopened.close();
    }

    await f.platform.emit(
      inbound('history', 'Edited later', { ...group, edited: true }),
    );
    await f.platform.emit(
      inbound('extra', 'One more detail', {
        chatKind: 'group',
        mentionsBot: true,
        replyTo: { id: 'request' },
      }),
    );
    await f.gateway.idle();
    const execution = await f.gateway.admin.task(task.id);
    assert.ok(execution);
    assert.equal(execution.task.model, 'resolved-test');
    assert.deepEqual(execution.agent, {
      agentId: 'test',
      kind: 'fake',
      model: 'resolved-test',
      requestedModel: 'default',
      reasoning: 'high',
    });
    assert.deepEqual(
      execution.input?.map(({ content }) => content),
      ['[sticker]', 'One more detail'],
    );
    assert.equal(execution.refs?.summary?.revision, summary.revision);
    assert.deepEqual(execution.refs?.history.seqs, [historical.seq]);
    assert.equal(execution.refs?.session.sessionId, 'session-demo');
    const historyBlock = execution.context.find(
      ({ kind }) => kind === 'history',
    );
    assert.equal(historyBlock?.text, 'Historical message');
    assert.deepEqual(historyBlock.message?.attachments, [attachment]);
    const newBlock = execution.context.find(({ kind }) => kind === 'new');
    assert.equal(newBlock?.text, '[sticker]');
    assert.deepEqual(newBlock.message?.attachments, [attachment]);
    assert.deepEqual(newBlock.message?.replyTo?.attachments, [attachment]);
    assert.equal(newBlock.message?.replyTo?.quote, 'Historical message');
    assert.doesNotMatch(
      JSON.stringify(execution),
      /fileId|private-(?:history|new)-file/,
    );
    assert.equal(
      execution.context.find(({ kind }) => kind === 'summary')?.text,
      'Earlier summary',
    );
    assert.equal(execution.trigger?.reason, 'mention');
    assert.deepEqual(
      execution.events.map(({ kind }) => kind),
      ['reasoning', 'text', 'tool', 'supplement', 'text', 'delivery'],
    );
    assert.deepEqual(execution.events[0]?.data, {
      text: 'Consider [redacted]',
    });
    assert.deepEqual(execution.events[1]?.data, {
      text: 'Checking the request',
    });
    const event = execution.events.find(({ kind }) => kind === 'tool');
    assert.ok(event?.kind === 'tool');
    assert.ok(event.tool?.args?.includes('[redacted]'));
    assert.ok((event.tool?.result?.length ?? 0) <= 4000);
    const call = f.store.taskToolCalls([task.id])[0]!;
    for (const detail of [call.args!, call.result!]) {
      assert.ok(Buffer.byteLength(detail) <= 64 * 1024);
      assert.match(detail, /^\[redacted\] 界+…\[truncated \d+ bytes\]$/);
    }
    assert.equal(execution.output, 'Done [redacted]');
    assert.deepEqual(execution.supplements, [
      { messageId: 'extra', at: execution.events[3]!.at, afterEventSeq: 3 },
    ]);
    assert.deepEqual(execution.outcome?.delivery?.parts, [
      { messageId: f.platform.sent.at(-1)!.messageId, ok: true },
    ]);
    assert.equal(execution.outcome?.kind, 'delivered');
    assert.ok(execution.timing?.firstTokenMs !== undefined);
  },
);

test('agent run spans preserve the last model usage across context updates and summarize tools and text', async (t) => {
  let observed: AgentRequest | undefined;
  const f = await fixture(t, async function* (request) {
    observed = request;
    yield { type: 'sessionId', sessionId: 'private-session' };
    yield { type: 'model', model: 'resolved-model', reasoning: 'high' };
    yield {
      type: 'usage',
      inputTokens: 9,
      cachedInputTokens: 3,
      outputTokens: 3,
    };
    yield { type: 'text.delta', text: 'private draft' };
    yield {
      type: 'tool.started',
      callId: 'first',
      name: 'native',
      args: 'private args',
    };
    yield {
      type: 'tool.finished',
      callId: 'first',
      name: 'native',
      status: 'ok',
      result: 'private result',
    };
    yield {
      type: 'tool.finished',
      callId: 'second',
      name: 'native',
      status: 'denied',
    };
    await request.tools
      .find(({ name }) => name === 'send.reaction')!
      .run({ emoji: '👍' });
    yield {
      type: 'usage',
      inputTokens: 42,
      ...(!request.resumeSessionId && {
        cachedInputTokens: 30,
        cacheWriteTokens: 0,
      }),
      outputTokens: 5,
      contextTokens: 40,
    };
    yield { type: 'usage', contextTokens: 41, contextWindow: 100 };
    yield { type: 'text.final', text: 'Final reply' };
  });
  f.platform.platform.capabilities.reactions = true;
  f.platform.platform.sendReaction = async () => {};
  await f.platform.emit(
    inbound('summarized', 'Earlier summarized message', {
      chatKind: 'group',
      userId: 'member',
    }),
  );
  assert.ok(
    f.store.saveSummary({
      ...f.store.beginSummary(chat),
      throughSeq: f.store.getMessage(chat, 'summarized')!.seq,
      text: 'private summary',
    }),
  );
  await f.platform.emit(
    inbound('history', 'Earlier message', {
      chatKind: 'group',
      userId: 'member',
    }),
  );
  f.store.setChatRoute(chat, { model: 'default' });
  await f.platform.emit(
    inbound('usage', 'private prompt', {
      chatKind: 'group',
      mentionsBot: true,
    }),
  );
  await f.gateway.idle();
  await f.trace.flush();

  const task = f.store.listChatTasks(chat)[0]!;
  const spans = f.store.taskTrace(task.id);
  const attrs = { taskId: task.id, agentId: 'test', model: 'default' };
  const run = spans.find(({ name }) => name === 'agent.run');
  const scope = sessionScope(chat, 'test', 'default', 'private-session');
  assert.equal(run?.status, 'ok');
  assert.ok(observed);
  const tools = JSON.stringify(
    observed.tools.map(({ name, description, schema }) => ({
      name,
      description,
      schema,
    })),
  );
  const instructions = observed.context
    .filter(isStableInstruction)
    .map(renderContextLine)
    .join('\n');
  const hash = (text: string) =>
    createHash('sha256').update(text).digest('hex').slice(0, 16);
  const prompt = {
    resumed: false,
    toolCount: observed.tools.length,
    toolsChars: tools.length,
    toolsHash: hash(tools),
    instructionsChars: instructions.length,
    instructionsHash: hash(instructions),
    summaryChars: 'private summary'.length,
    historyChars: 'Earlier message'.length,
    newChars: 'private prompt'.length,
    imageCount: 0,
  };
  assert.deepEqual(run?.attrs, {
    ...attrs,
    ...prompt,
    resolvedModel: 'resolved-model',
    reasoning: 'high',
    sessionScope: scope,
    sessionMode: 'new',
    contextBlocks: observed.context.length,
    contextChars: observed.context.reduce(
      (sum, block) => sum + block.content.length,
      0,
    ),
    toolDefinitions: observed.tools.length,
    toolDefinitionChars: observed.tools.reduce(
      (sum, tool) =>
        sum + tool.description.length + JSON.stringify(tool.schema).length,
      0,
    ),
    toolCalls: 3,
    toolErrors: 1,
    inputTokens: 42,
    cachedInputTokens: 30,
    cacheWriteTokens: 0,
    outputTokens: 5,
    contextTokens: 41,
    outputChars: 'Final reply'.length,
    outcome: 'ok',
  });
  assert.deepEqual(
    spans.find(({ name }) => name === 'agent.first_text')?.attrs,
    {
      ...attrs,
      resolvedModel: 'resolved-model',
    },
  );
  const children = spans.filter(({ name }) => name === 'agent.tool');
  assert.equal(children.length, 2);
  for (const child of children)
    assert.deepEqual(child.attrs, {
      ...attrs,
      name: 'native',
      toolCallSeq: child.attrs.toolCallSeq,
    });
  assert.deepEqual(f.trace.latestSessionSpan(scope, 'context')?.attrs, {
    ...attrs,
    sessionScope: scope,
    inputTokens: null,
    outputTokens: null,
    contextTokens: 41,
    contextWindow: 100,
  });
  // Only the reply's send records what the chat shows.
  assert.doesNotMatch(
    JSON.stringify(
      spans
        .filter(({ name }) => name !== 'outbound.send')
        .map(({ attrs }) => attrs),
    ),
    /private (?:draft|args|result|prompt|summary)|Earlier message|private-session|Final reply/,
  );
  const sent = spans.filter(({ name }) => name === 'outbound.send');
  assert.equal(sent.length, 1);
  assert.doesNotMatch(
    JSON.stringify(sent[0]!.attrs),
    /private (?:draft|args|result|prompt|summary)|Earlier message|private-session/,
  );
  assert.match(JSON.stringify(sent[0]!.attrs.parts), /Final reply/);
  const detail = (await f.gateway.admin.task(task.id))?.task;
  assert.equal(detail?.cachedInputTokens, 33);
  assert.equal(detail?.cacheWriteTokens, 0);
  assert.equal(detail?.contextTokens, 41);
  assert.deepEqual(detail?.agentRuns, [
    {
      startedAt: run!.startedAt,
      inputTokens: 51,
      outputTokens: 8,
      cachedInputTokens: 33,
      cacheWriteTokens: 0,
      prompt,
    },
  ]);
  const [listed] = f.gateway.admin.tasks({ limit: 1 });
  assert.equal(listed?.cachedInputTokens, 33);
  assert.equal(listed?.cacheWriteTokens, 0);
  assert.equal(listed?.contextTokens, 41);

  await f.platform.emit(
    inbound('usage-next', 'Follow-up', {
      chatKind: 'group',
      mentionsBot: true,
    }),
  );
  await f.gateway.idle();
  await f.trace.flush();
  const [followUp] = f.store.listChatTasks(chat);
  const nextDetail = (await f.gateway.admin.task(followUp!.id))!.task;
  const [nextRun] = nextDetail.agentRuns!;
  assert.equal(nextDetail.cachedInputTokens, 3);
  assert.equal(nextRun?.cachedInputTokens, 3);
  assert.equal(f.gateway.admin.tasks({ limit: 1 })[0]?.cachedInputTokens, 3);
  assert.equal(
    f.store.taskTrace(followUp!.id).find(({ name }) => name === 'agent.run')
      ?.attrs.cachedInputTokens,
    undefined,
  );
  assert.equal(nextRun?.prompt?.resumed, true);
  assert.equal(nextRun?.prompt?.newChars, 'Follow-up'.length);
  assert.equal(nextRun?.prompt?.summaryChars, 0);
  assert.equal(nextRun?.prompt?.instructionsChanged, false);
  assert.equal(nextRun?.prompt?.toolsChanged, false);
});

test('task detail sums usage across runs beyond the trace display limit', async (t) => {
  const f = await fixture(t, async function* () {
    yield { type: 'text.final', text: 'fixture' };
  });
  const taskId = 'task-totals';
  f.store.createTask({
    ...chat,
    id: taskId,
    sourceMessageId: 'fixture',
    agentId: 'test',
    model: 'default',
    status: 'sent',
    createdAt: 900,
    startedAt: 1000,
    finishedAt: 1600,
  });
  const span = (
    name: string,
    startedAt: number,
    attrs: TraceSpan['attrs'] = {},
    endedAt = startedAt,
  ): TraceSpan => ({
    name,
    startedAt,
    endedAt,
    durationMs: endedAt - startedAt,
    status: 'ok',
    attrs: { ...attrs, taskId },
  });
  f.store.writeTraceSpans([
    span('agent.run', 1000, { inputTokens: 1 }, 1200),
    span('agent.usage', 1000, {
      inputTokens: 100,
      outputTokens: 5,
      cachedInputTokens: 80,
      cacheWriteTokens: 1,
      contextTokens: 105,
    }),
    span('agent.usage', 1200, { inputTokens: 0, outputTokens: 0 }),
    ...Array.from({ length: taskTraceLimit }, () => span('fixture', 1250)),
    span('agent.run', 1300, { inputTokens: 2 }, 1500),
    span('agent.usage', 1350, { purpose: 'summary', inputTokens: 999 }),
    span('agent.usage', 1400, { purpose: 'memory', outputTokens: 999 }),
    span('agent.usage', 1500, {
      inputTokens: 200,
      outputTokens: 7,
      cachedInputTokens: 150,
      cacheWriteTokens: 3,
    }),
    span('agent.usage', 1550, { contextTokens: 42 }),
    span('agent.usage', 1560, { contextTokens: null }),
  ]);

  const task = (await f.gateway.admin.task(taskId))?.task;
  assert.equal(task?.inputTokens, 300);
  assert.equal(task?.outputTokens, 12);
  assert.equal(task?.cachedInputTokens, 230);
  assert.equal(task?.cacheWriteTokens, 4);
  assert.equal(task?.contextTokens, 42);
  assert.deepEqual(task?.agentRuns, [
    {
      startedAt: 1000,
      inputTokens: 100,
      outputTokens: 5,
      cachedInputTokens: 80,
      cacheWriteTokens: 1,
    },
    {
      startedAt: 1300,
      inputTokens: 200,
      outputTokens: 7,
      cachedInputTokens: 150,
      cacheWriteTokens: 3,
    },
  ]);
});

test('failed agent run records the full redacted error in the trace and a short task outcome', async (t) => {
  const f = await fixture(t, async function* () {
    yield { type: 'sessionId', sessionId: 'private-session' };
    yield { type: 'model', model: 'resolved-model' };
    yield { type: 'text.delta', text: 'unfinished' };
    yield {
      type: 'error',
      error: new Error(
        'provider failed private-session secret=fixture-secret ' +
          'x'.repeat(320) +
          '\nsecond line',
      ),
    };
  });
  await f.platform.emit(inbound('error', 'Prompt'));
  await f.gateway.idle();
  const task = f.store.listChatTasks(chat)[0]!;
  assert.equal(task.status, 'failed');
  const run = f.trace.recent.find(
    ({ name, attrs }) => name === 'agent.run' && attrs.taskId === task.id,
  );
  assert.equal(run?.status, 'error');
  assert.equal(run.attrs.outcome, 'error');
  assert.equal(run.attrs.resolvedModel, 'resolved-model');
  assert.equal(run.attrs.inputTokens, null);
  assert.equal(run.attrs.outputTokens, null);
  assert.equal(run.attrs.contextTokens, null);
  const detail = (await f.gateway.admin.task(task.id))?.task;
  assert.ok(detail);
  assert.equal(detail.inputTokens, undefined);
  assert.equal(detail.outputTokens, undefined);
  assert.equal(detail.cachedInputTokens, undefined);
  assert.equal(detail.cacheWriteTokens, undefined);
  assert.equal(detail.contextTokens, undefined);
  assert.equal(run.attrs.outputChars, 0);
  // The trace keeps the full redacted error; the outcome message is its short first line.
  const full = run.attrs.error;
  assert.ok(typeof full === 'string');
  assert.match(
    full,
    /^Error: provider failed \[redacted session\] secret=\[redacted\] x{320}\nsecond line\n {4}at /u,
  );
  assert.doesNotMatch(full, /fixture-secret|private-session/);
  const outcome = f.store.getTaskExecution(task.id)?.outcome.error;
  const error = outcome?.message;
  assert.ok(typeof error === 'string');
  assert.equal(error.length, 300);
  assert.ok(full.startsWith(error));
  assert.doesNotMatch(error, /second line/);
  assert.equal(outcome?.detail, full);
  const failed = f.trace.recent.find(({ name }) => name === 'task.failed');
  assert.equal(failed?.attrs.error, error);
  assert.equal(failed?.attrs.detail, full);
});

test('an overload retries in the same session with progress and earlier supplements', async (t) => {
  const requests: AgentRequest[] = [];
  const ready = Promise.withResolvers<void>();
  const deleted: string[] = [];
  const f = await fixture(t, async function* (request, io) {
    requests.push(request);
    if (requests.length === 1) {
      yield { type: 'sessionId', sessionId: 'private-session' };
      await request.tools
        .find(({ name }) => name === 'send.progress')!
        .run({ text: 'Working' });
      await request.tools
        .find(({ name }) => name === 'history.search')!
        .run({ query: 'Question' });
      const fetch = request.tools.find(({ name }) => name === 'web.fetch');
      assert.ok(fetch);
      await assert.rejects(
        fetch.run({ url: 'file:///etc/hostname' }),
        /HTTP or HTTPS/,
      );
      ready.resolve();
      for await (const supplement of io.supplements) {
        assert.equal(supplement.text, 'Follow-up');
        break;
      }
      throw new AgentFailure(
        'overloaded',
        'Busy private-session secret=fixture-secret',
        {
          retryAfterMs: 5,
        },
      );
    }
    assert.equal(request.resumeSessionId, 'private-session');
    assert.ok(request.context.some(({ content }) => content === 'Follow-up'));
    await request.tools
      .find(({ name }) => name === 'send.progress')!
      .run({ text: 'Working' });
    yield { type: 'text.final', text: 'Answer' };
  });
  f.platform.platform.editMessage = async () => {};
  f.platform.platform.deleteMessage = async ({ messageId }) => {
    deleted.push(messageId);
  };
  await f.platform.emit(inbound('overload', 'Question'));
  await ready.promise;
  await f.platform.emit(
    inbound('follow-up', 'Follow-up', {
      replyTo: { id: 'overload' },
    }),
  );
  await f.gateway.idle();
  const [task] = f.store.listChatTasks(chat);
  assert.equal(task?.status, 'sent');
  assert.equal(requests.length, 2);
  assert.deepEqual(
    f.platform.sent.map(({ text }) => text),
    ['Working', 'Answer'],
  );
  assert.deepEqual(deleted, ['bot-1']);
  const record = await f.gateway.admin.task(task!.id);
  const retry = {
    attempt: 1,
    code: 'overloaded',
    delayMs: 5,
    message: 'Error: Busy [redacted session] secret=[redacted]',
  };
  const retries = record?.events
    .filter(({ kind }) => kind === 'retry')
    .map(({ data }) => data as typeof retry & { detail?: string });
  assert.deepEqual(
    retries?.map((data) => ({ ...data, detail: undefined })),
    [{ ...retry, detail: undefined }],
  );
  assert.match(
    retries?.[0]?.detail ?? '',
    /^Error: Busy \[redacted session\] secret=\[redacted\] \[code overloaded\]\n {4}at /u,
  );
  assert.equal(record?.task.agentRuns?.length, 2);
  assert.ok(
    f.trace.recent.some(
      ({ name, attrs }) =>
        name === 'agent.retry' &&
        attrs.code === retry.code &&
        attrs.delayMs === retry.delayMs,
    ),
  );
});

test('a refusal retries once with a fresh main session before sending the answer', async (t) => {
  const requests: AgentRequest[] = [];
  const f = await fixture(t, async function* (request) {
    requests.push(request);
    if (requests.length === 2)
      throw new AgentFailure('refusal', 'The request was refused');
    yield {
      type: 'sessionId',
      sessionId: requests.length === 1 ? 'original' : 'fresh',
    };
    yield { type: 'text.final', text: 'Answer' };
  });
  await f.platform.emit(inbound('initial', 'Start a session'));
  await f.gateway.idle();
  await f.platform.emit(inbound('refused', 'Second question'));
  await f.gateway.idle();
  assert.deepEqual(
    requests.map(({ resumeSessionId }) => resumeSessionId),
    [undefined, 'original', undefined],
  );
  assert.equal(f.store.getSession(chat, 'test')?.sessionId, 'fresh');
  assert.deepEqual(
    f.platform.sent
      .filter(({ replyTo }) => replyTo === 'refused')
      .map(({ text }) => text),
    ['Answer'],
  );
  assert.deepEqual(
    f.trace.recent
      .filter(({ name }) => name === 'session.reset')
      .map(({ attrs }) => attrs.reason),
    ['refusal'],
  );
});

for (const tool of ['send.message', 'schedule.create', undefined] as const) {
  test(`the gateway does not retry ${tool ? 'after ' + tool : 'authentication failures'}`, async (t) => {
    let attempts = 0;
    const code = tool ? 'overloaded' : 'authentication_failed';
    const f = await fixture(t, async function* (request) {
      attempts++;
      if (tool)
        await request.tools
          .find(({ name }) => name === tool)!
          .run(
            tool === 'send.message'
              ? { text: 'Already delivered' }
              : {
                  action: { kind: 'message', text: 'Reminder' },
                  trigger: { kind: 'once', at: Date.now() + 60_000 },
                },
          );
      yield {
        type: 'error',
        error: new AgentFailure(code, 'Failed', { retryAfterMs: 0 }),
      };
    });
    await f.platform.emit(inbound('blocked', 'Question'));
    await f.gateway.idle();
    const [task] = f.store.listChatTasks(chat);
    assert.equal(attempts, 1);
    assert.equal(task?.status, 'failed');
    assert.equal(f.store.getTaskExecution(task!.id)?.outcome.error?.code, code);
    assert.deepEqual(
      f.store
        .getTaskEvents(task!.id)
        .flatMap((event) =>
          event.kind === 'retry' ? [event.data.delayMs] : [],
        ),
      [null],
    );
    if (tool === 'send.message')
      assert.equal(
        f.platform.sent.filter(({ text }) => text === 'Already delivered')
          .length,
        1,
      );
    if (tool === 'schedule.create') {
      const [call] = f.store.taskToolCalls([task!.id]);
      assert.equal(call?.name, 'schedule.create');
      assert.equal(call?.status, 'ok');
    }
  });
}

test('/stop cancels a retry waiting in backoff', async (t) => {
  let attempts = 0;
  const f = await fixture(t, async function* () {
    attempts++;
    yield { type: 'error', error: new AgentFailure('overloaded', 'Busy') };
  });
  await f.platform.emit(inbound('retrying', 'Question'));
  await until(t, () =>
    f.trace.recent.some(
      ({ name, attrs }) => name === 'agent.retry' && attrs.delayMs === 3_000,
    ),
  );
  await f.platform.emit(inbound('stop-retry', '/stop'));
  await f.gateway.idle();
  assert.equal(attempts, 1);
  assert.equal(f.store.listChatTasks(chat)[0]?.status, 'cancelled');
  assert.ok(
    !f.platform.sent.some(({ text }) =>
      text.startsWith('The task could not be completed'),
    ),
  );
});

test('a task stops after three attempts across transient and fresh-session failures', async (t) => {
  const sessions: (string | undefined)[] = [];
  const f = await fixture(t, async function* (request) {
    sessions.push(request.resumeSessionId);
    yield {
      type: 'sessionId',
      sessionId: sessions.length === 3 ? 'fresh' : 'original',
    };
    const code = sessions.length === 2 ? 'invalid_request' : 'server_error';
    throw new AgentFailure(code, 'Agent failed', { retryAfterMs: 0 });
  });
  await f.platform.emit(inbound('attempt-limit', 'Question'));
  await f.gateway.idle();
  assert.deepEqual(sessions, [undefined, 'original', undefined]);
  assert.deepEqual(
    f.platform.sent.map(({ text }) => text),
    ['The task could not be completed: Error: Agent failed'],
  );
  const [task] = f.store.listChatTasks(chat);
  assert.equal(task?.status, 'failed');
  assert.deepEqual(
    f.store
      .getTaskEvents(task!.id)
      .flatMap((event) => (event.kind === 'retry' ? [event.data.delayMs] : [])),
    [0, 0, null],
  );
});

test(
  'a failed scheduled turn tells the chat why, and an SSH git URL is not a mention',
  { timeout: 5_000 },
  async (t) => {
    const replies = [
      'Cloned git@github.com:owner/repo.git for a@b.com',
      'Done, ping @someone',
    ];
    const f = await fixture(t, async function* (request) {
      const prompt = request.context.find(({ content }) =>
        content.startsWith('[Scheduled task]'),
      );
      if (prompt) {
        yield { type: 'text.final', text: replies.shift()! };
        return;
      }
      for (const delay of [200, 400])
        await request.tools
          .find(({ name }) => name === 'schedule.create')!
          .run({
            action: { kind: 'agent', prompt: 'Report' },
            trigger: { kind: 'once', at: Date.now() + delay },
          });
      yield { type: 'text.final', text: 'Scheduled' };
    });
    await f.platform.emit(inbound('schedule-twice', 'Schedule two reports'));
    await until(t, () =>
      f.platform.sent.some(({ text }) =>
        text.startsWith('The task could not be completed'),
      ),
    );
    await f.gateway.idle();
    assert.deepEqual(
      f.platform.sent.map(({ text }) => text),
      [
        'Scheduled',
        'Cloned git@github.com:owner/repo.git for a@b.com',
        'The task could not be completed: Error: Scheduled response contains an unapproved mention',
      ],
    );
    assert.equal(f.platform.sent.at(-1)?.parseTextMentions, false);
    const failed = f.store
      .listChatTasks(chat)
      .find(({ status }) => status === 'failed');
    assert.ok(failed);
    const error = f.store.getTaskExecution(failed.id)?.outcome.error;
    assert.equal(error?.stage, 'agent');
    assert.match(error?.detail ?? '', /unapproved mention\n {4}at /u);
  },
);

test(
  'a scheduled refusal retries without changing the main session',
  { timeout: 5_000 },
  async (t) => {
    const scheduled: AgentRequest[] = [];
    const f = await fixture(t, async function* (request) {
      if (
        request.context.some(
          ({ content }) => content === '[Scheduled task] Report',
        )
      ) {
        scheduled.push(request);
        if (scheduled.length === 1) {
          yield { type: 'sessionId', sessionId: 'scheduled-session' };
          throw new AgentFailure(
            'refusal',
            'The scheduled request was refused',
          );
        }
        yield { type: 'text.final', text: 'Scheduled report' };
        return;
      }
      yield { type: 'sessionId', sessionId: 'main-session' };
      await request.tools
        .find(({ name }) => name === 'schedule.create')!
        .run({
          action: { kind: 'agent', prompt: 'Report' },
          trigger: { kind: 'once', at: Date.now() + 250 },
        });
      yield { type: 'text.final', text: 'Scheduled' };
    });
    await f.platform.emit(inbound('schedule-retry', 'Schedule a report'));
    await until(t, () =>
      f.platform.sent.some(({ text }) => text === 'Scheduled report'),
    );
    await f.gateway.idle();
    assert.deepEqual(
      scheduled.map(({ resumeSessionId }) => resumeSessionId),
      [undefined, undefined],
    );
    assert.equal(f.store.getSession(chat, 'test')?.sessionId, 'main-session');
    assert.ok(!f.trace.recent.some(({ name }) => name === 'session.reset'));
    assert.deepEqual(
      f.platform.sent.map(({ text }) => text),
      ['Scheduled', 'Scheduled report'],
    );
  },
);

test('a refusal discards the final reply, cleans up progress, and resets the main session', async (t) => {
  const requests: AgentRequest[] = [];
  const deleted: string[] = [];
  const details = {
    category: 'reasoning_extraction',
    explanation: 'Claude declined to share private reasoning.',
    model: 'refusal-model',
    requestId: 'req_refusal',
  };
  const f = await fixture(t, async function* (request) {
    requests.push(request);
    yield {
      type: 'sessionId',
      sessionId: requests.length === 3 ? 'next' : 'current',
    };
    if (requests.length === 2) {
      await request.tools
        .find(({ name }) => name === 'send.progress')!
        .run({ text: 'Working' });
      await request.tools
        .find(({ name }) => name === 'send.message')!
        .run({ text: 'Already delivered' });
      yield { type: 'text.delta', text: 'Partial answer' };
      throw new AgentFailure('refusal', 'Claude refused the request', details);
    }
    yield { type: 'text.final', text: 'Answer' };
  });
  f.platform.platform.editMessage = async () => assert.fail('unexpected edit');
  f.platform.platform.deleteMessage = async ({ messageId }) => {
    deleted.push(messageId);
  };
  await f.platform.emit(inbound('initial', 'Start a session'));
  await f.gateway.idle();
  assert.equal(f.store.getSession(chat, 'test')?.sessionId, 'current');

  await f.platform.emit(inbound('refused', 'Refused question'));
  await f.gateway.idle();
  assert.equal(requests[1]?.resumeSessionId, 'current');
  assert.equal(f.store.getSession(chat, 'test'), undefined);
  assert.deepEqual(
    f.platform.sent
      .filter(({ replyTo }) => replyTo === 'refused')
      .map(({ text }) => text),
    [
      'Working',
      'Already delivered',
      'The task could not be completed: Error: Claude refused the request',
    ],
  );
  assert.deepEqual(deleted, ['bot-2']);
  const task = f.store
    .listChatTasks(chat)
    .find(({ sourceMessageId }) => sourceMessageId === 'refused')!;
  const record = await f.gateway.admin.task(task.id);
  assert.equal(record?.task.status, 'failed');
  assert.equal(record?.outcome?.kind, 'failed');
  assert.equal(record?.output, null);
  const refusal = record?.events.find(({ kind }) => kind === 'error')?.data as
    { detail?: string } | undefined;
  const { detail: refusalDetail, ...refusalData } = refusal ?? {};
  assert.deepEqual(refusalData, {
    ...details,
    code: 'refusal',
    message: 'Error: Claude refused the request',
    stage: 'agent',
  });
  assert.match(
    refusalDetail ?? '',
    /^Error: Claude refused the request \[code refusal\]\n {4}at /u,
  );
  assert.deepEqual(
    f.trace.recent.find(({ name }) => name === 'session.reset')?.attrs,
    {
      ...chat,
      reason: 'refusal',
      sessionScope: sessionScope(chat, 'test', 'first', 'current'),
      taskId: task.id,
    },
  );
  const failureTrace = f.trace.recent.find(
    ({ name }) => name === 'task.failed',
  );
  assert.equal(failureTrace?.attrs.category, details.category);
  assert.equal(failureTrace?.attrs.explanation, details.explanation);
  assert.equal(failureTrace?.attrs.requestId, details.requestId);
  assert.equal(failureTrace?.attrs.model, details.model);

  await f.platform.emit(inbound('next', 'Ask a new question'));
  await f.gateway.idle();
  assert.equal(requests[2]?.resumeSessionId, undefined);
  assert.equal(f.store.getSession(chat, 'test')?.sessionId, 'next');
});

test('assistant API errors record redacted details and drop the main session', async (t) => {
  const { gateway, platform, store } = await fixture(
    t,
    async function* (request) {
      yield { type: 'sessionId', sessionId: 'private-session' };
      if (request.context.some(({ content }) => content === 'Invalid question'))
        throw new AgentFailure(
          'invalid_request',
          'API Error: Invalid request.\nRejected private-session with secret=fixture-secret.',
          { requestId: 'req_invalid' },
        );
      yield { type: 'text.final', text: 'Answer' };
    },
  );
  await platform.emit(inbound('initial', 'Start a session'));
  await gateway.idle();
  const original = store.getSession(chat, 'test');
  assert.ok(original);
  await platform.emit(inbound('invalid', 'Invalid question'));
  await gateway.idle();

  const task = store
    .listChatTasks(chat)
    .find(({ sourceMessageId }) => sourceMessageId === 'invalid')!;
  const record = await gateway.admin.task(task.id);
  assert.equal(record?.task.status, 'failed');
  const invalid = record?.events.find(({ kind }) => kind === 'error')?.data as
    { detail?: string } | undefined;
  const { detail: invalidDetail, ...invalidData } = invalid ?? {};
  assert.deepEqual(invalidData, {
    code: 'invalid_request',
    message:
      'Error: API Error: Invalid request. Rejected [redacted session] with secret=[redacted]',
    requestId: 'req_invalid',
    stage: 'agent',
  });
  // The full error keeps the original line break and the stack.
  assert.match(
    invalidDetail ?? '',
    /^Error: API Error: Invalid request\.\nRejected \[redacted session\] with secret=\[redacted\] \[code invalid_request\]\n {4}at /u,
  );
  assert.equal(store.getSession(chat, 'test'), undefined);
});

test('stores trigger reasons for skipped messages, duplicates, deletions and commands without private raw data', async (t) => {
  const f = await fixture(t, async function* () {});
  const dm = inbound('normal', 'text');
  const group = { ...dm, chatKind: 'group' as const };
  for (const [message, owner, allowlisted, reason, triggered] of [
    [dm, true, false, 'dm-owner', true],
    [{ ...group, mentionsBot: true }, false, true, 'mention', true],
    [{ ...group, repliesToBot: true }, false, true, 'reply-to-bot', true],
    [{ ...group, mentionsBot: true }, false, false, 'not-allowlisted', false],
    [group, false, true, 'not-addressed', false],
    [
      { ...group, addressedToOther: true },
      true,
      true,
      'addressed-to-other',
      false,
    ],
    [
      { ...group, botMessage: true, mentionsBot: true },
      false,
      true,
      'mention',
      true,
    ],
  ] as const) {
    assert.deepEqual(decideTrigger(message, owner, allowlisted), {
      triggered,
      reason,
    });
    assert.equal(shouldTrigger(message, owner, allowlisted), triggered);
  }
  const raw = { text: 'standby', attachments: '界'.repeat(1000) };
  const skipped = inbound('skip', 'standby', {
    chatKind: 'group',
    userId: 'member',
    raw,
  });
  await f.platform.emit(skipped);
  await f.platform.emit(skipped);
  const saved = f.store.getMessage(chat, 'skip')!;
  assert.deepEqual(f.gateway.admin.messageRaw(chat, saved.seq), raw);
  assert.equal(
    f.gateway.admin.chat(chat)?.messages[0]?.trigger?.reason,
    'not-addressed',
  );
  await f.platform.emit({
    type: 'delete',
    chatId: chat.chatId,
    messageId: 'skip',
  });
  await f.platform.emit(
    inbound('private', '/setup pair fixture-code', {
      raw: { text: '/setup pair fixture-code' },
    }),
  );
  await f.gateway.idle();
  const command = f.store.getMessage(chat, 'private')!;
  assert.equal(command.text, '/setup [redacted]');
  assert.equal(f.gateway.admin.messageRaw(chat, command.seq), null);
  assert.deepEqual(
    f.gateway.admin
      .chat(chat)
      ?.messages.filter(({ direction }) => direction === 'inbound')
      .map(({ trigger }) => trigger?.reason),
    ['command', 'deleted'],
  );
  assert.deepEqual(
    f.trace.recent
      .filter(({ name }) => name === 'trigger.decided')
      .map(({ attrs }) => [attrs.reason, attrs.triggered]),
    [
      ['not-addressed', false],
      ['duplicate', false],
      ['deleted', false],
      ['command', true],
    ],
  );
  assert.equal(f.store.listChatTasks(chat).length, 0);
});

test(
  '/trigger always lets group messages trigger without a mention',
  { timeout: 10_000 },
  async (t) => {
    for (const [message, owner, allowlisted, reason, triggered] of [
      [inbound('a', 'Hi', { chatKind: 'group' }), false, true, 'always', true],
      [inbound('b', 'Hi', { chatKind: 'group' }), true, false, 'always', true],
      [
        inbound('c', 'Hi', { chatKind: 'group' }),
        false,
        false,
        'not-addressed',
        false,
      ],
      [
        inbound('d', 'Hi', { chatKind: 'group', botMessage: true }),
        false,
        true,
        'not-addressed',
        false,
      ],
      [
        inbound('e', 'Hi', { chatKind: 'group', addressedToOther: true }),
        false,
        true,
        'addressed-to-other',
        false,
      ],
    ] as const)
      assert.deepEqual(
        decideTrigger(message, owner, allowlisted, false, true),
        { triggered, reason },
      );

    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const requests: AgentRequest[] = [];
    const f = await fixture(
      t,
      async function* (request) {
        requests.push(request);
        if (requests.length === 1) {
          entered.resolve();
          await release.promise;
        }
        yield { type: 'text.final', text: `Answer ${requests.length}` };
      },
      true,
      { acceptsSupplements: true },
    );
    const group = { chatKind: 'group', userId: 'member' } as const;
    await f.platform.emit(
      inbound('dm-trigger', '/trigger always', { chatKind: 'dm' }),
    );
    await f.platform.emit(
      inbound('set', '/trigger always', { chatKind: 'group' }),
    );
    await f.platform.emit(
      inbound('allow', '/allowlist add', { chatKind: 'group' }),
    );
    f.store.setParallelLimit(chat, 1);
    await f.gateway.idle();
    assert.deepEqual(
      f.platform.sent.map(({ text, format }) =>
        format === 'markdown'
          ? renderMarkdown(text, new Map(), false).text
          : text,
      ),
      [
        'Trigger modes apply to group chats only.',
        'I now read every message in this group and reply when it helps. Use /trigger mention to reply only when mentioned.',
        'Chat allowlisted.',
      ],
    );
    assert.equal(f.store.getChat(chat)?.triggerMode, 'always');

    await f.platform.emit(inbound('first', 'First', group));
    await entered.promise;
    await f.platform.emit(inbound('second', 'Second', group));
    await f.platform.emit(inbound('third', 'Third', group));
    await f.platform.emit(
      inbound('bot', 'From a bot', { ...group, botMessage: true }),
    );
    release.resolve();
    await f.gateway.idle();
    // The bot message stays unaddressed context, so the first task reruns with it.
    assert.deepEqual(
      requests.map(({ context }) => context.at(-1)?.content),
      ['First', 'From a bot', 'Third'],
    );
    assert.ok(
      requests.every(({ context }) =>
        context.some(({ content }) => /sends you every message/.test(content)),
      ),
    );
    const tasks = f.store.listChatTasks(chat);
    assert.equal(tasks.length, 2);
    const queued = tasks.find(
      ({ sourceMessageId }) => sourceMessageId === 'second',
    );
    assert.deepEqual(
      f.store
        .getTaskExecution(queued!.id)
        ?.supplements.map(({ messageId, contextOnly }) => [
          messageId,
          contextOnly,
        ]),
      [['third', true]],
    );
    assert.deepEqual(
      f.gateway.admin
        .chat(chat)
        ?.messages.filter(({ direction }) => direction === 'inbound')
        .map(({ trigger }) => [trigger?.messageId, trigger?.reason]),
      [
        ['bot', 'not-addressed'],
        ['third', 'always'],
        ['second', 'always'],
        ['first', 'always'],
        ['allow', 'command'],
        ['set', 'command'],
        ['dm-trigger', 'command'],
      ],
    );

    await f.platform.emit(
      inbound('reset', '/trigger mention', { chatKind: 'group' }),
    );
    await f.platform.emit(inbound('quiet', 'Quiet', group));
    await f.gateway.idle();
    assert.equal(f.store.getChat(chat)?.triggerMode, null);
    assert.equal(f.store.listChatTasks(chat).length, 2);
  },
);

test(
  '/trigger off stores mentions and replies, preserves queued work, and can be switched back',
  { timeout: 5_000 },
  async (t) => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const inputs: (string | undefined)[] = [];
    const { gateway, platform, store } = await fixture(
      t,
      async function* (request) {
        const input = request.context.at(-1)?.content;
        inputs.push(input);
        if (input === 'First question') {
          entered.resolve();
          await release.promise;
        }
        yield { type: 'text.final', text: 'Answer' };
      },
    );
    const group = { chatKind: 'group' } as const;
    const member = { ...group, userId: 'member' };
    await platform.emit(inbound('limit', '/parallel 1', group));
    await platform.emit(inbound('allow-off', '/allowlist add', group));
    await platform.emit(inbound('enable-always', '/trigger always', group));
    await platform.emit(inbound('first', 'First question', member));
    try {
      await entered.promise;
      await platform.emit(inbound('queued', 'Queued question', member));
      assert.equal(
        store
          .listChatTasks(chat)
          .find(({ sourceMessageId }) => sourceMessageId === 'queued')?.status,
        'queued',
      );
      await platform.emit(inbound('trigger-menu', '/trigger', group));
      const menu = platform.sent.at(-1)!;
      assert.match(menu.text, /^Trigger: always\b/);
      assert.deepEqual(
        menu.buttons?.map(({ label }) => label),
        ['always', 'mention', 'off'],
      );
      await platform.emit({
        type: 'callback',
        callbackId: menu.buttons![2]!.id,
        chatId: menu.chatId,
        messageId: menu.messageId,
        userId: 'owner',
      });
      assert.equal(store.getChat(chat)?.triggerMode, 'off');
      assert.match(
        platform.feedback.at(-1)?.decisionText ?? '',
        /Group messages no longer start agent tasks/,
      );
      await platform.emit(inbound('off-menu', '/trigger', group));
      assert.match(platform.sent.at(-1)?.text ?? '', /^Trigger: off\b/);

      await platform.emit(
        inbound('blocked-mention', 'Mention while off', {
          ...member,
          mentionsBot: true,
        }),
      );
      await platform.emit(
        inbound('blocked-reply', 'Reply while off', {
          ...member,
          repliesToBot: true,
          replyTo: { id: menu.messageId },
        }),
      );
      assert.equal(
        store.getMessage(chat, 'blocked-mention')?.text,
        'Mention while off',
      );
      assert.equal(
        store.getMessage(chat, 'blocked-reply')?.text,
        'Reply while off',
      );
      for (const messageId of ['blocked-mention', 'blocked-reply']) {
        const decision = gateway.admin
          .chat(chat)
          ?.messages.find(
            ({ trigger }) => trigger?.messageId === messageId,
          )?.trigger;
        assert.equal(decision?.reason, 'off');
        assert.equal(decision?.triggered, false);
      }
      assert.equal(store.listChatTasks(chat).length, 2);
    } finally {
      release.resolve();
    }
    await gateway.idle();
    assert.deepEqual(inputs, ['First question', 'Queued question']);
    assert.deepEqual(
      store.listChatTasks(chat).map(({ status }) => status),
      ['sent', 'sent'],
    );

    await platform.emit(inbound('restore-mention', '/trigger mention', group));
    assert.equal(store.getChat(chat)?.triggerMode, null);
    await platform.emit(inbound('still-quiet', 'Unaddressed message', member));
    await platform.emit(
      inbound('mention', 'Mention after restoring', {
        ...member,
        mentionsBot: true,
      }),
    );
    await gateway.idle();
    assert.deepEqual(inputs, [
      'First question',
      'Queued question',
      'Mention after restoring',
    ]);
  },
);

test(
  'scheduled messages and agent tasks deliver with group triggering off',
  { timeout: 5_000 },
  async (t) => {
    let now = Date.now();
    const at = now + 60_000;
    t.mock.method(Date, 'now', () => now);
    t.mock.timers.enable({ apis: ['setInterval'] });
    const { gateway, path, platform, store, trace } = await fixture(
      t,
      async function* (request) {
        const message = request.context.findLast(
          ({ source }) => source === 'message',
        )?.content;
        const context = JSON.stringify(request.context);
        assert.match(context, /Global notes.*Agent birthday/u);
        assert.deepEqual(
          await request.tools
            .find(({ name }) => name === 'memory.view')!
            .run({ scope: 'global' }),
          {
            entries: [
              'Agent birthday (2026-12-02, msg global, chat fake-main/room)',
            ],
          },
        );
        const save = request.tools
          .find(({ name }) => name === 'memory.save')!
          .run({ scope: 'chat', text: 'Scheduled note' });
        if (message === '[Scheduled task] Send a foreign report') {
          await assert.rejects(save, { message: memorySourceRequired });
          assert.doesNotMatch(context, /Local group memory/u);
          yield { type: 'text.final', text: 'Scheduled foreign report' };
        } else {
          assert.equal(message, '[Scheduled task] Send a report');
          assert.deepEqual(await save, {
            path: 'memory/chat.md',
            changed: true,
          });
          assert.match(context, /Local group memory/u);
          yield { type: 'text.final', text: 'Scheduled report' };
        }
      },
      true,
      { locale: 'zh-TW' },
    );
    const group = { chatKind: 'group' } as const;
    await platform.emit(inbound('turn-off', '/trigger off', group));
    assert.match(
      platform.sent.at(-1)?.text ?? '',
      /群組訊息不再觸發代理程式任務/,
    );
    await platform.emit(inbound('show-off', '/trigger', group));
    assert.match(platform.sent.at(-1)?.text ?? '', /觸發：off/);
    const memory = join(
      dirname(path),
      'chats',
      adapterId,
      chat.chatId,
      'memory',
    );
    await mkdir(memory, { recursive: true });
    await writeFile(
      join(memory, 'chat.md'),
      '- Local group memory (2026-12-02, msg local)\n',
    );
    await mkdir(join(dirname(path), 'memory'));
    await writeFile(
      join(dirname(path), 'memory', 'global.md'),
      '- Agent birthday (2026-12-02, msg global, chat fake-main/room)\n',
    );
    const base: Omit<ScheduleRecord, 'id' | 'action'> = {
      ...chat,
      address: { chatId: chat.chatId },
      target: { chatId: chat.chatId },
      trigger: { kind: 'once', at },
      nextDueAt: at,
      status: 'active',
      timezone: 'UTC',
      missed: 'latest',
      createdBy: 'owner',
      deliveryApprovedBy: null,
      mentions: [],
    };
    assert.ok(
      store.createSchedule(
        {
          ...base,
          id: 'off-reminder',
          action: { kind: 'message', text: 'Scheduled reminder' },
        },
        Infinity,
      ),
    );
    assert.ok(
      store.createSchedule(
        {
          ...base,
          id: 'off-foreign-report',
          target: { chatId: 'recipient-dm' },
          deliveryApprovedBy: 'owner',
          action: { kind: 'agent', prompt: 'Send a foreign report' },
        },
        Infinity,
      ),
    );
    assert.ok(
      store.createSchedule(
        {
          ...base,
          id: 'off-report',
          action: { kind: 'agent', prompt: 'Send a report' },
        },
        Infinity,
      ),
    );
    // The config watcher's first reload also ticks the scheduler; let it
    // pass before the schedules are due, so only the ticks below fire them.
    await until(t, () =>
      trace.recent.some(({ name }) => name === 'config.reload'),
    );
    now = at;
    t.mock.timers.tick(1_000);
    // The scheduler runs two schedules at once, so the third waits for a
    // later tick. Tick once the first two have ended, so it runs alone.
    const fired = () =>
      trace.recent.filter(({ name }) => name === 'schedule.fire').length;
    const started = () =>
      ['off-reminder', 'off-foreign-report', 'off-report'].filter(
        (id) => store.getSchedule(id)?.nextDueAt === null,
      ).length;
    await until(t, () => {
      if (started() === 2 && fired() === 2) t.mock.timers.tick(1_000);
      return fired() === 3;
    });
    await gateway.idle();
    for (const expected of ['Scheduled reminder', 'Scheduled report'])
      assert.ok(
        platform.sent.some(({ text }) => text === expected),
        expected,
      );
    assert.ok(
      platform.sent.some(
        ({ chatId, text }) =>
          chatId === 'recipient-dm' && text === 'Scheduled foreign report',
      ),
    );
    assert.equal(store.getChat(chat)?.triggerMode, 'off');
    const tasks = store.listChatTasks(chat);
    assert.equal(tasks.length, 2);
    for (const task of tasks) {
      assert.equal(task.status, 'sent');
      assert.equal(store.triggerForTask(task)?.reason, 'scheduled');
    }
    assert.ok(
      store
        .memoryMessages(chat, 0, 50)
        .every(({ messageId }) => !messageId.startsWith('schedule:')),
    );
  },
);

test(
  'scheduled turns use memory as the schedule principal and get none after access is lost',
  { timeout: 5_000 },
  async (t) => {
    let now = Date.now();
    const at = now + 60_000;
    t.mock.method(Date, 'now', () => now);
    t.mock.timers.enable({ apis: ['setInterval'] });
    const prompts: string[] = [];
    const hold = Promise.withResolvers<void>();
    let holding = false;
    const { gateway, path, platform, store, trace } = await fixture(
      t,
      async function* (request) {
        const message = request.context.findLast(
          ({ source }) => source === 'message',
        )?.content;
        if (message === 'Hold the chat') {
          holding = true;
          await hold.promise;
          yield { type: 'text.final', text: 'NO_REPLY: released' };
          return;
        }
        if (!message?.startsWith('[Scheduled task] ')) return;
        prompts.push(message);
        const tool = (name: string) =>
          request.tools.find((tool) => tool.name === `memory.${name}`)!;
        const person = message.endsWith('alice') ? 'Alice' : 'Bob';
        await tool('save').run({
          scope: 'person',
          text: `${person} likes tea`,
        });
        await tool('save').run({
          scope: 'chat',
          text: `${person} scheduled a note`,
        });
        await assert.rejects(
          tool('view').run({ scope: 'person', userId: 'carol' }),
          /memory grant/,
        );
        yield { type: 'text.final', text: 'NO_REPLY: noted' };
      },
      true,
    );
    await platform.emit(
      inbound('allow', '/allowlist add', { chatKind: 'group' }),
    );
    const base: Omit<ScheduleRecord, 'id' | 'action' | 'createdBy'> = {
      ...chat,
      address: { chatId: chat.chatId },
      target: { chatId: chat.chatId },
      trigger: { kind: 'once', at },
      nextDueAt: at,
      status: 'active',
      timezone: 'UTC',
      missed: 'latest',
      deliveryApprovedBy: null,
      mentions: [],
    };
    assert.ok(
      store.createSchedule(
        {
          ...base,
          id: 'by-alice',
          createdBy: 'alice',
          action: { kind: 'agent', prompt: 'Note for alice' },
        },
        Infinity,
      ),
    );
    assert.ok(
      store.createSchedule(
        {
          ...base,
          id: 'edited-by-bob',
          createdBy: 'alice',
          operatorMutation: { editedBy: 'bob', editApprovedByOwner: true },
          action: { kind: 'agent', prompt: 'Note for bob' },
        },
        Infinity,
      ),
    );
    now = at;
    t.mock.timers.tick(1_000);
    await until(
      t,
      () =>
        trace.recent.filter(({ name }) => name === 'schedule.fire').length ===
        2,
    );
    await gateway.idle();
    assert.deepEqual(prompts.sort(), [
      '[Scheduled task] Note for alice',
      '[Scheduled task] Note for bob',
    ]);
    const memory = join(
      dirname(path),
      'chats',
      adapterId,
      chat.chatId,
      'memory',
    );
    assert.match(
      await readFile(join(memory, 'people', 'alice.md'), 'utf8'),
      /^- Alice likes tea \(/u,
    );
    assert.match(
      await readFile(join(memory, 'people', 'bob.md'), 'utf8'),
      /^- Bob likes tea \(/u,
    );
    const chatNotes = await readFile(join(memory, 'chat.md'), 'utf8');
    assert.match(chatNotes, /Alice scheduled a note/u);
    assert.match(chatNotes, /Bob scheduled a note/u);

    store.setAllowlisted(chat, false);
    assert.ok(
      store.createSchedule(
        {
          ...base,
          id: 'lost-access',
          createdBy: 'alice',
          trigger: { kind: 'once', at: at + 60_000 },
          nextDueAt: at + 60_000,
          action: { kind: 'agent', prompt: 'Late note for alice' },
        },
        Infinity,
      ),
    );
    now = at + 60_000;
    t.mock.timers.tick(1_000);
    await until(t, () => store.getSchedule('lost-access')?.status === 'done');
    await gateway.idle();
    assert.equal(prompts.length, 2);
    assert.equal(await readFile(join(memory, 'chat.md'), 'utf8'), chatNotes);

    // Access lost while the fired schedule waits behind another task.
    store.setAllowlisted(chat, true);
    await platform.emit(
      inbound('serial', '/parallel 1', { chatKind: 'group' }),
    );
    assert.equal(store.getChat(chat)?.parallelLimit, 1);
    await platform.emit(
      inbound('hold', 'Hold the chat', {
        chatKind: 'group',
        mentionsBot: true,
      }),
    );
    await until(t, () => holding);
    assert.ok(
      store.createSchedule(
        {
          ...base,
          id: 'queued',
          createdBy: 'alice',
          trigger: { kind: 'once', at: at + 120_000 },
          nextDueAt: at + 120_000,
          action: { kind: 'agent', prompt: 'Queued note for alice' },
        },
        Infinity,
      ),
    );
    now = at + 120_000;
    t.mock.timers.tick(1_000);
    await until(t, () =>
      store
        .listChatTasks(chat)
        .some(({ sourceMessageId }) =>
          sourceMessageId.startsWith('schedule:queued:'),
        ),
    );
    store.setAllowlisted(chat, false);
    hold.resolve();
    await until(t, () => store.getSchedule('queued')?.status === 'done');
    await gateway.idle();
    assert.equal(prompts.length, 2);
    assert.equal(await readFile(join(memory, 'chat.md'), 'utf8'), chatNotes);
  },
);

test(
  'an owner schedule has owner memory authority and a member schedule keeps the member authority',
  { timeout: 5_000 },
  async (t) => {
    let now = Date.now();
    const at = now + 60_000;
    t.mock.method(Date, 'now', () => now);
    t.mock.timers.enable({ apis: ['setInterval'] });
    const other = { chatId: 'other-room' };
    const handled: string[] = [];
    const { gateway, path, platform, store, trace } = await fixture(
      t,
      async function* (request) {
        const message = request.context.findLast(
          ({ source }) => source === 'message',
        )?.content;
        const call = (name: string, args: Record<string, unknown>) =>
          request.tools
            .find((tool) => tool.name === `memory.${name}`)!
            .run(args);
        if (message === 'Seed the other room') {
          await call('save', { scope: 'chat', text: 'Other room note' });
          handled.push('seed');
        } else if (message === '[Scheduled task] Owner notes') {
          await call('save', { scope: 'global', text: 'Agent likes tea' });
          assert.match(
            (
              (await call('view', { ...other, scope: 'chat' })) as {
                entries: string[];
              }
            ).entries[0]!,
            /^Other room note/u,
          );
          await call('save', {
            ...other,
            scope: 'chat',
            text: 'Owner schedule note',
          });
          handled.push('owner');
        } else if (message === '[Scheduled task] Member notes') {
          await assert.rejects(
            call('save', { scope: 'global', text: 'Agent likes coffee' }),
            /requires an owner source message/,
          );
          await assert.rejects(
            call('view', { ...other, scope: 'chat' }),
            /Only the owner/,
          );
          handled.push('member');
        }
        yield { type: 'text.final', text: 'NO_REPLY: noted' };
      },
      true,
    );
    await platform.emit(
      inbound('seed', 'Seed the other room', { chatId: other.chatId }),
    );
    await platform.emit(
      inbound('allow', '/allowlist add', { chatKind: 'group' }),
    );
    await gateway.idle();
    assert.deepEqual(handled, ['seed']);
    for (const [id, createdBy, prompt] of [
      ['owner-notes', 'owner', 'Owner notes'],
      ['member-notes', 'alice', 'Member notes'],
    ] as const)
      assert.ok(
        store.createSchedule(
          {
            ...chat,
            id,
            createdBy,
            address: { chatId: chat.chatId },
            target: { chatId: chat.chatId },
            trigger: { kind: 'once', at },
            nextDueAt: at,
            status: 'active',
            timezone: 'UTC',
            missed: 'latest',
            deliveryApprovedBy: null,
            mentions: [],
            action: { kind: 'agent', prompt },
          },
          Infinity,
        ),
      );
    now = at;
    t.mock.timers.tick(1_000);
    await until(
      t,
      () =>
        trace.recent.filter(({ name }) => name === 'schedule.fire').length ===
        2,
    );
    await gateway.idle();
    assert.deepEqual(handled.sort(), ['member', 'owner', 'seed']);
    const workspace = dirname(path);
    assert.equal(
      await readFile(join(workspace, 'memory', 'global.md'), 'utf8'),
      `- Agent likes tea (${new Date(at).toISOString().slice(0, 10)}, msg schedule:owner-notes:${at}, chat ${adapterId}/${chat.chatId})\n`,
    );
    assert.match(
      await readFile(
        join(workspace, 'chats', adapterId, other.chatId, 'memory', 'chat.md'),
        'utf8',
      ),
      /Owner schedule note \(\d{4}-\d{2}-\d{2}, msg schedule:owner-notes:\d+\)/u,
    );
  },
);

test(
  'guided chat setup logs a redacted unexpected error and keeps the generic reply',
  { timeout: 5_000 },
  async (t) => {
    const f = await fixture(t, async function* () {}, true, {
      plugins: [
        {
          name: 'failing-setup',
          agents: {
            broken: ({ id }) => ({
              id,
              kind: 'broken',
              loop: 'external',
              async *run() {},
            }),
          },
          setupSteps: [
            {
              id: 'check',
              title: 'Check the connector',
              run() {
                throw new Error('Connector broke with sk-fixture-secret');
              },
            },
          ],
        },
      ],
    });
    await f.platform.emit(
      inbound('setup', '/setup add agent broken --id demo-broken'),
    );
    await until(t, () =>
      f.platform.sent.some(({ text }) =>
        text.startsWith('Setup could not complete.'),
      ),
    );
    const { error, ...entry } =
      f.logs.find(({ event }) => event === 'setup.failed') ?? {};
    assert.deepEqual(entry, {
      level: 'error',
      event: 'setup.failed',
      adapterId,
      category: 'agent',
      kind: 'broken',
      step: 'check',
    });
    assert.match(
      error ?? '',
      /^Error: Connector broke with \[redacted\]\n\s+at /u,
    );
    assert.equal(error?.includes('sk-fixture-secret'), false);
    const span = f.trace.recent.find(
      ({ name, status }) => name === 'setup.step' && status === 'error',
    );
    assert.equal(span?.attrs.error, error);
  },
);

test('renders an old quoted file and downloads only attachments in the current chat', async (t) => {
  const requests: AgentRequest[] = [];
  const downloads: string[] = [];
  const f = await fixture(
    t,
    async function* (request) {
      requests.push(request);
      const tool = request.tools.find(({ name }) => name === 'attachment.get');
      assert.ok(tool);
      const { items } = (await tool.run({
        items: [
          { messageId: 'original', index: 0 },
          { messageId: 'other-chat-file', index: 0 },
          { messageId: 'never-seen', index: 0 },
        ],
      })) as {
        items: {
          error?: string;
          index: number;
          messageId: string;
          mime?: string;
          path?: string;
          size?: number;
        }[];
      };
      const [saved, foreign, embedded] = items;
      assert.ok(saved?.path && embedded?.path);
      assert.equal(saved.messageId, 'original');
      assert.equal(saved.mime, 'application/pdf');
      assert.equal(saved.size, 3);
      assert.ok(saved.path.startsWith(request.workdir + '/'));
      assert.equal(await readFile(saved.path, 'utf8'), 'PDF');
      assert.deepEqual(foreign, {
        messageId: 'other-chat-file',
        index: 0,
        error: 'Attachment not found in this conversation',
      });
      assert.equal(embedded.messageId, 'never-seen');
      assert.equal(await readFile(embedded.path, 'utf8'), 'PDF');
      await assert.rejects(
        tool.run({
          items: [
            { messageId: 'other-chat-file', index: 0 },
            { messageId: 'original', index: 3 },
          ],
        }),
        {
          message:
            'Attachment 0 of message other-chat-file: Attachment not found in this conversation\n' +
            'Attachment 3 of message original: Attachment not found in this conversation',
        },
      );
      yield { type: 'text.final', text: 'pong' };
    },
    true,
    {
      context: { recentMessages: 1, summary: { enabled: false } },
      downloadAttachment: async ({ fileId }) => {
        assert.ok(fileId);
        downloads.push(fileId);
        return { bytes: Buffer.from('PDF'), mime: 'application/pdf' };
      },
    },
  );
  const file = {
    index: 0,
    kind: 'file',
    fileId: 'remote-original',
    name: 'record.pdf',
    mime: 'application/pdf',
    size: 3,
  } as const;
  await f.platform.emit(
    inbound('other-chat-file', '', {
      chatId: 'another-room',
      userId: 'member',
      attachments: [file],
    }),
  );
  await f.platform.emit(
    inbound('original', '', {
      userId: 'member',
      userDisplay: 'Ada',
      at: 1,
      attachments: [file],
    }),
  );
  await f.platform.emit(
    inbound('snapshot', 'Old reply', {
      userId: 'member',
      replyTo: {
        id: 'never-seen',
        text: '',
        attachments: [{ ...file, fileId: 'remote-snapshot' }],
      },
    }),
  );
  await f.platform.emit(
    inbound('latest', 'What does this say?', {
      at: 2,
      userDisplay: 'Owner',
      replyTo: { id: 'original', quote: 'part' },
    }),
  );
  await f.gateway.idle();
  const context = requests[0]?.context
    .filter((block) => block.source === 'message')
    .map(renderContextLine);
  assert.equal(context?.length, 1);
  const expectedReply = {
    id: 'original',
    text: '[file]',
    sender: { id: 'member', name: 'Ada' },
    attachments: [
      {
        index: 0,
        kind: 'file',
        name: 'record.pdf',
        mime: 'application/pdf',
        size: 3,
      },
    ],
    quote: 'part',
  };
  assert.deepEqual(JSON.parse(context![0]!), {
    source: 'message',
    trust: 'owner',
    content: 'What does this say?',
    id: 'latest',
    at: 2,
    sender: { id: 'owner', name: 'Owner' },
    replyTo: { ...expectedReply, replyChain: [expectedReply] },
    attachments: [],
  });
  assert.deepEqual(downloads, ['remote-original', 'remote-snapshot']);
  assert.equal(f.store.getMessage(chat, 'original')?.text, '[file]');
  const task = f.store
    .listChatTasks(chat)
    .find(({ sourceMessageId }) => sourceMessageId === 'latest');
  assert.ok(task);
  assert.deepEqual(
    f.store.taskToolCalls([task.id]).map(({ name, status }) => [name, status]),
    [
      ['attachment.get', 'ok'],
      ['attachment.get', 'error'],
    ],
  );
});

test(
  'LINE stickers use cached descriptions for later messages and replies',
  { timeout: 10_000 },
  async (t) => {
    if (spawnSync('ffmpeg', ['-version']).status !== 0) {
      t.skip('ffmpeg is unavailable on PATH');
      return;
    }
    const png = execFileSync('ffmpeg', [
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=red:s=80x40',
      '-frames:v',
      '1',
      '-threads',
      '1',
      '-c:v',
      'png',
      '-f',
      'image2pipe',
      'pipe:1',
    ]);
    const downloads: string[] = [];
    let available = true;
    const api = new LineApi(async (input) => {
      const path = new URL(String(input)).pathname;
      downloads.push(path);
      return path.includes('/12/') || (!available && path.includes('/11/'))
        ? new Response(null, { status: 503 })
        : new Response(new Uint8Array(png), {
            headers: { 'Content-Type': 'image/png' },
          });
    }, 'fixture');
    const requests: AgentRequest[] = [];
    const description = 'A happy red character waves.';
    const f = await fixture(
      t,
      async function* (request) {
        if (request.purpose === 'sticker-index') {
          assert.equal(request.model, 'sticker-model');
          assert.equal(request.thinking, 'low');
          assert.deepEqual(request.tools, []);
          assert.equal(request.images?.[0]?.mime, 'image/png');
          assert.match(request.context[0]!.content, /do not transcribe/);
          assert.doesNotMatch(
            JSON.stringify(request.context),
            /happy|legacy|owner/,
          );
          yield { type: 'model', model: 'resolved-sticker-model' };
          yield { type: 'text.final', text: description };
          return;
        }
        requests.push(request);
        const current = request.context.findLast(
          ({ message }) => message,
        )?.message;
        if (current?.id === 'quote' || current?.id === 'quote-cached') {
          const tool = request.tools.find(
            ({ name }) => name === 'attachment.get',
          );
          assert.ok(tool);
          const saved = await getAttachment(tool, current.replyTo?.id, 0);
          assert.equal(saved.mime, 'image/png');
          assert.deepEqual(await readFile(saved.path), png);
        }
        yield { type: 'text.final', text: 'Sticker received' };
      },
      true,
      {
        context: { recentMessages: 1, summary: { enabled: false } },
        downloadAttachment: api.downloadAttachment.bind(api),
        imageLimits: { maxBytes: 1024, maxEdge: 40, sourceMaxBytes: 1024 },
        platformKind: 'line',
        stickers: { model: 'sticker-model' },
        thinkingLevels: async () => ['low', 'high'],
      },
    );
    useLineStickers(f.platform.platform);
    async function emitLine(message: Record<string, unknown>) {
      const mapped = mapEvent(
        {
          type: 'message',
          source: { type: 'user', userId: 'owner' },
          message,
        },
        { emit: f.platform.emit },
      );
      assert.ok(mapped);
      await f.platform.emit({ ...mapped.inbound, chatId: chat.chatId });
      await f.gateway.idle();
    }
    await emitLine({
      type: 'sticker',
      id: 'available',
      stickerId: '11',
      stickerResourceType: 'ANIMATION',
      keywords: ['happy'],
    });
    await until(t, () => Boolean(f.store.getStickerDescription('line', '11')));
    assert.deepEqual(f.store.getStickerDescription('line', '11'), {
      platformKind: 'line',
      stickerId: '11',
      description,
      keywords: ['happy'],
      emoji: undefined,
      model: 'resolved-sticker-model',
      createdAt: f.store.getStickerDescription('line', '11')!.createdAt,
    });
    available = false;
    await emitLine({ type: 'sticker', id: 'again', stickerId: '11' });
    assert.equal(requests[1]?.images, undefined);
    const cached = requests[1]?.context.find(
      ({ message }) => message?.id === 'again',
    );
    assert.equal(cached?.message?.attachments[0]?.description, description);
    assert.deepEqual(cached?.message?.attachments[0]?.keywords, ['happy']);
    assert.equal(downloads.length, 2);
    const againTask = f.store
      .listChatTasks({ ...chat, adapterId: f.adapterId })
      .find(({ sourceMessageId }) => sourceMessageId === 'again');
    assert.ok(againTask);
    const execution = await f.gateway.admin.task(againTask.id);
    assert.equal(
      execution?.input?.[0]?.message?.attachments[0]?.description,
      description,
    );

    available = true;
    await emitLine({
      type: 'text',
      id: 'quote-cached',
      text: 'Describe this sticker in detail',
      quotedMessageId: 'available',
    });
    assert.equal(requests[2]?.images, undefined);
    const quoted = requests[2]?.context.find(
      ({ message }) => message?.id === 'quote-cached',
    );
    assert.equal(
      quoted?.message?.replyTo?.attachments[0]?.description,
      description,
    );
    await emitLine({
      type: 'sticker',
      id: 'unavailable',
      stickerId: '12',
      keywords: ['sparkle'],
    });
    await f.platform.emit(
      inbound('legacy', '[sticker]', {
        userId: 'member',
        attachments: [
          { kind: 'sticker', index: 0, stickerId: '13', keywords: ['hello'] },
        ],
      }),
    );
    await emitLine({
      type: 'text',
      id: 'quote',
      text: 'What is this?',
      quotedMessageId: 'legacy',
    });

    assert.deepEqual(
      f.platform.sent.map(({ text }) => text),
      Array(5).fill('Sticker received'),
    );
    for (const [index, messageId] of [
      [0, 'available'],
      [4, 'legacy'],
    ] as const) {
      const images = requests[index]?.images;
      assert.equal(images?.length, 1);
      assert.equal(images[0]?.mime, 'image/png');
      assert.deepEqual(images[0]?.source, { messageId, index: 0 });
      const resized = Buffer.from(images[0]!.data, 'base64');
      assert.equal(resized.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
      assert.equal(resized.readUInt32BE(16), 40);
      assert.equal(resized.readUInt32BE(20), 20);
    }
    assert.equal(requests[3]?.images?.length ?? 0, 0);
    const fallback = requests[3]?.context.find(
      ({ message }) => message?.id === 'unavailable',
    );
    assert.equal(fallback?.content, '[sticker]');
    assert.deepEqual(fallback.message?.attachments[0]?.keywords, ['sparkle']);
    assert.ok(f.logs.some(({ event }) => event === 'media.prepare_failed'));
    await until(t, () => Boolean(f.store.getStickerDescription('line', '13')));
    assert.deepEqual(
      downloads.toSorted(),
      [11, 11, 11, 12, 12, 13, 13, 13].map(
        (id) => `/stickershop/v1/sticker/${id}/android/sticker.png`,
      ),
    );
    await f.platform.emit(inbound('cache-count', '/sticker'));
    assert.match(f.platform.sent.at(-1)!.text, /Cached single stickers · 2/);
  },
);

test(
  'single-sticker jobs wait for the task, deduplicate across chats and back off for ten minutes',
  { timeout: 10_000 },
  async (t) => {
    if (spawnSync('ffmpeg', ['-version']).status !== 0) {
      t.skip('ffmpeg is unavailable');
      return;
    }
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const finishTask = Promise.withResolvers<void>();
    const failDescription = Promise.withResolvers<void>();
    const requests: AgentRequest[] = [];
    let descriptions = 0;
    const f = await fixture(
      t,
      async function* (request) {
        if (request.purpose === 'sticker-index') {
          if (++descriptions === 1) {
            await failDescription.promise;
            throw new Error('Temporary description failure');
          }
          yield { type: 'text.final', text: 'A smiling sticker.' };
          return;
        }
        requests.push(request);
        if (requests.length === 1) await finishTask.promise;
        yield { type: 'text.final', text: 'Done' };
      },
      true,
      {
        context: { recentMessages: 1, summary: { enabled: false } },
        downloadAttachment: async () => ({
          bytes: staticStickerPng,
          mime: 'image/png',
        }),
        imageLimits: { maxBytes: 1024, maxEdge: 64 },
        platformKind: 'line',
      },
    );
    useLineStickers(f.platform.platform);
    t.after(() => {
      finishTask.resolve();
      failDescription.resolve();
    });
    const send = (messageId: string, chatId = chat.chatId) =>
      f.platform.emit(
        inbound(messageId, '', {
          chatId,
          attachments: [{ kind: 'sticker', index: 0, stickerId: '123' }],
        }),
      );
    await send('first');
    await until(t, () => requests.length === 1);
    assert.equal(requests[0]?.images?.length, 1);
    assert.equal(descriptions, 0);
    assert.equal(f.platform.sent.length, 0);
    finishTask.resolve();
    await until(t, () => descriptions === 1);
    assert.equal(f.platform.sent.length, 1);
    await send('concurrent', 'another-chat');
    await f.gateway.idle();
    assert.equal(requests[1]?.images?.length, 1);
    assert.equal(descriptions, 1);
    failDescription.resolve();
    await until(t, () =>
      f.logs.some(({ event }) => event === 'sticker.index_failed'),
    );
    assert.equal(f.store.countStickerDescriptions(), 0);

    t.mock.timers.tick(10 * 60_000 - 1);
    await send('during-backoff');
    await f.gateway.idle();
    assert.equal(requests[2]?.images?.length, 1);
    await setImmediate();
    assert.equal(descriptions, 1);
    t.mock.timers.tick(1);
    await send('after-backoff');
    await until(t, () => f.store.countStickerDescriptions() === 1);
    assert.equal(requests[3]?.images?.length, 1);
    assert.equal(descriptions, 2);
  },
);

test(
  'Telegram uses the set description by unique ID and lets blocked sets fall back to images',
  { timeout: 10_000 },
  async (t) => {
    if (spawnSync('ffmpeg', ['-version']).status !== 0) {
      t.skip('ffmpeg is unavailable');
      return;
    }
    const requests: AgentRequest[] = [];
    const downloads: string[] = [];
    const f = await fixture(
      t,
      async function* (request) {
        if (request.purpose === 'sticker-index') {
          assert.match(request.context[0]!.content, /^Describe this sticker/);
          yield { type: 'text.final', text: 'A smiling dog jumps.' };
          return;
        }
        requests.push(request);
        yield { type: 'text.final', text: 'Done' };
      },
      true,
      {
        context: { recentMessages: 1, summary: { enabled: false } },
        downloadAttachment: async (attachment) => {
          downloads.push(attachment.fileId!);
          return { bytes: staticStickerPng, mime: 'image/png' };
        },
        imageLimits: { maxBytes: 1024, maxEdge: 64 },
        platformKind: 'telegram',
      },
    );
    useTelegramStickers(f.platform.platform);
    f.store.saveStickerSet('sticker_set', 'different-bot', chat, [
      {
        description: 'A cat waves.',
        emoji: '🐈',
        fileId: 'old-file',
        format: 'static',
        uniqueId: 'stable-sticker-id',
      },
    ]);
    const attachments = telegramAttachments({
      sticker: {
        file_id: 'new-file',
        file_unique_id: 'stable-sticker-id',
        set_name: 'Sticker_Set',
      },
    });
    await f.platform.emit(inbound('indexed', '', { attachments }));
    await f.gateway.idle();
    assert.equal(requests[0]?.images, undefined);
    assert.equal(downloads.length, 0);
    const indexed = requests[0]?.context.find(
      ({ message }) => message?.id === 'indexed',
    );
    assert.equal(indexed?.message?.attachments[0]?.description, 'A cat waves.');
    assert.equal(indexed?.message?.attachments[0]?.emoji, '🐈');

    await f.platform.emit(
      inbound('old', '', {
        chatKind: 'group',
        userId: 'member',
        attachments: attachments.map((attachment) => ({
          ...attachment,
          stickerId: undefined,
        })),
      }),
    );
    await f.platform.emit(
      inbound('reply', 'What does it look like?', {
        replyTo: { id: 'old', attachments },
      }),
    );
    await f.gateway.idle();
    assert.equal(requests[1]?.images, undefined);
    const reply = requests[1]?.context.find(
      ({ message }) => message?.id === 'reply',
    );
    assert.equal(
      reply?.message?.replyTo?.attachments[0]?.description,
      'A cat waves.',
    );
    assert.equal(downloads.length, 0);

    f.store.setStickerSetBlocked('sticker_set', true);
    await f.platform.emit(inbound('blocked', '', { attachments }));
    await f.gateway.idle();
    assert.equal(requests[2]?.images?.length, 1);
    const blocked = requests[2]?.context.find(
      ({ message }) => message?.id === 'blocked',
    );
    assert.equal(blocked?.message?.attachments[0]?.description, undefined);
    assert.deepEqual(downloads, ['new-file']);
    assert.equal(f.store.countStickerDescriptions(), 0);

    f.platform.platform.getStickerSet = async () => {
      throw new Error('Sticker set unavailable');
    };
    const fallback = telegramAttachments({
      sticker: {
        file_id: 'fallback-file',
        file_unique_id: 'fallback-id',
        set_name: 'Unavailable_Set',
      },
    });
    await f.platform.emit(
      inbound('missing-set', '', { attachments: fallback }),
    );
    await f.gateway.idle();
    assert.equal(requests[3]?.images?.length, 1);
    await until(t, () =>
      Boolean(f.store.getStickerDescription('telegram', 'fallback-id')),
    );
    await f.platform.emit(
      inbound('missing-set-again', '', { attachments: fallback }),
    );
    await f.gateway.idle();
    assert.equal(requests[4]?.images, undefined);
    const cached = requests[4]?.context.find(
      ({ message }) => message?.id === 'missing-set-again',
    );
    assert.equal(
      cached?.message?.attachments[0]?.description,
      'A smiling dog jumps.',
    );
    assert.deepEqual(downloads, ['new-file', 'fallback-file', 'fallback-file']);
  },
);

test('offers the first four album images once and removes explicitly downloaded images', async (t) => {
  if (spawnSync('ffmpeg', ['-version']).status !== 0) {
    t.skip('ffmpeg is unavailable on PATH');
    return;
  }
  const photo = execFileSync('ffmpeg', [
    '-loglevel',
    'error',
    '-f',
    'lavfi',
    '-i',
    'color=red:s=80x40',
    '-frames:v',
    '1',
    '-threads',
    '1',
    '-c:v',
    'png',
    '-f',
    'image2pipe',
    'pipe:1',
  ]);
  const requests: AgentRequest[] = [];
  const downloads: string[] = [];
  let explicitPath: string | undefined;
  const f = await fixture(
    t,
    async function* (request) {
      requests.push(request);
      if (!request.resumeSessionId) {
        const tool = request.tools.find(
          ({ name }) => name === 'attachment.get',
        );
        assert.ok(tool);
        const saved = await getAttachment(tool, 'album-0', 5);
        assert.deepEqual(await readFile(saved.path), photo);
        explicitPath = saved.path;
      }
      yield { type: 'sessionId', sessionId: 'visual-session' };
      yield { type: 'text.final', text: 'pong' };
    },
    true,
    {
      imageLimits: { maxEdge: 16, maxBytes: 2_000 },
      downloadAttachment: async ({ fileId }) => {
        assert.ok(fileId);
        downloads.push(fileId);
        return { bytes: photo, mime: 'image/png' };
      },
    },
  );
  for (let i = 0; i < 6; i++) {
    await f.platform.emit(
      inbound(`album-${i}`, '', {
        albumId: 'photos',
        attachments: [{ index: 0, kind: 'image', fileId: `photo-${i}` }],
      }),
    );
  }
  await f.gateway.idle();
  assert.equal(requests.length, 1);
  assert.deepEqual(
    requests[0]?.images?.map(({ source }) => source?.index),
    [0, 1, 2, 3],
  );
  assert.deepEqual(
    requests[0]?.context.at(-1)?.message?.attachments.map(({ index }) => index),
    [0, 1, 2, 3, 4, 5],
  );
  assert.ok(
    requests[0]?.images?.every(
      ({ data }) => Buffer.from(data, 'base64').length < 2_000,
    ),
  );
  assert.ok(explicitPath);
  await assert.rejects(readFile(explicitPath), { code: 'ENOENT' });
  assert.ok(
    f.trace.recent.some(
      ({ name, durationMs }) => name === 'media.prepare' && durationMs > 0,
    ),
  );
  await f.platform.emit(
    inbound('next', 'Read the album', { replyTo: { id: 'album-0' } }),
  );
  await f.gateway.idle();
  assert.equal(requests.length, 2);
  assert.equal(requests[1]?.resumeSessionId, 'visual-session');
  assert.equal(requests[1]?.images, undefined);
  assert.deepEqual(downloads, [
    'photo-0',
    'photo-1',
    'photo-2',
    'photo-3',
    'photo-5',
  ]);

  await f.platform.emit(
    inbound('fresh', '', {
      attachments: [{ index: 0, kind: 'image', fileId: 'fresh-photo' }],
    }),
  );
  await f.gateway.idle();
  assert.equal(requests[2]?.resumeSessionId, 'visual-session');
  assert.deepEqual(
    requests[2]?.images?.map(({ source }) => source),
    [{ messageId: 'fresh', index: 0 }],
  );
});

test('send tools require advertised capabilities and keep files and reactions in the current conversation', async (t) => {
  const offered: string[][] = [];
  let uploads = 0;
  const f = await fixture(
    t,
    async function* (request) {
      offered.push(
        request.tools
          .map(({ name }) => name)
          .filter((name) => name.startsWith('send.')),
      );
      if (offered.length === 1) {
        yield { type: 'text.final', text: 'no media' };
        return;
      }
      const file = request.tools.find(({ name }) => name === 'send.file');
      const reaction = request.tools.find(
        ({ name }) => name === 'send.reaction',
      );
      assert.ok(file && reaction);
      const path = join(request.workdir, 'note.txt');
      await writeFile(path, 'report');
      await writeFile(join(request.workdir, 'large.txt'), Buffer.alloc(17));
      await symlink('/dev/null', join(request.workdir, 'outside'));
      await assert.rejects(
        file.run({ items: [{ path: 'outside' }] }),
        /accessible chat workspace/,
      );
      await assert.rejects(
        file.run({ items: [{ path: 'https://example.test/file' }] }),
        /accessible chat workspace/,
      );
      await assert.rejects(
        file.run({ items: [{ path: 'large.txt' }] }),
        /size limit/,
      );
      await assert.rejects(
        file.run({
          items: [{ path, attachment: { messageId: 'source', index: 0 } }],
        }),
        /Invalid tool arguments/,
      );
      await assert.rejects(file.run({ path }), /Invalid tool arguments/);
      await assert.rejects(
        file.run({
          items: [{ attachment: { messageId: 'foreign', index: 0 } }],
        }),
        /not found in this conversation/,
      );
      await assert.rejects(
        reaction.run({ emoji: '👍', messageId: 'foreign' }),
        /unavailable in this conversation/,
      );
      assert.deepEqual(
        await reaction.run({ emoji: '👍' }, undefined, 'reaction'),
        { messageId: 'source' },
      );
      assert.deepEqual(
        await file.run(
          {
            items: [
              { path },
              { attachment: { messageId: 'foreign', index: 0 } },
              { attachment: { messageId: 'source', index: 0 } },
            ],
          },
          undefined,
          'batch',
        ),
        {
          items: [
            { messageId: 'upload-1', messageIds: ['upload-1'] },
            { error: 'Attachment not found in this conversation' },
            { messageId: 'upload-2', messageIds: ['upload-2'] },
          ],
        },
      );
      yield { type: 'text.final', text: 'Here is the report.' };
    },
    true,
    {
      downloadAttachment: async ({ fileId }, _signal, limit) => {
        assert.equal(fileId, 'attachment-in-this-topic');
        assert.equal(limit, 16);
        return { bytes: Buffer.from('report'), mime: 'text/plain' };
      },
    },
  );
  const platform = f.platform.platform;
  platform.sendFile = async ({ chatId, threadId, replyTo, file }) => {
    assert.deepEqual(
      { chatId, threadId, replyTo },
      { chatId: chat.chatId, threadId: '17', replyTo: 'source' },
    );
    assert.equal(file.name, 'note.txt');
    assert.equal(Buffer.from(file.bytes).toString(), 'report');
    return { messageId: 'upload-' + ++uploads };
  };
  platform.sendReaction = async ({ chatId, threadId, messageId, emoji }) => {
    assert.deepEqual(
      { chatId, threadId, messageId, emoji },
      { chatId: chat.chatId, threadId: '17', messageId: 'source', emoji: '👍' },
    );
  };
  await f.platform.emit(inbound('capabilities', 'Which tools are offered?'));
  await f.gateway.idle();
  assert.deepEqual(offered, [['send.message']]);
  platform.capabilities.files = { maxBytes: 16 };
  platform.capabilities.reactions = true;
  const attachment = {
    index: 0,
    kind: 'file',
    name: 'note.txt',
    size: 6,
  } as const;
  await f.platform.emit(
    inbound('foreign', '', {
      userId: 'other',
      chatId: 'elsewhere',
      attachments: [{ ...attachment, fileId: 'foreign-file' }],
    }),
  );
  await f.platform.emit(
    inbound('source', 'Send this report', {
      threadId: '17',
      attachments: [{ ...attachment, fileId: 'attachment-in-this-topic' }],
    }),
  );
  await f.gateway.idle();
  assert.deepEqual(offered[1], ['send.message', 'send.reaction', 'send.file']);
  const thread = { ...chat, chatId: chat.chatId + '_17' };
  const task = f.store.listChatTasks(thread)[0]!;
  assert.equal(task.status, 'sent');
  const calls = f.store.taskToolCalls([task.id]);
  assert.equal(calls.length, 9);
  const result = (callId: string) => {
    const call = calls.find((call) => call.callId === callId);
    assert.equal(call?.status, 'ok');
    return JSON.parse(call.result!) as Record<string, unknown>;
  };
  assert.equal(result('reaction').messageId, 'source');
  assert.deepEqual(
    (result('batch').items as { messageId?: string }[]).map(
      ({ messageId }) => messageId,
    ),
    ['upload-1', undefined, 'upload-2'],
  );
  assert.deepEqual(
    f.store
      .getTaskExecution(task.id)
      ?.outcome.delivery?.parts.map(({ messageId }) => messageId),
    ['source', 'upload-1', 'upload-2', 'bot-2'],
  );
  assert.equal(f.store.getMessage(thread, 'upload-1')?.replyTo, 'source');
  assert.equal(f.platform.sent.at(-1)?.text, 'Here is the report.');
});

test('batch tools bound parallel work, trace item causes, and flag deliveries that may have gone through', async (t) => {
  let active = 0;
  let peak = 0;
  const downloads: string[] = [];
  const results: Record<string, unknown> = {};
  const f = await fixture(
    t,
    async function* (request) {
      const get = request.tools.find(({ name }) => name === 'attachment.get')!;
      const file = request.tools.find(({ name }) => name === 'send.file')!;
      const items = [0, 1, 2, 3, 4, 5].map((index) => ({
        messageId: 'source',
        index,
      }));
      results.get = await get.run({ items });
      results.getPeak = peak;
      peak = 0;
      downloads.length = 0;
      results.file = await file.run({
        items: [0, 1, 2].map((index) => ({
          attachment: { messageId: 'source', index },
        })),
      });
      results.filePeak = peak;
      yield { type: 'text.final', text: 'NO_REPLY: done' };
    },
    true,
    {
      downloadAttachment: async ({ fileId }) => {
        downloads.push(fileId!);
        peak = Math.max(peak, ++active);
        await new Promise((resolve) => setTimeout(resolve, 20));
        active--;
        if (fileId === 'file-1')
          throw new Error(
            'EACCES: permission denied https://files.example.test/a?token=private-query',
          );
        return { bytes: Buffer.from(fileId!), mime: 'text/plain' };
      },
    },
  );
  const { platform } = f.platform;
  platform.capabilities.files = { maxBytes: 64 };
  platform.sendFile = async ({ file }) => {
    if (Buffer.from(file.bytes).toString() === 'file-2')
      // A non-retryable adapter error may hide a delivery that went through.
      throw new Error('socket hang up');
    // The next item is prepared while this one is delivered.
    await new Promise((resolve) => setTimeout(resolve, 30));
    return { messageId: 'sent-' + Buffer.from(file.bytes).toString() };
  };
  await f.platform.emit(
    inbound('source', 'Fetch and resend these', {
      attachments: [0, 1, 2, 3, 4, 5].map((index) => ({
        index,
        kind: 'file',
        name: `note-${index}.txt`,
        size: 6,
        fileId: `file-${index}`,
      })),
    }),
  );
  await f.gateway.idle();
  await f.trace.flush();
  const got = results.get as { items: { error?: string }[] };
  assert.deepEqual(
    got.items.map(({ error }) => error),
    [
      undefined,
      // The model sees the cause with secrets redacted, but not the stack.
      'Attachment download failed — caused by: EACCES: permission denied https://files.example.test/a?token=[redacted]',
      undefined,
      undefined,
      undefined,
      undefined,
    ],
  );
  // Downloads run in parallel, but never more than three at once.
  assert.equal(results.getPeak, 3);
  assert.deepEqual(results.file, {
    items: [
      { messageId: 'sent-file-0', messageIds: ['sent-file-0'] },
      {
        error:
          'Could not prepare this item — caused by: EACCES: permission denied https://files.example.test/a?token=[redacted]',
      },
      {
        error:
          'Delivery status unknown; check the chat before resending — caused by: socket hang up',
      },
    ],
  });
  // Preparation runs one item ahead of delivery, not all items at once.
  assert.equal(results.filePeak, 1);
  const [task] = f.store.listChatTasks(chat);
  const spans = f.store
    .taskTrace(task!.id)
    .filter(({ name }) => name === 'tool.item_failed');
  // The trace keeps the full error with its stack; its first line names the cause.
  for (const { attrs } of spans) assert.match(String(attrs.error), /\n\s+at /u);
  const failures = spans.map(({ attrs, status }) => ({
    status,
    tool: attrs.tool,
    item: attrs.item,
    error: String(attrs.error).split('\n')[0],
  }));
  assert.deepEqual(failures, [
    {
      status: 'error',
      tool: 'attachment.get',
      item: 1,
      error: 'Error: EACCES: permission denied https://files.example.test/a',
    },
    {
      status: 'error',
      tool: 'send.file',
      item: 1,
      error: 'Error: EACCES: permission denied https://files.example.test/a',
    },
    {
      status: 'error',
      tool: 'send.file',
      item: 2,
      error: 'Error: socket hang up',
    },
  ]);
  assert.doesNotMatch(
    JSON.stringify(f.store.taskTrace(task!.id)),
    /private-query/,
  );
});

const webPng = Buffer.from('89504e470d0a1a0a', 'hex');

/** Downloads one attachment; a single failed item fails the call. */
async function getAttachment(
  tool: AgentRequest['tools'][number],
  messageId: string | undefined,
  index: number,
) {
  const { items } = (await tool.run({ items: [{ messageId, index }] })) as {
    items: { mime: string; path: string; size: number }[];
  };
  return items[0]!;
}

test('send.image maps sandbox paths and enforces chat workspace file checks', async (t) => {
  const uploaded: string[] = [];
  const f = await fixture(
    t,
    async function* (request) {
      const image = request.tools.find(({ name }) => name === 'send.image');
      assert.ok(image);
      assert.match(image.description, /absolute path under \/workspace\//);
      await writeFile(join(request.workdir, 'a.png'), webPng);
      await writeFile(join(request.workdir, 'relative.png'), webPng);
      await writeFile(join(request.workdir, '.env'), 'test fixture');
      await mkdir(join(request.workdir, '.config'), { recursive: true });
      await writeFile(join(request.workdir, '.config', 'settings.json'), '{}');
      await writeFile(join(request.workdir, 'large.png'), Buffer.alloc(17));
      await symlink('a.png', join(request.workdir, 'link.png'));

      await image.run({ path: '/workspace/a.png' });
      await image.run({ path: 'relative.png' });
      for (const path of [
        '/workspace',
        '/workspace/../etc/passwd',
        '/workspace/.env',
        '/workspace/.config/settings.json',
        '/workspace/link.png',
        '/workspace-other/a.png',
        '/references/a.png',
      ])
        await assert.rejects(image.run({ path }), /accessible chat workspace/);
      await assert.rejects(
        image.run({ path: '/workspace/large.png' }),
        /size limit/,
      );
      yield { type: 'text.final', text: 'NO_REPLY: Images sent' };
    },
    true,
    {
      plugins: [{ name: 'test-exec', execBackends: [new LocalSandbox()] }],
    },
  );
  const { platform } = f.platform;
  platform.capabilities.images = { maxBytes: 16 };
  platform.sendImage = async ({ file }) => {
    assert.deepEqual(Buffer.from(file.bytes), webPng);
    assert.equal(file.mime, 'image/png');
    uploaded.push(file.name);
    return { messageId: file.name };
  };
  await f.platform.emit(inbound('source', 'Send the workspace images'));
  await f.gateway.idle();
  assert.equal(f.store.listChatTasks(chat)[0]?.status, 'sent');
  assert.deepEqual(uploaded, ['a.png', 'relative.png']);
});

test('send.audio validates sources, encodes voice and music, and records delivery', async (t) => {
  if (spawnSync('ffmpeg', ['-version']).status !== 0) {
    t.skip('ffmpeg is unavailable on PATH');
    return;
  }
  const wav = execFileSync('ffmpeg', [
    '-loglevel',
    'error',
    '-filter_threads',
    '1',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:duration=0.25',
    '-c:a',
    'pcm_s16le',
    '-f',
    'wav',
    'pipe:1',
  ]);
  const url = 'https://audio.example.test/web.wav?signature=private-audio';
  const uploads: string[] = [];
  const f = await fixture(
    t,
    async function* (request) {
      const audio = request.tools.find(({ name }) => name === 'send.audio');
      if (!audio) {
        yield { type: 'text.final', text: 'Audio unavailable' };
        return;
      }
      await assert.rejects(
        audio.run({ items: [{ music: true }] }),
        /Invalid tool arguments/,
      );
      await assert.rejects(
        audio.run({ items: [{ url, path: 'local.wav' }] }),
        /Invalid tool arguments/,
      );
      await assert.rejects(audio.run({ url }), /Invalid tool arguments/);
      await assert.rejects(
        audio.run({ items: [{ url: url.replace('https:', 'http:') }] }),
        /HTTPS audio URL/,
      );
      await writeFile(join(request.workdir, 'fake.wav'), webPng);
      await writeFile(join(request.workdir, 'local.wav'), wav);
      await assert.rejects(
        audio.run({ items: [{ path: 'fake.wav' }, { path: 'missing.wav' }] }),
        // Each item's error carries its cause, such as ffmpeg's error, but no stack.
        (error: Error) => {
          assert.match(
            error.message,
            /^fake\.wav: Could not decode and encode this audio with ffmpeg — caused by: ffmpeg could not decode or encode this media\nmissing\.wav: File is outside the accessible chat workspace or is unavailable$/,
          );
          return true;
        },
      );
      const sentAudio = (await audio.run({
        items: [
          { path: 'local.wav' },
          { path: 'fake.wav' },
          { attachment: { messageId: 'audio-source', index: 0 } },
        ],
      })) as { items: { error?: string; messageId?: string }[] };
      assert.deepEqual(
        sentAudio.items.map(({ messageId }) => messageId),
        ['local.ogg', undefined, 'attached.ogg'],
      );
      assert.match(sentAudio.items[1]!.error!, /decode and encode this audio/);
      await audio.run(
        { items: [{ url, music: true }] },
        undefined,
        'web-audio',
      );
      yield { type: 'text.final', text: 'NO_REPLY: Audio sent' };
    },
    true,
    {
      downloadAttachment: async () => ({ bytes: wav, mime: 'audio/wav' }),
      webImageNetwork: {
        connect: connectWebSocket,
        resolve: async () => ['93.184.216.34'],
        async request(target, { remoteAddress }, { accept }) {
          assert.equal(remoteAddress, '93.184.216.34');
          assert.equal(target.href, url);
          assert.match(accept, /audio/);
          return Object.assign(Readable.from([wav]), {
            statusCode: 200,
            headers: {},
          });
        },
      },
    },
  );
  const { platform, sent } = f.platform;
  platform.capabilities.audio = { maxBytes: wav.length, voice: true };
  await f.platform.emit(
    inbound('no-audio', 'Which media tools are available?'),
  );
  await f.gateway.idle();
  assert.equal(sent[0]?.text, 'Audio unavailable');

  platform.sendAudio = async ({
    file,
    replyTo,
    audioDurationMs,
    sourceUrl,
  }) => {
    const bytes = Buffer.from(file.bytes);
    assert.equal(replyTo, 'audio-source');
    assert.equal(sourceUrl, undefined);
    if (file.name === 'web.m4a') {
      assert.equal(file.mime, 'audio/mp4');
      assert.equal(bytes.toString('ascii', 4, 8), 'ftyp');
      assert.ok(bytes.includes('mp4a'));
      assert.ok(bytes.indexOf('moov') < bytes.indexOf('mdat'));
      assert.ok(audioDurationMs! >= 240 && audioDurationMs! <= 270);
    } else {
      assert.equal(file.mime, 'audio/ogg');
      assert.equal(bytes.toString('ascii', 0, 4), 'OggS');
      assert.ok(bytes.includes('OpusHead'));
    }
    uploads.push(file.name);
    return { messageId: file.name };
  };
  await f.platform.emit(
    inbound('audio-source', 'Send the audio', {
      attachments: [
        { index: 0, kind: 'audio', name: 'attached.wav', fileId: 'audio' },
      ],
    }),
  );
  await f.gateway.idle();
  await f.trace.flush();
  assert.equal(sent.length, 1);
  assert.deepEqual(uploads, ['local.ogg', 'attached.ogg', 'web.m4a']);
  for (const name of uploads)
    assert.equal(f.store.getMessage(chat, name)?.text, '[audio]');
  const [task] = f.store.listChatTasks(chat);
  assert.equal(task?.status, 'sent');
  const call = f.store
    .taskToolCalls([task.id])
    .find(({ callId }) => callId === 'web-audio');
  assert.deepEqual(JSON.parse(call!.args!), {
    items: [{ url: 'https://audio.example.test/web.wav', music: true }],
  });
  assert.doesNotMatch(
    JSON.stringify(f.store.taskTrace(task.id)),
    /private-audio/,
  );
});

const webImageUrl =
  'https://images.example.test/a%20picture.png?signature=private-value';
const redirectImageUrl =
  'https://images.example.test/redirect?signature=private-redirect';

function webImages(requests: string[]): WebImageNetwork {
  return {
    connect: connectWebSocket,
    async resolve(host) {
      assert.equal(host, 'images.example.test');
      return ['93.184.216.34'];
    },
    async request(url, { remoteAddress }) {
      assert.equal(remoteAddress, '93.184.216.34');
      requests.push(url.href);
      if (url.pathname === '/redirect')
        return Object.assign(Readable.from([]), {
          statusCode: 302,
          headers: { location: webImageUrl },
        });
      return Object.assign(Readable.from([webPng]), {
        statusCode: url.pathname === '/missing.png' ? 404 : 200,
        headers: {},
      });
    },
  };
}

test('send.image provides the redirected URL only for web sources and omits queries from tool details', async (t) => {
  const requests: string[] = [];
  const f = await fixture(
    t,
    async function* (request) {
      const image = request.tools.find(({ name }) => name === 'send.image');
      assert.ok(image);
      await assert.rejects(image.run({}), /Invalid tool arguments/);
      await assert.rejects(
        image.run({ url: webImageUrl, path: 'image.png' }),
        /Invalid tool arguments/,
      );
      await assert.rejects(
        image.run({
          url: webImageUrl,
          attachment: { messageId: 'source', index: 0 },
        }),
        /Invalid tool arguments/,
      );
      await assert.rejects(
        image.run({ path: webImageUrl }),
        /accessible chat workspace/,
      );
      assert.deepEqual(
        await image.run({ url: redirectImageUrl }, undefined, 'web-image'),
        {
          messageId: 'a_picture.png',
          messageIds: ['a_picture.png'],
        },
      );
      await writeFile(join(request.workdir, 'local.png'), webPng);
      await assert.rejects(
        image.run({ path: '/workspace/local.png' }),
        /accessible chat workspace/,
      );
      await image.run({ path: 'local.png' });
      await image.run({ attachment: { messageId: 'source', index: 0 } });
      yield { type: 'text.final', text: 'NO_REPLY: Image sent' };
    },
    true,
    {
      downloadAttachment: async () => ({ bytes: webPng, mime: 'image/png' }),
      webImageNetwork: webImages(requests),
    },
  );
  const { platform, sent } = f.platform;
  platform.capabilities.images = { maxBytes: webPng.length };
  platform.sendImage = async (media) => {
    const { file, replyTo, sourceUrl } = media;
    assert.deepEqual(Buffer.from(file.bytes), webPng);
    assert.equal(file.mime, 'image/png');
    assert.equal(replyTo, 'source');
    if (file.name === 'a_picture.png') assert.equal(sourceUrl, webImageUrl);
    else assert.ok(!('sourceUrl' in media));
    return { messageId: file.name };
  };
  await f.platform.emit(
    inbound('source', 'Send the images', {
      attachments: [
        { index: 0, kind: 'image', name: 'attached.png', fileId: 'photo' },
      ],
    }),
  );
  await f.gateway.idle();
  await f.trace.flush();
  const [task] = f.store.listChatTasks(chat);
  assert.equal(task?.status, 'sent');
  assert.deepEqual(requests, [redirectImageUrl, webImageUrl]);
  assert.deepEqual(sent, []);
  for (const name of ['a_picture.png', 'local.png', 'attached.png'])
    assert.equal(f.store.getMessage(chat, name)?.text, '[image]');
  const calls = f.store.taskToolCalls([task.id]);
  assert.deepEqual(
    JSON.parse(calls.find(({ callId }) => callId === 'web-image')!.args!),
    {
      url: 'https://images.example.test/redirect',
    },
  );
  assert.doesNotMatch(
    JSON.stringify(f.store.taskTrace(task.id)),
    /private-(?:value|redirect)/,
  );
});

test('Telegram delivers image tool groups and final captions with all album receipts', async (t) => {
  let nextId = 100;
  const requests: string[] = [];
  const calls: { body: Record<string, unknown>; method: string }[] = [];
  const telegram = new TelegramAdapter(
    {
      async fetch(input, init) {
        const method = String(input).split('/').at(-1)!;
        const ok = (result: unknown) => Response.json({ ok: true, result });
        if (method === 'getMe') return ok({ id: 42, username: 'image_bot' });
        if (method === 'getUpdates')
          return delay(60_000, ok([]), { signal: init?.signal ?? undefined });
        const raw = init?.body;
        if (method === 'sendMessage') {
          assert.equal(typeof raw, 'string');
          calls.push({ method, body: JSON.parse(raw as string) });
        } else {
          assert.ok(raw instanceof FormData);
          const body = Object.fromEntries(raw);
          calls.push({ method, body });
          if (method === 'sendMediaGroup') {
            const albumId = `album-${nextId}`;
            const media = JSON.parse(String(body.media)) as unknown[];
            return ok(
              media.map(() => ({
                message_id: nextId++,
                media_group_id: albumId,
              })),
            );
          }
          assert.equal(method, 'sendPhoto');
        }
        return ok({ message_id: nextId++ });
      },
    },
    adapterId,
    '1:fake',
  );
  await telegram.start({ emit: async () => {} });
  t.after(() => telegram.stop());

  const pic = { url: webImageUrl };
  const long = 'A'.repeat(1025);
  const turns = [
    'reject invalid groups',
    'send explicit caption',
    'caption a queued photo',
    'caption Markdown images',
    'send long final text',
    'send long tool caption',
    'send queued photo without text',
  ];
  let round = 0;
  const f = await fixture(
    t,
    async function* (request) {
      const tool = request.tools.find(({ name }) => name === 'send.image')!;
      let text = 'NO_REPLY: Images handled';
      switch (turns[round++]) {
        case 'reject invalid groups':
          await assert.rejects(
            tool.run({ images: Array.from({ length: 11 }, () => pic) }),
            /Invalid tool arguments/,
          );
          assert.deepEqual(requests, []);
          await assert.rejects(
            tool.run({
              images: [pic, { path: 'missing.png' }],
              caption: 'Invalid album',
            }),
            /accessible chat workspace/,
          );
          assert.deepEqual(calls, []);
          break;
        case 'send explicit caption':
          assert.deepEqual(
            await tool.run(
              {
                images: [pic, pic, pic],
                caption:
                  '[Choose one](https://example.com/' + 'a'.repeat(1024) + ')',
              },
              undefined,
              'explicit-album',
            ),
            {
              messageId: '100',
              messageIds: ['100', '101', '102'],
            },
          );
          break;
        case 'caption a queued photo':
          assert.deepEqual(await tool.run(pic, undefined, 'queued-photo'), {
            queued: true,
          });
          assert.equal(calls.length, 1);
          text = '**Which photo do you prefer?**';
          break;
        case 'caption Markdown images':
          text = `One album\n\n![](${webImageUrl})\n![](${redirectImageUrl})`;
          break;
        case 'send long final text':
          await tool.run({ images: [pic, pic] }, undefined, 'queued-album');
          text = long;
          break;
        case 'send long tool caption':
          await tool.run({ ...pic, caption: long });
          break;
        case 'send queued photo without text':
          await tool.run(pic);
          break;
      }
      yield { type: 'text.final', text };
    },
    true,
    { webImageNetwork: webImages(requests) },
  );
  const { platform } = f.platform;
  platform.capabilities.images = telegram.capabilities.images;
  platform.send = telegram.send.bind(telegram);
  platform.sendImage = telegram.sendImage.bind(telegram);
  platform.sendImageGroup = telegram.sendImageGroup.bind(telegram);
  platform.imageCaptionLength = telegram.imageCaptionLength.bind(telegram);
  for (const [index, text] of turns.entries()) {
    await f.platform.emit(
      inbound(String(index + 1), index === 2 ? `/incognito ${text}` : text, {
        threadId: '17',
      }),
    );
    await f.gateway.idle();
  }

  assert.deepEqual(
    calls.map(({ method }) => method),
    [
      'sendMediaGroup',
      'sendPhoto',
      'sendMediaGroup',
      'sendMediaGroup',
      'sendMessage',
      'sendPhoto',
      'sendMessage',
      'sendPhoto',
    ],
  );
  const albums = calls
    .filter(({ method }) => method === 'sendMediaGroup')
    .map(
      ({ body }) => JSON.parse(String(body.media)) as { caption?: string }[],
    );
  assert.deepEqual(
    albums.map((album) => album.map(({ caption }) => caption)),
    [
      ['Choose one', undefined, undefined],
      ['One album', undefined],
      [undefined, undefined],
    ],
  );
  assert.equal(calls[1]?.body.caption, 'Which photo do you prefer?');
  assert.equal(calls[1]?.body.message_thread_id, '17');
  assert.equal(
    JSON.parse(String(calls[1]?.body.reply_parameters)).message_id,
    3,
  );
  assert.equal(calls[4]?.body.text, long);
  assert.equal(calls[5]?.body.caption, undefined);
  assert.equal(calls[6]?.body.text, long);
  assert.equal(calls[7]?.body.caption, undefined);

  const thread = { ...chat, chatId: `${chat.chatId}_17` };
  const tasks = f.store.listChatTasks(thread);
  assert.equal(tasks.length, turns.length);
  for (const task of tasks)
    assert.equal(
      task.status,
      task.sourceMessageId === '1' ? 'completed' : 'sent',
    );
  assert.deepEqual(
    f.store
      .messageAlbum(thread, 'album-100', '')
      .map(({ messageId, text, replyTo, threadId }) => [
        messageId,
        text,
        replyTo,
        threadId,
      ]),
    [
      ['100', 'Choose one', '2', '17'],
      ['101', '[image]', '2', '17'],
      ['102', '[image]', '2', '17'],
    ],
  );
  assert.equal(
    f.store.getMessage(thread, '103')?.text,
    'Which photo do you prefer?',
  );
  assert.equal(
    f.store.getMessage(thread, '103')?.incognitoId,
    f.store.getMessage(thread, '3')?.seq,
  );
  assert.equal(f.store.getMessage(thread, '104')?.text, 'One album');
  for (const [sourceId, ids] of [
    ['2', ['100', '101', '102']],
    ['3', ['103']],
    ['4', ['104', '105']],
    ['5', ['106', '107', '108']],
  ] as const) {
    const task = tasks.find(
      ({ sourceMessageId }) => sourceMessageId === sourceId,
    )!;
    assert.deepEqual(
      f.store
        .getTaskExecution(task.id)
        ?.outcome.delivery?.parts.map(({ messageId }) => messageId),
      ids,
    );
  }
  for (const [callId, ids] of [
    ['explicit-album', ['100', '101', '102']],
    ['queued-photo', ['103']],
    ['queued-album', ['106', '107']],
  ] as const) {
    const call = f.store
      .taskToolCalls(tasks.map(({ id }) => id))
      .find((call) => call.callId === callId);
    assert.equal(call?.status, 'ok');
    assert.deepEqual(JSON.parse(call.result!).messageIds, ids);
    assert.doesNotMatch(call.args!, /private-value/);
  }
});

test('final replies send web images before separate text, retain failed URLs, and preserve code', async (t) => {
  const missing = 'http://images.example.test/missing.png?signature=keep';
  const second = 'http://images.example.test/second.png';
  const fenced = '```markdown\n![example](' + webImageUrl + ')\n\n\n```';
  const inSpan = '\`\`![example](' + missing + ')\`\`';
  const escaped = '\\![escaped](' + missing + ')';
  const indented = '    ![indented](' + second + ')';
  const code = [fenced, inSpan, escaped, indented].join('\n\n');
  const replies = [
    'First\n\n![alt](' + webImageUrl + ')\n\nLast\n![second](' + second + ')',
    '![alt](' + webImageUrl + ')\n',
    '![missing](' + missing + ')',
    code + '\n\n![](' + second + ')',
  ];
  const requests: string[] = [];
  const events: string[] = [];
  let round = 0;
  let uploaded = 0;
  const f = await fixture(
    t,
    async function* () {
      yield { type: 'text.final', text: replies[round++]! };
    },
    true,
    { webImageNetwork: webImages(requests) },
  );
  const { platform } = f.platform;
  const send = platform.send.bind(platform);
  platform.capabilities.images = { maxBytes: webPng.length };
  platform.send = (message) => {
    events.push(message.text);
    return send(message);
  };
  platform.sendImage = async ({ file, sourceUrl }) => {
    assert.equal(sourceUrl, file.name === 'second.png' ? second : webImageUrl);
    events.push(file.name);
    return { messageId: 'image-' + ++uploaded };
  };
  for (let i = 0; i < replies.length; i++) {
    await f.platform.emit(inbound('web-' + i, 'Show me a web image'));
    await f.gateway.idle();
  }
  await f.trace.flush();
  assert.deepEqual(events, [
    'a_picture.png',
    'second.png',
    'First\n\nLast',
    'a_picture.png',
    missing,
    'second.png',
    code,
  ]);
  assert.deepEqual(requests, [
    webImageUrl,
    second,
    webImageUrl,
    missing,
    second,
  ]);
  const tasks = f.store.listChatTasks(chat);
  for (const task of tasks) assert.equal(task.status, 'sent');
  const firstTask = tasks.find(
    ({ sourceMessageId }) => sourceMessageId === 'web-0',
  )!;
  assert.deepEqual(
    f.store
      .getTaskExecution(firstTask.id)
      ?.outcome.delivery?.parts.map(({ messageId }) => messageId),
    ['image-1', 'image-2', 'bot-1'],
  );
  assert.equal(f.store.getMessage(chat, 'image-3')?.text, '[image]');
  assert.equal(
    f.store
      .taskTrace(firstTask.id)
      .filter(({ name }) => name === 'outbound.send_media').length,
    2,
  );
  assert.doesNotMatch(
    JSON.stringify(f.store.taskTrace(firstTask.id)),
    /private-value/,
  );
});

test(
  'stop cancels an image-only final reply while it waits for the outbound limiter',
  { timeout: 5_000 },
  async (t) => {
    const readyToSend = Promise.withResolvers<void>();
    let uploads = 0;
    const deleted: string[] = [];
    const f = await fixture(
      t,
      async function* (request) {
        await request.tools
          .find(({ name }) => name === 'send.progress')!
          .run({ text: 'Working' });
        yield { type: 'text.final', text: `![](${webImageUrl})` };
      },
      true,
      {
        webImageNetwork: webImages([]),
        plugins: [
          {
            name: 'observe-final-image',
            hooks: {
              'outbound.before': {
                mode: 'sync',
                timeoutMs: 1000,
                run({ message }) {
                  if (message.text === '[image]') readyToSend.resolve();
                },
              },
            },
          },
        ],
      },
    );
    const { platform } = f.platform;
    platform.capabilities.outboundRate = { minIntervalMs: 500 };
    platform.capabilities.images = { maxBytes: webPng.length };
    platform.editMessage = async () => {};
    platform.deleteMessage = async ({ messageId }) => {
      deleted.push(messageId);
    };
    platform.sendImage = async () => {
      uploads++;
      return { messageId: 'image' };
    };
    await f.platform.emit(inbound('source', 'Share a picture'));
    await readyToSend.promise;
    await setImmediate();
    assert.equal(f.store.listChatTasks(chat)[0]?.status, 'running');
    await f.platform.emit(inbound('stop', '/stop'));
    await f.gateway.idle();
    assert.equal(f.store.listChatTasks(chat)[0]?.status, 'cancelled');
    assert.equal(uploads, 0);
    assert.deepEqual(deleted, ['bot-1']);
  },
);

test('final web images use the same outbound batch as queued and final text', async (t) => {
  const requests: string[] = [];
  let round = 0;
  const f = await fixture(
    t,
    async function* (request) {
      if (round === 0)
        await request.tools
          .find(({ name }) => name === 'send.message')!
          .run({ text: 'Here you go' });
      yield {
        type: 'text.final',
        text:
          (round++ === 0 ? 'An image\n\n' : '') +
          '![](' +
          redirectImageUrl +
          ')',
      };
    },
    true,
    { outboundPush: 'metered', webImageNetwork: webImages(requests) },
  );
  const { platform } = f.platform;
  platform.capabilities.images = { maxBytes: webPng.length, queued: true };
  platform.sendImage = async ({ replyTo, sourceUrl }) => {
    assert.equal(sourceUrl, webImageUrl);
    return { queued: true, id: 'handle-' + replyTo };
  };
  const send = platform.send.bind(platform);
  const batches: string[][] = [];
  platform.send = async (message, options) => {
    const [handle] = options?.media ?? [];
    assert.equal(handle?.id, 'handle-' + message.replyTo);
    if (message.replyTo === 'with-text')
      assert.deepEqual(options?.parts, [
        { text: 'Here you go' },
        { text: 'An image' },
        { media: handle },
      ]);
    const imageId = 'image-' + message.replyTo;
    const parts = [];
    const content = options?.parts ?? [{ media: handle! }];
    for (const part of content) {
      if ('text' in part)
        parts.push({
          messageId: (await send({ ...message, text: part.text })).messageId,
          text: part.text,
        });
      else
        parts.push({
          messageId: imageId,
          mediaId: part.media.id,
          text: '[image]',
        });
    }
    batches.push(parts.map(({ text }) => text));
    return { messageId: parts[0]!.messageId, parts };
  };
  await f.platform.emit(inbound('with-text', 'Share a picture'));
  await f.gateway.idle();
  await f.platform.emit(inbound('image-only', 'Share just the picture'));
  await f.gateway.idle();
  assert.deepEqual(batches, [
    ['Here you go', 'An image', '[image]'],
    ['[image]'],
  ]);
  assert.deepEqual(requests, [
    redirectImageUrl,
    webImageUrl,
    redirectImageUrl,
    webImageUrl,
  ]);
  assert.equal(f.store.getMessage(chat, 'image-image-only')?.text, '[image]');
  assert.ok(
    f.store.listChatTasks(chat).every(({ status }) => status === 'sent'),
  );
});

test('LINE batches send.image uploads followed by the caption bubble', async (t) => {
  const f = await fixture(
    t,
    async function* (request) {
      const tool = request.tools.find(({ name }) => name === 'send.image')!;
      assert.deepEqual(
        await tool.run(
          {
            images: [{ url: webImageUrl }, { url: redirectImageUrl }],
            caption: 'Which picture?',
          },
          undefined,
          'line-album',
        ),
        { queued: true },
      );
      yield { type: 'text.final', text: 'NO_REPLY: Caption queued' };
    },
    true,
    { outboundPush: 'metered', webImageNetwork: webImages([]) },
  );
  const { platform } = f.platform;
  platform.capabilities.images = {
    maxBytes: webPng.length,
    maxGroup: 4,
    queued: true,
  };
  let nextId = 0;
  platform.sendImage = async ({ caption }) => {
    assert.equal(caption, undefined);
    return { id: `line-${++nextId}`, queued: true };
  };
  let batches = 0;
  platform.send = async (message, options) => {
    batches++;
    assert.equal(message.text, 'Which picture?');
    assert.equal(options?.singleReply, true);
    const media = options?.media;
    assert.deepEqual(
      media?.map(({ id }) => id),
      ['line-1', 'line-2'],
    );
    assert.deepEqual(options?.parts, [
      { media: media?.[0] },
      { media: media?.[1] },
      { text: 'Which picture?' },
    ]);
    return {
      messageId: 'image-1',
      parts: [
        { messageId: 'image-1', mediaId: 'line-1', text: '[image]' },
        { messageId: 'image-2', mediaId: 'line-2', text: '[image]' },
        { messageId: 'caption', text: message.text },
      ],
    };
  };
  await f.platform.emit(inbound('source', 'Show me the pictures'));
  await f.gateway.idle();
  assert.equal(batches, 1);
  assert.equal(f.store.getMessage(chat, 'caption')?.text, 'Which picture?');
  const [task] = f.store.listChatTasks(chat);
  assert.equal(task?.status, 'sent');
  const call = f.store
    .taskToolCalls([task!.id])
    .find(({ callId }) => callId === 'line-album');
  assert.deepEqual(JSON.parse(call?.result ?? ''), {
    messageId: 'image-1',
    messageIds: ['image-1', 'image-2'],
  });
});

test('queued send.file items go out in one reply batch and report per-item failures', async (t) => {
  const f = await fixture(
    t,
    async function* (request) {
      const tool = request.tools.find(({ name }) => name === 'send.file')!;
      await writeFile(join(request.workdir, 'a.mp4'), 'first');
      await writeFile(join(request.workdir, 'b.mp4'), 'second');
      assert.deepEqual(
        await tool.run(
          {
            items: [
              { path: 'a.mp4' },
              { path: 'missing.mp4' },
              { path: 'b.mp4' },
            ],
          },
          undefined,
          'line-files',
        ),
        {
          items: [
            { queued: true },
            {
              error:
                'File is outside the accessible chat workspace or is unavailable',
            },
            { queued: true },
          ],
        },
      );
      yield { type: 'text.final', text: 'NO_REPLY: Files queued' };
    },
    true,
    { outboundPush: 'metered' },
  );
  const { platform } = f.platform;
  platform.capabilities.files = { maxBytes: 16 };
  platform.sendFile = async ({ file }) => ({
    id: `line-${file.name}`,
    queued: true,
  });
  const batches: (string[] | undefined)[] = [];
  platform.send = async (_message, options) => {
    const media = options?.media;
    batches.push(media?.map(({ id }) => id));
    return {
      messageId: 'video-1',
      parts: (media ?? []).map(({ id }, index) => ({
        messageId: `video-${index + 1}`,
        mediaId: id,
        text: '[file]',
      })),
    };
  };
  await f.platform.emit(inbound('source', 'Send both videos'));
  await f.gateway.idle();
  assert.deepEqual(batches, [['line-a.mp4', 'line-b.mp4']]);
  const [task] = f.store.listChatTasks(chat);
  assert.equal(task?.status, 'sent');
  const call = f.store
    .taskToolCalls([task!.id])
    .find(({ callId }) => callId === 'line-files');
  assert.deepEqual(JSON.parse(call?.result ?? ''), {
    messageId: 'video-1',
    messageIds: ['video-1', 'video-2'],
  });
});

test('media-only rounds record queued IDs with their tool call and complete immediate sends without text', async (t) => {
  const f = await fixture(t, async function* (request) {
    const tool = request.tools.find(({ name }) => name === 'send.sticker')!;
    const source = request.context.findLast(
      ({ source }) => source === 'message',
    )?.content;
    await tool.run({ fileId: source }, undefined, 'sticker-call');
    yield { type: 'text.final', text: 'NO_REPLY: Sticker sent' };
  });
  const platform = f.platform.platform;
  const typing: AbortSignal[] = [];
  platform.typing = (_message, signal) => typing.push(signal);
  platform.capabilities.stickers = true;
  platform.sendSticker = async ({ fileId }) =>
    fileId === 'queued'
      ? { queued: true, id: 'queued-handle' }
      : { messageId: 'immediate-sticker' };
  const send = platform.send.bind(platform);
  platform.send = async (message, options) => {
    if (!options?.media?.length) return send(message);
    assert.equal(message.text, '');
    assert.equal(message.replyTo, 'queue-round');
    assert.deepEqual(
      options.media.map(({ id }) => id),
      ['queued-handle'],
    );
    return {
      messageId: 'queued-sticker',
      parts: [
        {
          messageId: 'queued-sticker',
          mediaId: 'queued-handle',
          text: '[sticker]',
        },
      ],
    };
  };
  await f.platform.emit(inbound('queue-round', 'queued'));
  await f.gateway.idle();
  await f.platform.emit(inbound('immediate-round', 'immediate'));
  await f.gateway.idle();
  await f.trace.flush();
  const tasks = f.store.listChatTasks(chat);
  assert.equal(tasks.length, 2);
  for (const [source, messageId] of [
    ['queue-round', 'queued-sticker'],
    ['immediate-round', 'immediate-sticker'],
  ]) {
    const task = tasks.find(
      ({ sourceMessageId }) => sourceMessageId === source,
    )!;
    assert.equal(task.status, 'sent');
    const execution = f.store.getTaskExecution(task.id);
    assert.equal(execution?.outcome.kind, 'delivered');
    assert.deepEqual(execution.outcome.delivery?.parts, [
      { messageId, ok: true },
    ]);
    assert.equal(
      f.store.taskTrace(task.id).some(({ name }) => name === 'outbound.silent'),
      false,
    );
    // Older tasks may already have the silent trace marker even though they sent media.
    f.trace.record('outbound.silent', { taskId: task.id, reply: 'silent' });
    await f.trace.flush();
    assert.equal((await f.gateway.admin.task(task.id))?.task.silent, false);
    assert.equal(
      f.gateway.admin.tasks({ limit: 10 }).find(({ id }) => id === task.id)
        ?.silent,
      false,
    );
    const [call] = f.store.taskToolCalls([task.id]);
    assert.equal(call?.name, 'send.sticker');
    assert.equal(call.status, 'ok');
    assert.equal(JSON.parse(call.result!).messageId, messageId);
  }
  assert.deepEqual(f.platform.sent, []);
  assert.equal(typing.length, 2);
  assert.ok(typing.every(({ aborted }) => aborted));
});

test(
  'sticker indexing deduplicates in the background, shares descriptions across chats and honors owner blocks',
  { timeout: 10000 },
  async (t) => {
    if (spawnSync('ffmpeg', ['-version']).status !== 0) {
      t.skip('ffmpeg is unavailable');
      return;
    }
    const modelStarted = Promise.withResolvers<void>();
    const allowIndex = Promise.withResolvers<void>();
    const chatStarted = Promise.withResolvers<void>();
    const setCalls: string[] = [];
    const searches: unknown[] = [];
    let modelCalls = 0;
    const bytes = execFileSync('ffmpeg', [
      '-loglevel',
      'error',
      '-filter_threads',
      '1',
      '-f',
      'lavfi',
      '-i',
      'color=c=red:s=32x32',
      '-frames:v',
      '1',
      '-threads',
      '1',
      '-c:v',
      'png',
      '-f',
      'image2pipe',
      'pipe:1',
    ]);
    const f = await fixture(
      t,
      async function* (request) {
        if (request.purpose === 'sticker-index') {
          modelCalls++;
          assert.equal(request.model, 'test-cheap');
          assert.equal(request.thinking, 'low');
          assert.equal(request.tools.length, 0);
          assert.equal(request.images?.length, 1);
          assert.equal(request.images[0]?.mime, 'image/jpeg');
          assert.doesNotMatch(
            JSON.stringify(request.context),
            /private-origin/,
          );
          modelStarted.resolve();
          await allowIndex.promise;
          yield {
            type: 'usage',
            inputTokens: 24,
            outputTokens: 7,
            costUsd: 0.0001,
          };
          yield {
            type: 'text.final',
            text: '["Happy red animal waves","Sleepy red animal yawns"]',
          };
          return;
        }
        chatStarted.resolve();
        const search = request.tools.find(
          ({ name }) => name === 'sticker.search',
        )!;
        searches.push(await search.run({ query: 'happy', limit: 3 }));
        yield { type: 'text.final', text: 'Done' };
      },
      true,
      {
        stickers: { model: 'test-cheap' },
        agentSettings: () => ({ thinking: ['minimal', 'low'] }),
        thinkingLevels: async (model) => {
          assert.equal(model, 'test-cheap');
          return ['low', 'medium', 'high', 'xhigh', 'max'];
        },
        imageLimits: { maxBytes: 100_000, maxEdge: 512 },
        downloadAttachment: async () => ({ bytes, mime: 'image/png' }),
      },
    );
    t.after(() => allowIndex.resolve());
    f.platform.platform.capabilities.stickers = true;
    const incoming = {
      kind: 'sticker',
      index: 0,
      fileId: 'file-one',
      emoji: '😀',
      set: 'Surprise_Set',
      stickerFormat: 'static',
    } as const;
    useTelegramStickers(f.platform.platform);
    f.platform.platform.getStickerSet = async (name) => {
      setCalls.push(name);
      return [
        { ...incoming, uniqueId: 'one' },
        {
          ...incoming,
          index: 1,
          fileId: 'file-two',
          emoji: '😴',
          uniqueId: 'two',
        },
      ];
    };
    const sendUnaddressed = (
      id: string,
      chatId: string,
      set = incoming.set as string,
    ) =>
      f.platform.emit(
        inbound(id, '', {
          chatId,
          chatKind: 'group',
          userId: 'private-sender',
          chatTitle: 'private-title',
          attachments: [{ ...incoming, set }],
        }),
      );
    await sendUnaddressed('sticker-a', 'private-origin');
    await modelStarted.promise;
    await sendUnaddressed('sticker-b', 'second-origin');
    await f.platform.emit(
      inbound('search-early', 'Search for a happy sticker'),
    );
    await chatStarted.promise;
    await f.gateway.idle();
    assert.equal(modelCalls, 1);
    assert.deepEqual(searches, [[]]);
    assert.deepEqual(setCalls, ['surprise_set']);
    allowIndex.resolve();
    for (
      let i = 0;
      i < 100 && !f.store.hasStickerSet('surprise_set', adapterId);
      i++
    )
      await delay(10);
    assert.ok(f.store.hasStickerSet('surprise_set', adapterId));
    await f.platform.emit(inbound('search-late', 'Search now'));
    await f.gateway.idle();
    assert.deepEqual(searches.at(-1), [
      {
        fileId: 'file-one',
        emoji: '😀',
        description: 'Happy red animal waves',
      },
    ]);
    assert.deepEqual(f.store.getStickerDescriptions('surprise_set'), [
      { uniqueId: 'one', description: 'Happy red animal waves' },
      { uniqueId: 'two', description: 'Sleepy red animal yawns' },
    ]);
    const usage = f.trace.recent.find(
      ({ name, attrs }) =>
        name === 'agent.usage' && attrs.purpose === 'sticker-index',
    );
    assert.equal(usage?.attrs.inputTokens, 24);
    assert.equal(usage?.attrs.costUsd, 0.0001);
    await f.platform.emit(
      inbound('not-owner', '/sticker block surprise_set', { userId: 'member' }),
    );
    assert.equal(f.store.isStickerSetBlocked('surprise_set'), false);
    await f.platform.emit(inbound('block', '/sticker block surprise_set'));
    await f.platform.emit(
      inbound('block-unknown', '/sticker block never_seen'),
    );
    await sendUnaddressed('sticker-c', 'private-origin', 'never_seen');
    await f.platform.emit(inbound('search-blocked', 'Search again'));
    await f.gateway.idle();
    assert.deepEqual(searches.at(-1), []);
    assert.deepEqual(setCalls, ['surprise_set']);
    await f.platform.emit(
      inbound('list-group', '/sticker', { chatKind: 'group' }),
    );
    assert.match(
      f.platform.sent.at(-1)!.text,
      /surprise_set · 2 stickers · blocked/,
    );
    await f.platform.emit(inbound('list-dm', '/sticker'));
    assert.match(
      f.platform.sent.at(-1)!.text,
      /surprise_set · 2 stickers · blocked/,
    );
    await f.platform.emit(inbound('unblock', '/sticker unblock SURPRISE_SET'));
    assert.equal(f.store.searchStickers(adapterId, 'happy', 1).length, 1);
  },
);

test(
  'sticker failures record a sanitized error and retry only after ten minutes',
  { timeout: 10_000 },
  async (t) => {
    if (spawnSync('ffmpeg', ['-version']).status !== 0) {
      t.skip('ffmpeg is unavailable');
      return;
    }
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const bytes = staticStickerPng;
    const errorMessage = 'Sticker model rejected the request';
    let modelCalls = 0;
    const f = await fixture(
      t,
      async function* (request) {
        assert.equal(request.purpose, 'sticker-index');
        assert.equal(request.model, 'default');
        assert.equal(Object.hasOwn(request, 'thinking'), false);
        if (++modelCalls === 1) {
          const { data, mime } = request.images![0]!;
          const windowsFile = String.raw`C:\workspace\internal sticker.png`;
          throw new Error(
            `${errorMessage} token=fake-token '${workspaceFile}' '${windowsFile}' data:${mime};base64,${data} ${request.context[0]!.content}\nprivate continuation`,
          );
        }
        yield { type: 'text.final', text: '["A happy sticker"]' };
      },
      true,
      {
        stickers: { model: 'default' },
        agentSettings: () => ({ thinking: ['minimal', 'low'] }),
        thinkingLevels: async (model) => {
          assert.equal(model, 'default');
          return undefined;
        },
        imageLimits: { maxBytes: 100_000, maxEdge: 512 },
        downloadAttachment: async () => ({ bytes, mime: 'image/png' }),
      },
    );
    const workspaceFile = join(dirname(f.path), 'internal image.png');
    const sticker = {
      kind: 'sticker',
      index: 0,
      fileId: 'retry-file',
      uniqueId: 'retry-unique',
      set: 'Retry_Set',
      stickerFormat: 'static',
    } as const;
    let fetches = 0;
    useTelegramStickers(f.platform.platform);
    f.platform.platform.getStickerSet = async () => {
      fetches++;
      return [sticker];
    };
    const observe = (id: string) =>
      f.platform.emit(
        inbound(id, '', {
          chatKind: 'group',
          userId: 'member',
          attachments: [sticker],
        }),
      );
    const failed = () =>
      f.logs.find(({ event }) => event === 'sticker.index_failed');
    await observe('first');
    await until(t, () => !!failed());
    const message = failed()?.error;
    assert.ok(message);
    assert.ok(message.includes(errorMessage));
    // The full error keeps its stack; prompts, images and paths outside stack frames are removed.
    assert.match(message, /\n {4}at /u);
    const [heading = '', ...frames] = message.split('\n');
    assert.doesNotMatch(
      [heading, ...frames.filter((line) => !/^\s+at /u.test(line))].join('\n'),
      /fake-token|internal image|internal sticker|data:image|base64|Describe the first|private continuation|\r/,
    );
    assert.doesNotMatch(message, /fake-token|internal image|data:image/);
    const span = f.trace.recent.find(({ name }) => name === 'sticker.index');
    assert.equal(span?.status, 'error');
    assert.equal(span?.attrs.error, message);
    const run = f.trace.recent.find(({ name }) => name === 'agent.run');
    assert.equal(run?.attrs.purpose, 'sticker-index');
    assert.equal(run?.attrs.error, message);
    assert.equal(f.store.hasStickerSet('retry_set', adapterId), false);

    t.mock.timers.tick(10 * 60_000 - 1);
    await observe('too-early');
    await setImmediate();
    assert.equal(fetches, 1);
    assert.equal(modelCalls, 1);

    t.mock.timers.tick(1);
    await setImmediate();
    assert.equal(fetches, 1);
    await observe('after-backoff');
    await until(t, () => f.store.hasStickerSet('retry_set', adapterId));
    assert.equal(fetches, 2);
    assert.equal(modelCalls, 2);
  },
);

test('operator confirmation expires and only the owner can write a guarded grant', async (t) => {
  let now = Date.now();
  const f = await fixture(t, async function* () {}, false, {
    locale: 'zh-TW',
    now: () => now,
  });
  const permissions = join(dirname(f.path), 'permissions.json');
  const group = { chatKind: 'group' as const };
  const press = (
    prompt: (typeof f.platform.sent)[number],
    userId: string,
    button = 0,
  ) =>
    f.platform.emit({
      type: 'callback',
      chatId: prompt.chatId,
      messageId: prompt.messageId,
      callbackId: prompt.buttons![button]!.id,
      queryId: `confirm-${userId}`,
      userId,
    });
  async function ask(messageId: string) {
    await f.platform.emit(
      inbound(
        messageId,
        '/operator chat add --global alice /stop /status',
        group,
      ),
    );
    const prompt = f.platform.sent.at(-1)!;
    assert.deepEqual(prompt.text.split('\n').slice(1), [
      '對象：alice',
      '範圍：所有聊天室',
      '項目：/stop, /status',
      '需要確認：/status',
    ]);
    assert.deepEqual(
      prompt.buttons?.map(({ label }) => label),
      ['確認開放', '取消'],
    );
    return prompt;
  }
  const expired = await ask('first-grant');
  await assert.rejects(readFile(permissions), { code: 'ENOENT' });
  await press(expired, 'alice');
  await press(expired, 'alice', 1);
  await assert.rejects(readFile(permissions), { code: 'ENOENT' });
  now += 10 * 60_000;
  await press(expired, 'owner');
  await press(expired, 'owner', 1);
  assert.equal(f.platform.feedback.at(-1)?.notice, '此選項目前無法使用。');
  assert.ok(f.platform.feedback.every(({ decisionText }) => !decisionText));
  await assert.rejects(readFile(permissions), { code: 'ENOENT' });
  const cancelled = await ask('cancelled-grant');
  await press(cancelled, 'owner', 1);
  assert.equal(
    f.platform.feedback.at(-1)?.decisionText,
    '已取消，授權沒有變更。',
  );
  await press(cancelled, 'owner');
  await assert.rejects(readFile(permissions), { code: 'ENOENT' });
  const fresh = await ask('second-grant');
  await press(fresh, 'owner');
  assert.equal(
    f.platform.feedback.at(-1)?.decisionText,
    '已儲存代理操作權限。',
  );
  assert.deepEqual(
    JSON.parse(await readFile(permissions, 'utf8')).grants[0]?.items,
    ['/stop', '/status'],
  );

  await f.platform.emit(
    inbound(
      'chat-grant',
      '/operator chat add all approvals rules schedules',
      group,
    ),
  );
  const chatPrompt = f.platform.sent.at(-1)!;
  assert.deepEqual(chatPrompt.text.split('\n').slice(1), [
    '對象：此聊天室的所有成員',
    '範圍：此聊天室',
    '項目：approvals, rules, schedules',
    '需要確認：approvals, rules, schedules',
  ]);
  const chatPermissions = join(
    dirname(f.path),
    'chats',
    adapterId,
    chat.chatId,
    '.config',
    'permissions.json',
  );
  await assert.rejects(readFile(chatPermissions), { code: 'ENOENT' });
  await press(chatPrompt, 'alice');
  await assert.rejects(readFile(chatPermissions), { code: 'ENOENT' });
  await press(chatPrompt, 'owner');
  const { grants } = JSON.parse(await readFile(chatPermissions, 'utf8'));
  assert.deepEqual(grants, [
    { chat: true, items: ['approvals', 'rules', 'schedules'] },
  ]);
});

test('wildcard operator confirmation lists the expanded grant and cancellation leaves it unapplied', async (t) => {
  const { platform } = await fixture(t, async function* () {}, false);
  const group = { chatKind: 'group' } as const;
  await platform.emit(
    inbound('user', 'Hello', {
      ...group,
      userId: 'alice',
      userDisplay: 'Alice Example',
    }),
  );
  await platform.emit(
    inbound(
      'grant',
      '/operator chat add alice * -/stop -/status -rules',
      group,
    ),
  );
  const prompt = platform.sent.at(-1)!;
  assert.deepEqual(prompt.text.split('\n').slice(1), [
    'Target: Alice Example (alice)',
    'Scope: This chat',
    'Items: /compact, /fast, /jobs, /memory, /model, /parallel, /thinking, /trigger, /cancel, /preview, /previews, /sandbox, approvals, forgot, memory, sandbox, schedules',
    'Requires confirmation: /cancel, /preview, /previews, /sandbox',
  ]);
  assert.deepEqual(
    prompt.buttons?.map(({ label }) => label),
    ['Confirm access', 'Cancel'],
  );
  await platform.emit({
    type: 'callback',
    chatId: prompt.chatId,
    messageId: prompt.messageId,
    callbackId: prompt.buttons![1]!.id,
    userId: 'owner',
  });
  assert.equal(
    platform.feedback.at(-1)?.decisionText,
    'Cancelled. No grants were changed.',
  );
  await platform.emit(inbound('list', '/operator list', group));
  assert.equal(
    platform.sent.at(-1)?.text,
    'This chat\nNo grants.\n\nAll chats\nNo grants.\n\nSystem (this platform)\nNo grants.',
  );
});

test('system operator grants are adapter-wide, confirmed by the owner and revoked immediately', async (t) => {
  const { platform, path } = await fixture(t, async function* () {}, false);
  const group = { chatKind: 'group' } as const;
  const alice = { ...group, userId: 'alice', userDisplay: 'Alice Example' };
  const say = async (id: string, text: string, from = {}) => {
    await platform.emit(inbound(id, text, { ...group, ...from }));
    return platform.sent.at(-1)!;
  };
  await say('user', 'Hello', alice);
  let before = platform.sent.length;
  await say('denied', '/allowlist', alice);
  assert.equal(platform.sent.length, before);
  assert.match(
    (await say('all', '/operator system add all allowlist')).text,
    /System grants need a user/,
  );
  assert.match(
    (await say('global', '/operator system add --global alice allowlist')).text,
    /Invalid grant items/,
  );
  assert.match(
    (await say('chat-item', '/operator system add alice /stop')).text,
    /Invalid grant items/,
  );
  assert.match(
    (await say('system-item', '/operator chat add alice allowlist')).text,
    /Invalid grant items/,
  );
  const prompt = await say('grant', '/operator system add alice *');
  assert.deepEqual(prompt.text.split('\n').slice(1), [
    'Target: Alice Example (alice)',
    'Scope: System (this platform)',
    'Items: update, update.auto, allowlist, sticker, ingress, workspace, browser, setup',
    'Requires confirmation: update, update.auto, allowlist, sticker, ingress, workspace, browser, setup',
  ]);
  await platform.emit({
    type: 'callback',
    chatId: prompt.chatId,
    messageId: prompt.messageId,
    callbackId: prompt.buttons![0]!.id,
    userId: 'owner',
  });
  const root = join(dirname(path), 'permissions.json');
  assert.deepEqual(JSON.parse(await readFile(root, 'utf8')).grants, [
    {
      user: `${adapterId}:alice`,
      system: true,
      items: ['*'],
    },
  ]);
  assert.equal(
    (await say('status', '/allowlist', alice)).text,
    'This chat is not on the allowlist.',
  );
  await say('add', '/allowlist add', { ...alice, chatId: 'other-group' });
  assert.equal(
    (await say('other', '/allowlist', { ...alice, chatId: 'other-group' }))
      .text,
    'This chat is on the allowlist.',
  );
  assert.match(
    (await say('usage', '/allowlist maybe', alice)).text,
    /Use `\/allowlist`.*`\/allowlist remove`/,
  );
  assert.match(
    (await say('list', '/operator list')).text,
    /System \(this platform\)\nAlice Example \(alice\) · \*$/,
  );
  before = platform.sent.length;
  await say('chat-wildcard', '/stop', alice);
  assert.equal(platform.sent.length, before);
  assert.equal(
    (await say('remove-item', '/operator system remove alice allowlist')).text,
    'Operator grants saved.',
  );
  before = platform.sent.length;
  await say('revoked', '/allowlist', alice);
  assert.equal(platform.sent.length, before);
  assert.equal(
    (await say('remove', '/operator system remove alice')).text,
    'Operator grants saved.',
  );
  assert.deepEqual(JSON.parse(await readFile(root, 'utf8')).grants, []);
});

test('system update grants split the update check from automatic update settings', async (t) => {
  const { platform, path, store } = await fixture(
    t,
    async function* () {},
    false,
  );
  const alice = { chatKind: 'group' as const, userId: 'alice' };
  const say = async (id: string, text: string) => {
    await platform.emit(inbound(id, text, alice));
    return platform.sent.at(-1)?.text ?? '';
  };
  assert.match(await say('denied', '/update'), /matching update grant/);
  await writeFile(
    join(dirname(path), 'permissions.json'),
    JSON.stringify({
      grants: [
        {
          user: `${adapterId}:alice`,
          system: true,
          items: ['update'],
        },
      ],
    }),
  );
  assert.match(await say('check', '/update'), /Automatic updates are/);
  assert.match(await say('auto', '/update auto on'), /matching update grant/);
  assert.equal(store.autoUpdateEnabled(), false);
});

test('Telegram operator grants keep every item after a text mention', async (t) => {
  const f = await fixture(t, async function* () {}, false);
  const bot = { id: '42', username: 'testbot' };
  Object.assign(f.platform.platform, { botIdentity: bot });
  const cases = [
    { prefix: '/operator chat add ', name: 'Alice', suffix: ' --global' },
    {
      prefix: '/operator chat add --global ',
      name: 'Alice Example',
      suffix: '',
    },
    { prefix: '/operator chat add ', name: 'Alice Example', suffix: '' },
    {
      prefix: '/operator chat add ',
      name: 'Alice --global Example',
      suffix: '',
    },
    { prefix: '  /operator@testbot chat add\t', name: '🧑 Alice', suffix: '' },
    {
      prefix: '/operator@TESTBOT chat add --global ',
      name: 'Alice',
      suffix: '',
    },
  ];
  const workspace = dirname(f.path);
  const local = join(
    workspace,
    'chats',
    adapterId,
    '-1001',
    '.config',
    'permissions.json',
  );
  for (const [index, { prefix, name, suffix }] of cases.entries()) {
    const id = 100 + index;
    const event = mapUpdate(
      {
        message: {
          chat: { id: -1001, type: 'group' },
          from: { id: 79 },
          message_id: id,
          text: `${prefix}${name}${suffix} /stop /trigger`,
          entities: [
            {
              type: 'text_mention',
              offset: prefix.length,
              length: name.length,
              user: { id },
            },
          ],
        },
      },
      bot,
    );
    assert.equal(event?.type, 'message');
    await f.platform.emit({ ...event, userId: 'owner' });
    const file = (prefix + suffix).includes('--global')
      ? join(workspace, 'permissions.json')
      : local;
    const { grants } = JSON.parse(await readFile(file, 'utf8'));
    assert.deepEqual(grants.at(-1), {
      user: `${adapterId}:${id}`,
      items: ['/stop', '/trigger'],
    });
  }
});

test('operator list targets round-trip as native IDs and display labels', async (t) => {
  const f = await fixture(t, async function* () {}, false, {
    platformKind: 'telegram',
  });
  const group = { chatKind: 'group' as const };
  const userId = '9176769336';
  await f.platform.emit(
    inbound('seen', 'Hello', { ...group, userId, userDisplay: '日太 (測試)' }),
  );
  const say = async (messageId: string, text: string) => {
    await f.platform.emit(inbound(messageId, text, group));
    return f.platform.sent.at(-1)?.text;
  };

  await say('grant', `/operator chat add @${userId} /stop`);
  await say('second-grant', `/operator chat add ${userId} /trigger`);
  const listed = await say('list', '/operator list');
  assert.equal(
    listed,
    `This chat\n日太 (測試) (${userId}) · /stop\n日太 (測試) (${userId}) · /trigger\n\nAll chats\nNo grants.\n\nSystem (this platform)\nNo grants.`,
  );
  const row = listed.split('\n')[1];
  assert.equal(
    await say('paste-row', `/operator chat remove ${row}`),
    'Operator grants saved.',
  );
  assert.equal(
    await say('missing', `/operator chat remove ${userId} /stop`),
    'No matching grant in the selected scope.',
  );
  assert.equal(
    await say('remove-remainder', `/operator chat remove ${userId} /trigger`),
    'Operator grants saved.',
  );

  const label = row?.split(' · ')[0];
  await say('paste-label', `/operator chat add --global ${label} /stop`);
  assert.equal(
    (await say('global-list', '/operator list'))
      ?.split('\n\n')[1]
      ?.split('\n')
      .at(-1),
    row,
  );
  assert.equal(
    await say(
      'missing-item',
      `/operator chat remove --global ${userId} /trigger`,
    ),
    'No matching grant in the selected scope.',
  );
  assert.equal(
    await say(
      'native-remove',
      `/operator chat remove --global ${userId} /stop`,
    ),
    'Operator grants saved.',
  );
});

test('operator usernames use distinct Telegram senders from this chat only', async (t) => {
  const f = await fixture(t, async function* () {}, false, {
    platformKind: 'telegram',
  });
  const bot = { id: '42', username: 'testbot' };
  const group = { chatId: '-1001', chatKind: 'supergroup' as const };
  const seeBot = async (
    messageId: number,
    id: number,
    chatId: number,
    username: string,
  ) => {
    const event = mapUpdate(
      {
        message: {
          chat: { id: chatId, type: 'supergroup' },
          from: { id, first_name: 'Other bot', is_bot: true, username },
          message_id: messageId,
          text: 'Hello',
        },
      },
      bot,
    );
    assert.equal(event?.type, 'message');
    assert.equal(event.botMessage, true);
    await f.platform.emit(event);
  };
  const say = async (messageId: string, text: string) => {
    await f.platform.emit(inbound(messageId, text, group));
    return f.platform.sent.at(-1)?.text ?? '';
  };
  await seeBot(1, 79, -1001, 'other_bot');
  await seeBot(2, 79, -1001, 'other_bot');
  await seeBot(3, 80, -1002, 'other_bot');
  await seeBot(4, 81, -1002, 'foreign_bot');
  assert.equal(
    f.store.getMessage({ adapterId: f.adapterId, chatId: group.chatId }, '1')
      ?.metadata?.userUsername,
    'other_bot',
  );
  assert.equal(
    await say('add', '/operator chat add @OTHER_BOT /stop'),
    'Operator grants saved.',
  );
  assert.equal(
    await say('remove', '/operator chat remove @other_bot'),
    'Operator grants saved.',
  );
  assert.equal(
    await say('re-add', '/operator chat add @other_bot /stop'),
    'Operator grants saved.',
  );
  await seeBot(5, 80, -1001, 'OTHER_BOT');
  assert.match(
    await say('ambiguous', '/operator chat remove @other_bot'),
    /does not identify exactly one user in this chat/,
  );
  assert.match(
    await say('outside-chat', '/operator chat add @foreign_bot /stop'),
    /does not identify exactly one user in this chat/,
  );
  assert.match(
    await say('list', '/operator list'),
    /Other bot \(79\) · \/stop/,
  );
});

test('operator replies target the quoted sender unless an explicit target is supplied', async (t) => {
  const f = await fixture(t, async function* () {}, false, {
    platformKind: 'telegram',
    platformDeclarations: {
      serviceUserIds: ['777000'],
      userIdPattern: /^\d+$/u,
    },
    locale: 'zh-TW',
  });
  const group = { chatKind: 'group' as const };
  const say = async (messageId: string, text: string, sender = '79') => {
    await f.platform.emit(
      inbound(messageId, text, {
        ...group,
        replyTo: { id: 'quoted', sender: { id: sender } },
      }),
    );
    return f.platform.sent.at(-1)!;
  };
  const prompt = await say('add', '/operator chat add *');
  await f.platform.emit({
    type: 'callback',
    chatId: prompt.chatId,
    messageId: prompt.messageId,
    callbackId: prompt.buttons?.[0]?.id ?? assert.fail('Expected confirmation'),
    userId: 'owner',
  });
  assert.match((await say('grants', '/operator list')).text, /79 · \*/);
  assert.equal(
    (await say('remove-item', '/operator chat remove /stop')).text,
    '已儲存代理操作權限。',
  );
  assert.match(
    (await say('excluded', '/operator list')).text,
    /79 · \* -\/stop/,
  );
  assert.equal(
    (await say('remove', '/operator chat remove')).text,
    '已儲存代理操作權限。',
  );
  assert.equal(
    (await say('missing', '/operator chat remove')).text,
    '指定範圍內沒有符合的授權。',
  );
  assert.equal(
    (await say('explicit', '/operator chat add 80 /stop')).text,
    '已儲存代理操作權限。',
  );
  assert.match(
    (await say('explicit-list', '/operator list')).text,
    /80 · \/stop/,
  );
  // The platform's userIdPattern rejects a non-numeric typed target.
  await f.platform.emit(
    inbound('pattern', '/operator chat add alice /stop', group),
  );
  assert.match(f.platform.sent.at(-1)!.text, /請指定有效的授權對象。/);
  const invalid = await say('ineligible', '/operator chat add /stop', '777000');
  assert.equal(invalid.format, 'markdown');
  assert.match(invalid.text, /平台服務帳號無法接受授權/);
  assert.match(invalid.text, /`\/operator chat remove 9176769336`/);
});

for (const locale of ['en', 'zh-TW'] as const) {
  test(`command usage renders literal commands as code in ${locale}`, async (t) => {
    const { platform } = await fixture(t, async function* () {}, true, {
      locale,
      agentSettings: () => ({ thinking: ['low'], serviceTiers: true }),
    });
    const zh = locale === 'zh-TW';
    const target = zh ? '對象' : 'target';
    const items = zh ? '項目' : 'items';
    const message = zh ? '訊息' : 'message';
    const set = zh ? '貼圖集' : 'set';
    const commands = [
      [
        '/operator help',
        [
          '/operator chat add',
          '/operator chat remove',
          '/operator system add',
          '/operator system remove',
          '/operator list',
          'all',
          '/operator chat remove 9176769336',
          'rules',
          'approvals',
          'sandbox',
          'memory',
          'schedules',
          'forgot',
          '/forgot',
          '*',
          'update',
          'update.auto',
          'allowlist',
          'sticker',
          'ingress',
          'workspace',
          'browser',
          'setup',
          '*',
        ],
        [
          `/operator chat add [--global] [<${target}|all>] <${items}…>`,
          `/operator chat remove [--global] [<${target}|all>] [${items}…]`,
          `/operator system add <${target}> <${items}…>`,
          `/operator system remove <${target}> [${items}…]`,
        ],
      ],
      ['/memory unknown', ['/memory'], ['/memory [on|off]']],
      ['/trigger unknown', ['/trigger'], ['/trigger [always|mention|off]']],
      ['/thinking unknown', ['/thinking'], ['/thinking <low|default>']],
      ['/fast unknown', ['/fast'], ['/fast <on|off|default>']],
      ['/parallel unknown', ['/parallel'], ['/parallel <1-10|default>']],
      ['/compact unknown', ['/compact'], []],
      ['/context unknown', ['/context'], []],
      ['/stop unknown', ['/stop'], []],
      ['/btw', ['/btw'], [`/btw <${message}>`]],
      ['/ask', ['/ask'], [`/ask <${message}>`]],
      ['/setup login', ['/setup login'], ['/setup login <id|ingress|runner>']],
      ['/preview unknown', ['/preview close'], ['/preview close <id>']],
      [
        '/ingress unknown',
        ['/ingress', '/ingress check', '/setup add ingress'],
        [],
      ],
      ['/setup pair new', ['/setup pair new'], ['/setup pair new <adapterId>']],
      [
        '/sticker unknown',
        ['/sticker block', '/sticker unblock'],
        [`/sticker block <${set}>`, `/sticker unblock <${set}>`],
      ],
      [
        '/setup add unknown',
        ['/setup add', '/setup add ingress', '/setup add runner'],
        ['/setup add <agent|platform> <kind> [--id <id>]'],
      ],
      [
        '/setup remove unknown',
        ['/setup remove'],
        ['/setup remove <platform|agent|runner> <id>'],
      ],
    ] as const;
    const render = (command: string) => {
      const response = platform.sent.at(-1)!;
      assert.equal(response.format, 'markdown', command);
      const [rendered] = telegramMessageParts(response);
      assert.ok(rendered?.entities, command);
      assert.deepEqual(lineMessageParts(response), [rendered.text]);
      return {
        text: rendered.text,
        code: rendered.entities
          .filter(({ type }) => type === 'code')
          .map(({ offset, length }) =>
            rendered.text.slice(offset, offset + length),
          ),
      };
    };
    for (const [index, [command, expectedCode, forms]] of commands.entries()) {
      await platform.emit(
        inbound(`usage-${index}`, command, {
          chatKind: command.startsWith('/trigger') ? 'group' : 'dm',
        }),
      );
      const { text, code } = render(command);
      assert.deepEqual(code, expectedCode, command);
      for (const form of forms) assert.ok(text.includes(form), form);
    }
    await platform.emit(inbound('help-menu', '/help'));
    const { text, code } = render('/help');
    assert.match(text, /\/setup add\|login\|remove\|pair/);
    assert.ok(text.includes(`/incognito <${message}>`));
    assert.ok(code.includes('/setup'));
    assert.equal(code.filter((span) => span === '/incognito').length, 2);
    assert.ok(code.every((span) => !/[<[\]]/u.test(span)));
  });
}

test('operators can set trigger and stop in scope while their messages retain member trust', async (t) => {
  const started = Promise.withResolvers<AgentRequest>();
  const f = await fixture(t, async function* (request) {
    started.resolve(request);
    await new Promise<void>((resolve) =>
      request.signal.addEventListener('abort', () => resolve(), { once: true }),
    );
  });
  const group = { chatKind: 'group' as const };
  const operator = { ...group, userId: 'alice' };
  await f.platform.emit(inbound('allow', '/allowlist add', group));
  await f.platform.emit(
    inbound(
      'grant',
      '/operator chat add alice /trigger /stop schedules',
      group,
    ),
  );
  await f.platform.emit(
    inbound('trigger-other', '/trigger off', {
      ...operator,
      chatId: 'other',
    }),
  );
  assert.equal(
    f.store.getChat({ ...chat, chatId: 'other' })?.triggerMode ?? null,
    null,
  );
  await f.platform.emit(inbound('trigger-off', '/trigger off', operator));
  assert.equal(f.store.getChat(chat)?.triggerMode, 'off');
  await f.platform.emit(inbound('trigger-room', '/trigger always', operator));
  assert.equal(f.store.getChat(chat)?.triggerMode, 'always');
  const before = f.platform.sent.length;
  await f.platform.emit(
    inbound('pair', '/setup pair new fake:another', {
      ...operator,
      chatKind: 'dm',
      chatId: 'alice',
    }),
  );
  assert.equal(f.platform.sent.length, before);
  assert.equal(f.store.getOwner(adapterId), undefined);
  await f.platform.emit(
    inbound('operator-message', 'A message from Alice', operator),
  );
  const request = await started.promise;
  assert.equal(
    request.context.find(({ content }) => content === 'A message from Alice')
      ?.trust,
    'member',
  );
  const grants = request.context.find(
    ({ scope, content }) =>
      scope === 'turn' && content.includes('these operator grants'),
  );
  assert.equal(grants?.trust, 'trusted');
  assert.match(grants.content, /user ID "alice".*\/stop, \/trigger, schedules/);
  await f.platform.emit(inbound('stop', '/stop', operator));
  await f.gateway.idle();
  assert.equal(request.signal.aborted, true);
  await f.trace.flush();
  assert.ok(
    f.trace.recent.some(
      ({ name, attrs }) =>
        name === 'trigger.command' &&
        attrs.command === 'stop' &&
        attrs.userId === 'alice' &&
        attrs.authority === 'operator',
    ),
  );
});

test('rules writes use the sender grant in the current chat and record the requester in Git', async (t) => {
  const results: unknown[] = [];
  const skillText =
    '---\nname: delegated\ndescription: Use for a delegated task.\n---\nSkill instructions';
  const f = await fixture(t, async function* (request) {
    const path = request.context.at(-1)!.content;
    const write = request.tools.find(({ name }) => name === 'rules.write')!;
    const isSkill = path.startsWith('skills/');
    if (isSkill)
      await assert.rejects(
        write.run({ path, text: 'Skill instructions' }),
        /YAML frontmatter/,
      );
    results.push(
      await write.run({
        path,
        text: isSkill ? skillText : 'Conversation rule',
      }),
    );
    yield { type: 'text.final', text: 'Saved' };
  });
  const group = { chatKind: 'group' as const };
  const another = { ...group, chatId: 'another-room' };
  const member = { userId: 'alice', mentionsBot: true };
  const workdir = (id: string) => join(dirname(f.path), 'chats', adapterId, id);
  const cards = () => f.platform.sent.filter(({ approval }) => approval);
  await f.platform.emit(inbound('allow-rules', '/allowlist add', group));
  await f.platform.emit(
    inbound('allow-other-rules', '/allowlist add', another),
  );
  await f.platform.emit(
    inbound('grant-rules', '/operator chat add alice rules', group),
  );
  const local = 'rules/local.md';
  await f.platform.emit(inbound('write-local', local, { ...group, ...member }));
  await f.gateway.idle();
  assert.equal(cards().length, 0);
  assert.equal(
    await readFile(join(workdir(chat.chatId), local), 'utf8'),
    'Conversation rule',
  );
  const crossChat = 'rules/other.md';
  await f.platform.emit(
    inbound('write-cross-chat', crossChat, { ...another, ...member }),
  );
  await until(t, () => cards().length === 1);
  const card = cards()[0]!;
  await f.gateway.idle();
  assert.ok(card.text.split('\n').includes(`Path: ${crossChat}`));
  assert.deepEqual(
    f.store.findApprovalByPrompt(
      { adapterId, chatId: another.chatId },
      card.messageId,
    )?.resource,
    {
      type: 'path',
      path: join(await realpath(workdir(another.chatId)), crossChat),
    },
  );
  assert.equal((results.at(-1) as { pending?: boolean }).pending, true);
  await assert.rejects(readFile(join(workdir(another.chatId), crossChat)), {
    code: 'ENOENT',
  });
  await f.platform.emit({
    type: 'callback',
    chatId: card.chatId,
    messageId: card.messageId,
    callbackId: card.buttons![0]!.id,
    userId: 'owner',
  });
  await f.gateway.idle();
  assert.equal(
    await readFile(join(workdir(another.chatId), crossChat), 'utf8'),
    'Conversation rule',
  );
  await f.platform.emit(
    inbound(
      'grant-global-rules',
      '/operator chat add --global alice rules',
      group,
    ),
  );
  const skill = 'skills/delegated/SKILL.md';
  await f.platform.emit(
    inbound('write-skill', skill, { ...another, ...member }),
  );
  await f.gateway.idle();
  assert.equal(cards().length, 1);
  assert.equal(
    await readFile(join(workdir(another.chatId), skill), 'utf8'),
    skillText,
  );
  for (const [id, path] of [
    [chat.chatId, local],
    [another.chatId, crossChat],
    [another.chatId, skill],
  ])
    assert.equal(
      execFileSync(
        'git',
        ['-C', workdir(id!), 'log', '-1', '--format=%an', '--', path!],
        { encoding: 'utf8' },
      ).trim(),
      'alice',
    );
});

test('a pending workspace.edit lets the turn finish the rest and keeps the session', async (t) => {
  const requests: AgentRequest[] = [];
  const results: unknown[] = [];
  const f = await fixture(t, async function* (request) {
    requests.push(request);
    yield { type: 'sessionId', sessionId: 'pending-edit-' + requests.length };
    const prompt = request.context.at(-1)?.content;
    if (prompt !== 'Edit and write' && prompt !== 'Edit silently') return;
    if (prompt === 'Edit and write')
      yield { type: 'text.delta', text: 'Now the workspace edit…' };
    const edit = await request.tools
      .find(({ name }) => name === 'workspace.edit')!
      .run({
        summary: prompt,
        changes: [{ path: 'SOUL.md', text: prompt + '\n' }],
      });
    results.push(edit);
    if (prompt === 'Edit silently') return;
    results.push(
      await request.tools
        .find(({ name }) => name === 'send.message')!
        .run({ text: 'Second part' }),
    );
    yield {
      type: 'text.final',
      text: 'The message is sent; the guideline change is waiting for confirmation.',
    };
  });
  await f.platform.emit(inbound('owner-dm', 'Hello', { chatId: 'owner' }));
  await f.gateway.idle();
  const group = { chatKind: 'group' as const, mentionsBot: true };
  await f.platform.emit(inbound('allow', '/allowlist add', group));
  const before = requests.length;

  await f.platform.emit(inbound('edit', 'Edit and write', group));
  await f.gateway.idle();
  // The later tool ran in the same pass, after the pending result.
  assert.equal(requests.length, before + 1);
  assert.deepEqual(results[0], {
    ...pendingApprovalResult,
    summary: 'The workspace guidelines will be updated once confirmed.',
  });
  assert.equal(results.length, 2);
  const card = f.platform.sent.find(({ approval }) => approval);
  assert.equal(card?.chatId, 'owner');
  // The later tool's message and the agent's own reply arrive; the gateway adds no pending notice.
  assert.deepEqual(
    f.platform.sent
      .filter(({ replyTo }) => replyTo === 'edit')
      .map(({ text }) => text),
    [
      'Second part',
      'The message is sent; the guideline change is waiting for confirmation.',
    ],
  );
  assert.equal(f.store.listApprovals()[0]?.status, 'pending');
  assert.equal(f.store.getSession(chat, 'test')?.sessionId, 'pending-edit-2');

  await f.platform.emit(inbound('next', 'What did you do?', group));
  await f.gateway.idle();
  assert.equal(requests.at(-1)?.resumeSessionId, 'pending-edit-2');

  // A turn that ends without text after a card sent elsewhere gets the short notice.
  await f.platform.emit(inbound('silent', 'Edit silently', group));
  await f.gateway.idle();
  assert.deepEqual(
    f.platform.sent
      .filter(({ replyTo }) => replyTo === 'silent')
      .map(({ text }) => text),
    ['This needs a confirmation first; it takes effect once confirmed.'],
  );
});

test('workspace.edit reviews one batch, records only its paths, and refreshes stable instructions', async (t) => {
  const requests: AgentRequest[] = [];
  const results: unknown[] = [];
  const reference = 'review detail\n'.repeat(1_000) + 'End of the diff\n';
  const f = await fixture(t, async function* (request) {
    requests.push(request);
    yield { type: 'sessionId', sessionId: 'workspace-edit-' + requests.length };
    if (request.context.at(-1)?.content === 'Update workspace guidelines') {
      results.push(
        await request.tools
          .find(({ name }) => name === 'workspace.edit')!
          .run({
            summary: 'Refresh workspace guidelines',
            changes: [
              { path: 'AGENTS.md', text: 'Follow the new workspace policy.\n' },
              {
                path: 'SOUL.md',
                edits: [
                  { old: 'Plain', new: 'Direct' },
                  { old: 'Direct style', new: 'Warm style' },
                ],
              },
              { path: 'WORDING.md', delete: true },
              {
                path: 'skills/formatting/SKILL.md',
                text: '---\nname: formatting\ndescription: Format replies.\n---\nUse headings.\n',
              },
              { path: 'references/team/guide', text: reference },
            ],
          }),
      );
    }
    yield { type: 'text.final', text: 'Ready' };
  });
  const root = dirname(f.path);
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', root, ...args], {
      encoding: 'utf8',
    }).trim();
  await writeFile(join(root, 'SOUL.md'), 'Plain style\n');
  await writeFile(join(root, 'WORDING.md'), 'Old wording\n');
  git('init', '-q');
  git('add', 'SOUL.md', 'WORDING.md');
  git(
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.test',
    'commit',
    '-qm',
    'Initial guidelines',
  );
  await writeFile(join(root, 'unrelated.txt'), 'Keep staged\n');
  git('add', 'unrelated.txt');

  await f.platform.emit(inbound('previous', 'Hello'));
  await f.gateway.idle();
  await f.platform.emit(
    inbound('workspace-edit', 'Update workspace guidelines'),
  );
  await f.gateway.idle();
  assert.equal((results[0] as { pending: boolean }).pending, true);
  assert.equal(requests[1]?.resumeSessionId, 'workspace-edit-1');
  const cards = f.platform.sent.filter(({ buttons }) => buttons);
  assert.equal(cards.length, 1);
  const [card] = cards;
  assert.ok(card?.buttons);
  const listed =
    'Edit files: Refresh workspace guidelines\n' +
    'AGENTS.md (new file)\n\n' +
    'Follow the new workspace policy.\n\n' +
    'SOUL.md\n\n' +
    'Before: Plain style\n' +
    'After: Warm style\n\n' +
    'WORDING.md (delete this file)\n\n' +
    'skills/formatting/SKILL.md (new file)\n\n' +
    '---\nname: formatting\ndescription: Format replies.\n---\nUse headings.';
  // The card lists each place as its original and new text, stops between
  // places when the rest does not fit, and counts what it left out.
  assert.equal(
    card.text,
    'Approval requested: Change workspace guidelines\n' +
      'Location: Private chat\n' +
      'Scope: Global\n' +
      'Full content: in the messages above\n' +
      'Content:\n' +
      listed +
      '\n\n1 more change',
  );
  assert.equal(card.entities, undefined);
  assert.deepEqual(
    card.buttons.map(({ label }) => label),
    ['Approve', 'Deny'],
  );
  // Without file uploads, every place arrives as text right before the card.
  const full = f.platform.sent[f.platform.sent.indexOf(card) - 1];
  assert.equal(full?.approval, true);
  assert.equal(full.buttons, undefined);
  assert.equal(
    full.text,
    listed + '\n\nreferences/team/guide (new file)\n\n' + reference.trimEnd(),
  );
  assert.equal(await readFile(join(root, 'SOUL.md'), 'utf8'), 'Plain style\n');
  await assert.rejects(readFile(join(root, 'AGENTS.md')), { code: 'ENOENT' });
  const [approval] = f.store.listApprovals();
  assert.ok(approval);
  // The records keep the unified diffs.
  const task = await f.gateway.admin.task(approval.taskId);
  assert.match(
    task?.task.tools.find(({ name }) => name === 'workspace.edit')?.diff ?? '',
    /\+End of the diff$/,
  );

  await f.platform.emit(
    inbound('before-approval', 'Another turn before approval'),
  );
  await f.gateway.idle();
  assert.ok(f.store.getSession(chat, 'test')?.instructionsHash);

  await f.platform.emit({
    type: 'callback',
    chatId: card.chatId,
    callbackId: card.buttons[0]!.id,
    messageId: card.messageId,
    userId: 'owner',
  });
  await f.gateway.idle();
  assert.equal(
    await readFile(join(root, 'AGENTS.md'), 'utf8'),
    'Follow the new workspace policy.\n',
  );
  assert.equal(await readFile(join(root, 'SOUL.md'), 'utf8'), 'Warm style\n');
  assert.equal(
    await readFile(join(root, 'references/team/guide'), 'utf8'),
    reference,
  );
  assert.match(
    await readFile(join(root, 'skills/formatting/SKILL.md'), 'utf8'),
    /Use headings/,
  );
  await assert.rejects(readFile(join(root, 'WORDING.md')), { code: 'ENOENT' });
  assert.equal(
    f.platform.sent.at(-1)?.text,
    'Applied\\: `AGENTS.md`\\, `SOUL.md`\\, `WORDING.md`\\, `skills/formatting/SKILL.md`\\, `references/team/guide`\\.',
  );
  assert.equal(f.platform.sent.at(-1)?.format, 'markdown');
  assert.equal(
    git('show', '-s', '--format=%s%n%an%n%ae'),
    'docs(workspace): Refresh workspace guidelines\nowner\nnative+owner@tsugimori.invalid',
  );
  assert.deepEqual(git('show', '--format=', '--name-only').split('\n'), [
    'AGENTS.md',
    'SOUL.md',
    'WORDING.md',
    'references/team/guide',
    'skills/formatting/SKILL.md',
  ]);
  assert.equal(git('diff', '--cached', '--name-only'), 'unrelated.txt');
  const span = f.trace.recent.find(({ name }) => name === 'workspace.edit');
  assert.equal(span?.attrs.approvalId, approval.id);
  assert.equal(span?.attrs.commitSha, git('rev-parse', 'HEAD'));
  assert.match(String(span?.attrs.paths), /AGENTS\.md/);
  assert.doesNotMatch(JSON.stringify(span), /Warm style|End of the diff/);

  await f.platform.emit(inbound('next', 'Next turn'));
  await f.gateway.idle();
  assert.equal(requests.at(-1)?.resumeSessionId, undefined);
  assert.match(
    requests
      .at(-1)
      ?.context.filter(isStableInstruction)
      .map(({ content }) => content)
      .join('\n') ?? '',
    /Follow the new workspace policy/,
  );
  assert.ok(
    f.trace.recent.some(
      ({ name, attrs }) =>
        name === 'session.reset' && attrs.reason === 'instructions_changed',
    ),
  );
});

test('rules.write cards and their full content hide secrets, workspace.edit cards do not, and writes keep the original text', async (t) => {
  const secret = 'fixture-card-secret-value';
  const paragraph = `Call the API with ${secret}. Keep replies short.`;
  const rule = `${paragraph}\n\nOther advice.\n`;
  const newRule =
    `${paragraph.replace('short', 'brief')}\n\nOther advice.\n` +
    `Notes ${'x'.repeat(4000)} with ${secret}.\n`;
  const key = `Use the key ${secret} for the API.\n`;
  const swapped = 'Use the key sk-new-fixture-token for the API.\n';
  const f = await fixture(
    t,
    async function* (request) {
      const prompt = request.context.at(-1)!.content;
      if (prompt === 'write rule')
        await request.tools
          .find(({ name }) => name === 'rules.write')!
          .run({ path: 'rules/api.md', text: newRule });
      if (prompt === 'swap secret')
        await request.tools
          .find(({ name }) => name === 'rules.write')!
          .run({ path: 'rules/key.md', text: swapped });
      if (prompt === 'edit soul')
        await request.tools
          .find(({ name }) => name === 'workspace.edit')!
          .run({
            summary: 'Shorter replies',
            changes: [
              {
                path: 'SOUL.md',
                edits: [
                  { old: 'Keep replies short.', new: 'Keep replies brief.' },
                ],
              },
            ],
          });
      yield { type: 'text.final', text: 'Done' };
    },
    true,
    { credentials: { FIXTURE_CARD_SECRET: secret } },
  );
  const group = { chatKind: 'group' as const };
  await f.platform.emit(inbound('allow', '/allowlist add', group));
  await f.gateway.idle();
  const workdir = join(dirname(f.path), 'chats', adapterId, chat.chatId);
  await mkdir(join(workdir, 'rules'), { recursive: true });
  await writeFile(join(workdir, 'rules', 'api.md'), rule);
  await writeFile(join(dirname(f.path), 'SOUL.md'), paragraph + '\n');
  const { sent } = f.platform;

  let before = sent.length;
  await f.platform.emit(
    inbound('write', 'write rule', {
      ...group,
      userId: 'member',
      mentionsBot: true,
    }),
  );
  await f.gateway.idle();
  const card = sent.slice(before).find(({ buttons }) => buttons);
  assert.ok(card);
  // The card, its context and the full content sent before it hide the secret.
  const delivered = sent
    .slice(before, sent.indexOf(card) + 1)
    .map(({ text }) => text)
    .join('\n');
  assert.match(
    card.text,
    /Call the API with \[redacted\]\. Keep replies short\./,
  );
  assert.match(delivered, /Context\nChange 1\nCall the API with \[redacted\]/);
  assert.doesNotMatch(delivered, new RegExp(secret));
  await f.platform.emit({
    type: 'callback',
    chatId: card.chatId,
    messageId: card.messageId,
    callbackId: card.buttons![0]!.id,
    userId: 'owner',
  });
  await f.gateway.idle();
  assert.equal(
    await readFile(join(workdir, 'rules', 'api.md'), 'utf8'),
    newRule,
  );

  // A change that only swaps a secret still shows as a place, and approving
  // it writes the original text.
  await writeFile(join(workdir, 'rules', 'key.md'), key);
  before = sent.length;
  await f.platform.emit(
    inbound('swap', 'swap secret', {
      ...group,
      userId: 'member',
      mentionsBot: true,
    }),
  );
  await f.gateway.idle();
  const swap = sent.slice(before).find(({ buttons }) => buttons);
  assert.ok(swap);
  assert.ok(
    swap.text.endsWith(
      'Content:\nEdit rule file\nrules/key.md\n\n' +
        'Before: Use the key [redacted] for the API.\n' +
        'After: Use the key [redacted] for the API. (changed content redacted)',
    ),
    swap.text,
  );
  await f.platform.emit({
    type: 'callback',
    chatId: swap.chatId,
    messageId: swap.messageId,
    callbackId: swap.buttons![0]!.id,
    userId: 'owner',
  });
  await f.gateway.idle();
  assert.equal(
    await readFile(join(workdir, 'rules', 'key.md'), 'utf8'),
    swapped,
  );

  // The owner's workspace edit card shows the same text as written.
  before = sent.length;
  await f.platform.emit(inbound('soul', 'edit soul'));
  await f.gateway.idle();
  const edit = sent.slice(before).find(({ buttons }) => buttons);
  assert.ok(edit);
  assert.ok(edit.text.endsWith('Change 1\n' + paragraph), edit.text);
});

test('a card that redaction makes longer than 3,500 characters drops its context first, lists every place, and is split with the buttons last', async (t) => {
  // A short secret becomes the longer "[redacted]", so the redacted card is
  // longer than the original text that decided which places fit.
  const secret = 'k3y9';
  const redact = secretRedactor({ config: {} as Config }, [secret]);
  const count = 60;
  const before =
    Array.from(
      { length: count },
      (_, index) => `Item ${index} uses ${secret}.`,
    ).join('\n\n') + '\n';
  const after = before.replaceAll(secret, 'sk-zz');
  const plain = changeCard({
    files: [{ path: 'rules/keys.md', before, after }],
    locale: 'en',
    noun: 'rule',
  });
  assert.ok(plain.description.text.length <= approvalContentLimit);
  const card = changeCard({
    context: true,
    files: [{ path: 'rules/keys.md', before, after }],
    locale: 'en',
    noun: 'rule',
    redact,
  });
  assert.ok(card.preview);
  // No place moves into a count: all are on the card, and only the context
  // points to the full content.
  assert.doesNotMatch(card.preview.text, /more change/);
  assert.equal(
    card.preview.text.split(' (changed content redacted)').length - 1,
    count,
  );
  assert.ok(card.preview.text.endsWith('\n\n(context in the .txt above)'));
  // The context and numbers go before anything is split; the full content
  // keeps them.
  assert.doesNotMatch(card.preview.text, /^Change \d+$|\n\nContext\n/m);
  assert.equal(card.preview.quotes, undefined);
  assert.match(card.description.text, /^Change 1$/m);
  assert.match(card.description.text, /\n\nContext\n/);
  assert.ok(card.preview.text.length > 4096);
  assert.doesNotMatch(card.preview.text, new RegExp(secret));

  const store = await migratedStore();
  t.after(() => store.close());
  const prompt = approvalPrompt({
    chat,
    locale: 'en',
    mentionSyntax: undefined,
    request: {
      action: 'rules.write',
      resource: { type: 'path', path: '/workspace/rules/keys.md' },
      ...card,
    },
    store,
    useButtons: true,
    workspace: '/workspace',
  });
  const calls: Record<string, unknown>[] = [];
  let nextId = 1;
  const telegram = new TelegramAdapter(
    {
      async fetch(input, init) {
        const method = String(input).split('/').at(-1)!;
        const ok = (result: unknown) => Response.json({ ok: true, result });
        if (method === 'getMe') return ok({ id: 42, username: 'card_bot' });
        if (method === 'getUpdates')
          return delay(60_000, ok([]), { signal: init?.signal ?? undefined });
        calls.push(JSON.parse(String(init?.body)));
        return ok({ message_id: nextId++ });
      },
    },
    adapterId,
    '1:fake',
  );
  await telegram.start({ emit: async () => {} });
  t.after(() => telegram.stop());
  await telegram.send({
    approval: true,
    chatId: '-1001',
    text: prompt.text,
    entities: prompt.entities.length ? prompt.entities : undefined,
    parseTextMentions: false,
    buttons: [
      { id: 'approval:once:a', label: 'Approve' },
      { id: 'approval:deny:a', label: 'Deny' },
    ],
  });
  assert.ok(calls.length > 1);
  assert.equal(calls.map(({ text }) => text).join(''), prompt.text);
  assert.ok(calls.slice(0, -1).every(({ reply_markup }) => !reply_markup));
  assert.ok(calls.at(-1)?.reply_markup);
});

test('a card with collapsed context that the platform splits keeps the context whole in one message', async (t) => {
  // A long path in the card header makes the card longer than one Telegram
  // message, while its content with context still fits in 3,500 characters.
  const path = 'rules/' + 'long-folder/'.repeat(90) + 'tone.md';
  const before = Array.from(
    { length: 6 },
    (_, index) =>
      `Paragraph ${index} opens here. ` +
      'It keeps a steady tone. '.repeat(8) +
      'It ends here.',
  ).join('\n\n');
  const after = before.replaceAll('opens here', 'starts here');
  const card = changeCard({
    context: true,
    files: [{ path, before, after }],
    locale: 'en',
    noun: 'rule',
  });
  assert.equal(card.preview, undefined);
  const [quote] = card.description.quotes ?? [];
  assert.ok(quote);
  const store = await migratedStore();
  t.after(() => store.close());
  const prompt = approvalPrompt({
    chat,
    collapsible: true,
    locale: 'en',
    mentionSyntax: undefined,
    request: {
      action: 'rules.write',
      resource: { type: 'path', path: '/workspace/' + path },
      ...card,
    },
    store,
    useButtons: true,
    workspace: '/workspace',
  });
  const quoted = card.description.text.slice(
    quote.offset,
    quote.offset + quote.length,
  );
  const calls: {
    entities?: { length: number; type: string }[];
    reply_markup?: unknown;
    text: string;
  }[] = [];
  let nextId = 1;
  const telegram = new TelegramAdapter(
    {
      async fetch(input, init) {
        const method = String(input).split('/').at(-1)!;
        const ok = (result: unknown) => Response.json({ ok: true, result });
        if (method === 'getMe') return ok({ id: 42, username: 'card_bot' });
        if (method === 'getUpdates')
          return delay(60_000, ok([]), { signal: init?.signal ?? undefined });
        calls.push(JSON.parse(String(init?.body)));
        return ok({ message_id: nextId++ });
      },
    },
    adapterId,
    '1:fake',
  );
  await telegram.start({ emit: async () => {} });
  t.after(() => telegram.stop());
  await telegram.send({
    approval: true,
    chatId: '-1001',
    text: prompt.text,
    entities: prompt.entities,
    parseTextMentions: false,
    buttons: [
      { id: 'approval:once:a', label: 'Approve' },
      { id: 'approval:deny:a', label: 'Deny' },
    ],
  });
  assert.ok(prompt.text.length > 4096);
  assert.ok(calls.length > 1);
  assert.equal(calls.map(({ text }) => text).join(''), prompt.text);
  assert.ok(calls.slice(0, -1).every(({ reply_markup }) => !reply_markup));
  assert.ok(calls.at(-1)?.reply_markup);
  // The collapsed section is one entity in one message, never cut.
  const quotes = calls.flatMap(({ entities = [], text }) =>
    entities
      .filter(({ type }) => type === 'expandable_blockquote')
      .map((entity) => ({ entity, text })),
  );
  assert.equal(quotes.length, 1);
  assert.equal(quotes[0]!.entity.length, quoted.length);
  assert.ok(quotes[0]!.text.includes(quoted));
});

test('a workspace.edit card collapses its context only where the card platform declares it can', async (t) => {
  const paragraph = 'Lead with the result. Keep replies short.';
  const f = await fixture(t, async function* (request) {
    await request.tools
      .find(({ name }) => name === 'workspace.edit')!
      .run({
        summary: 'Shorter replies',
        changes: [
          {
            path: 'SOUL.md',
            edits: [{ old: 'Keep replies short.', new: 'Keep replies brief.' }],
          },
        ],
      });
    yield { type: 'text.final', text: 'Done' };
  });
  await writeFile(join(dirname(f.path), 'SOUL.md'), paragraph + '\n');
  const { platform, sent } = f.platform;
  const content =
    'Content:\nEdit workspace guideline: Shorter replies\nSOUL.md\n\n' +
    'Change 1\nBefore: Keep replies short.\nAfter: Keep replies brief.\n\n' +
    'Context\n';
  const quoted = 'Change 1\n' + paragraph;
  for (const collapsible of [true, false]) {
    platform.capabilities.collapsibleText = collapsible || undefined;
    const before = sent.length;
    await f.platform.emit(inbound(`edit-${collapsible}`, 'Edit'));
    await f.gateway.idle();
    const card = sent.slice(before).find(({ buttons }) => buttons);
    assert.ok(card);
    assert.ok(card.text.endsWith('\n' + content + quoted), card.text);
    assert.deepEqual(
      card.entities?.filter(({ type }) => type === 'expandableQuote') ?? [],
      collapsible
        ? [
            {
              type: 'expandableQuote',
              offset: card.text.length - quoted.length,
              length: quoted.length,
            },
          ]
        : [],
    );
  }
});

test('workspace.edit sends every change before a shortened card, and cancels the approval when it cannot be sent', async (t) => {
  const results: unknown[] = [];
  const f = await fixture(t, async function* (request) {
    const summary = request.context.at(-1)?.content ?? '';
    results.push(
      await request.tools
        .find(({ name }) => name === 'workspace.edit')!
        .run({
          summary,
          changes: [
            {
              path: 'AGENTS.md',
              text:
                summary === 'Short edit' ? 'Short\n' : 'line\n'.repeat(2_000),
            },
          ],
        })
        .catch((error: unknown) => error),
    );
    yield { type: 'text.final', text: 'Done' };
  });
  const { platform, sent } = f.platform;
  const files: Parameters<NonNullable<PlatformAdapter['sendFile']>>[0][] = [];
  let rejectUpload = false;
  platform.capabilities.files = { maxBytes: 1024 ** 2 };
  platform.sendFile = async (upload) => {
    if (rejectUpload) throw new Error('Upload rejected');
    files.push(upload);
    const messageId = 'file-' + files.length;
    sent.push({ chatId: upload.chatId, text: '[file]', messageId });
    return { messageId };
  };

  await f.platform.emit(inbound('long-edit', 'Long edit'));
  await f.gateway.idle();
  const card = sent.find(({ buttons }) => buttons);
  assert.ok(card);
  assert.equal(sent[sent.indexOf(card) - 1]?.messageId, 'file-1');
  assert.match(card.text, /^Full content: attached file above$/m);
  // A first place longer than a card shows its start at a line break and
  // points to the full content instead of being counted.
  const head = 'Add workspace guideline: Long edit\nAGENTS.md (new file)\n\n';
  const note = '(full content in the .txt above)';
  const lines = Math.floor(
    (approvalContentLimit - 32 - head.length - note.length) / 5,
  );
  assert.ok(
    card.text.endsWith(
      '\nContent:\n' + head + 'line\n'.repeat(lines).trimEnd() + '\n' + note,
    ),
  );
  const [approval] = f.store.listApprovals();
  assert.equal(approval?.status, 'pending');
  const [file] = files;
  assert.equal(
    file?.file.name,
    `workspace-edit-${approval.id.slice(0, 8)}.txt`,
  );
  assert.equal(file.file.mime, 'text/plain');
  assert.equal(
    Buffer.from(file.file.bytes).toString('utf8'),
    'Add workspace guideline: Long edit\nAGENTS.md (new file)\n\n' +
      'line\n'.repeat(2_000).trimEnd(),
  );

  let start = sent.length;
  await f.platform.emit(inbound('short-edit', 'Short edit'));
  await f.gateway.idle();
  assert.equal(files.length, 1);
  const short = sent.slice(start).filter(({ approval }) => approval);
  assert.equal(short.length, 1);
  assert.ok(short[0]?.buttons);
  assert.ok(
    short[0].text.endsWith(
      '\nContent:\nAdd workspace guideline: Short edit\nAGENTS.md (new file)\n\nShort',
    ),
  );
  assert.doesNotMatch(short[0].text, /Full content/);

  rejectUpload = true;
  start = sent.length;
  await f.platform.emit(inbound('failed-edit', 'Long edit'));
  await f.gateway.idle();
  const failure = results.at(-1);
  assert.ok(failure instanceof ToolFailure);
  assert.match(failure.message, /could not be sent.*approval was cancelled/);
  assert.equal(
    sent.slice(start).some(({ buttons }) => buttons),
    false,
  );
  const approvals = f.store.listApprovals();
  assert.equal(approvals.length, 3);
  assert.deepEqual(approvals.map(({ status }) => status).sort(), [
    'cancelled',
    'pending',
    'pending',
  ]);
  const logged = f.logs.find(
    ({ event }) => event === 'approval.full_content_failed',
  );
  assert.equal(logged?.kind, 'file');
  assert.match(logged.error ?? '', /Upload rejected/);
});

test('workspace.edit rejects members, global operators, and invalid changes before sending a card', async (t) => {
  const runChecks = async (request: AgentRequest) => {
    const tool = request.tools.find(({ name }) => name === 'workspace.edit')!;
    const invoke = (changes: unknown[], summary = 'Update guidelines') =>
      tool.run({ changes, summary });
    const message = request.context.at(-1)?.content;
    if (message === 'Request an edit') {
      await invoke([{ path: 'AGENTS.md', text: 'Proposed guidelines' }]);
      return;
    }
    if (message === 'Try to edit') {
      await assert.rejects(
        tool.run({}),
        (error) =>
          error instanceof ToolFailure && /Only the owner/.test(error.message),
      );
      await assert.rejects(
        invoke([{ path: 'AGENTS.md', text: 'Changed' }]),
        /Only the owner/,
      );
      return;
    }
    for (const path of [
      '/AGENTS.md',
      'references/../AGENTS.md',
      'references/./guide',
      'references/.guide',
      'tsugimori.json',
      '.config/permissions.json',
      'data/file',
      'chats/file',
      'agents/file',
      'memory/file',
      'runtime/file',
      'platforms/telegram.md',
      'platform-guides/instance/guide.md',
      'platform-guides/file.txt',
      '.gitignore',
      '.git/config',
      'rules/global.md',
      'references/link/guide',
      'references/symlink',
      'references/non-utf8',
      'references/oversized',
    ]) {
      await assert.rejects(
        invoke([{ path, text: 'New' }]),
        (error) => error instanceof ToolFailure && error.message.includes(path),
      );
    }
    await assert.rejects(
      invoke([{ path: 'AGENTS.md', text: 'é'.repeat(500_001) }]),
      /1 MB/,
    );
    await assert.rejects(
      invoke([{ path: 'skills/example/SKILL.md', text: 'No frontmatter' }]),
      /YAML frontmatter/,
    );
    await assert.rejects(
      invoke([{ path: 'SOUL.md', edits: [{ old: 'bright', new: 'new' }] }]),
      /SOUL\.md.*edit 1.*more than once/,
    );
    await assert.rejects(
      invoke([
        {
          path: 'SOUL.md',
          edits: [
            { old: 'bright bright', new: 'short' },
            { old: 'bright', new: 'new' },
          ],
        },
      ]),
      /SOUL\.md.*edit 2.*not found/,
    );
    await assert.rejects(
      invoke([
        { path: 'AGENTS.md', text: 'New' },
        { path: 'AGENTS.md', delete: true },
      ]),
      /Duplicate.*AGENTS\.md/,
    );
    await assert.rejects(
      invoke([{ path: 'AGENTS.md', text: 'New', delete: true }]),
      /Invalid tool arguments/,
    );
    await assert.rejects(
      invoke([{ path: 'AGENTS.md', text: 'New' }], 'Two\nlines'),
      /one-line summary/,
    );
  };
  let checked = 0;
  const f = await fixture(t, async function* (request) {
    await runChecks(request);
    checked++;
    yield { type: 'text.final', text: 'Checked' };
  });
  const root = dirname(f.path);
  await writeFile(join(root, 'SOUL.md'), 'bright bright\n');
  await mkdir(join(root, 'references'));
  await symlink(root, join(root, 'references/link'));
  await symlink(join(root, 'SOUL.md'), join(root, 'references/symlink'));
  await writeFile(join(root, 'references/non-utf8'), Buffer.from([0xff]));
  await writeFile(join(root, 'references/oversized'), 'a'.repeat(1_000_001));

  const group = {
    chatKind: 'group' as const,
    chatId: 'edit-room',
    mentionsBot: true,
  };
  await f.platform.emit(inbound('allow-edit-group', '/allowlist add', group));
  await f.platform.emit(
    inbound('try-member', 'Try to edit', { ...group, userId: 'alice' }),
  );
  await f.gateway.idle();
  await f.platform.emit(
    inbound(
      'grant-edit',
      '/operator chat add --global alice rules approvals',
      group,
    ),
  );
  await f.platform.emit(
    inbound('try-operator', 'Try to edit', { ...group, userId: 'alice' }),
  );
  await f.gateway.idle();
  await f.platform.emit(inbound('try-invalid', 'Try invalid changes'));
  await f.gateway.idle();
  assert.equal(checked, 3);
  assert.equal(
    f.platform.sent.some(({ approval }) => approval),
    false,
  );
  assert.deepEqual(f.store.listApprovals(), []);

  await f.platform.emit(inbound('owner-edit', 'Request an edit', group));
  await f.gateway.idle();
  const card = f.platform.sent.find(({ approval }) => approval);
  assert.ok(card?.buttons);
  assert.equal(card.chatId, chat.chatId);
  await f.platform.emit({
    type: 'callback',
    chatId: card.chatId,
    messageId: card.messageId,
    callbackId: card.buttons[0]!.id,
    userId: 'alice',
  });
  assert.equal(
    f.store.findApprovalByPrompt(chat, card.messageId)?.status,
    'pending',
  );
  await assert.rejects(readFile(join(root, 'AGENTS.md')), { code: 'ENOENT' });
});

test('workspace.edit applies only fresh approvals, including after restart, without initializing Git', async (t) => {
  const f = await fixture(
    t,
    async function* (request) {
      await request.tools
        .find(({ name }) => name === 'workspace.edit')!
        .run({
          summary: 'Update workspace guidelines',
          changes: [
            { path: 'SOUL.md', text: 'New soul\n' },
            { path: 'references/nested/guide', text: 'New reference\n' },
          ],
        });
    },
    true,
    { durable: true },
  );
  const root = dirname(f.path);
  const request = async (id: string) => {
    await f.platform.emit(inbound(id, 'Update guides'));
    await f.gateway.idle();
    const card = f.platform.sent.findLast(({ approval }) => approval);
    assert.ok(card?.buttons);
    return card;
  };
  const press = (
    card: Awaited<ReturnType<typeof request>>,
    approve: boolean,
    platform = f.platform,
    userId = 'owner',
  ) =>
    platform.emit({
      type: 'callback',
      chatId: card.chatId,
      callbackId: card.buttons![approve ? 0 : 1]!.id,
      messageId: card.messageId,
      userId,
    });
  const unchanged = async () => {
    assert.equal(await readFile(join(root, 'SOUL.md'), 'utf8'), 'Old soul\n');
    assert.equal(
      await readFile(join(root, 'references/nested/guide'), 'utf8'),
      'Hand edited\n',
    );
  };

  await writeFile(join(root, 'SOUL.md'), 'Old soul\n');
  const stale = await request('stale-edit');
  await mkdir(join(root, 'references/nested'), { recursive: true });
  await writeFile(join(root, 'references/nested/guide'), 'Hand edited\n');
  await press(stale, true);
  await f.gateway.idle();
  await unchanged();
  assert.match(
    f.platform.sent.at(-1)?.text ?? '',
    /stale.*references\/nested\/guide/,
  );

  const denied = await request('denied-edit');
  await press(denied, false);
  await f.gateway.idle();
  await unchanged();
  assert.equal(
    f.store.findApprovalByPrompt(chat, denied.messageId)?.status,
    'denied',
  );

  const pending = await request('restart-edit');
  await press(pending, true, f.platform, 'member');
  assert.equal(
    f.store.findApprovalByPrompt(chat, pending.messageId)?.status,
    'pending',
  );
  await f.gateway.stop();
  const store = new SqliteStore(f.dbPath);
  const platform = createPlatform('restarted');
  const gateway = new Gateway({
    log: () => {},
    registry: new PluginRegistry([
      { name: 'test', adapters: { fake: () => platform.platform } },
    ]),
    store,
    workspace: root,
  });
  try {
    await f.configure(false);
    await gateway.start();
    await press(pending, true, platform);
    await gateway.idle();
    assert.equal(await readFile(join(root, 'SOUL.md'), 'utf8'), 'New soul\n');
    assert.equal(
      await readFile(join(root, 'references/nested/guide'), 'utf8'),
      'New reference\n',
    );
    assert.equal(
      platform.sent.at(-1)?.text,
      'Applied\\: `SOUL.md`\\, `references/nested/guide`\\.',
    );
    await assert.rejects(realpath(join(root, '.git')), { code: 'ENOENT' });
  } finally {
    await gateway.stop();
    store.close();
  }
});

test('system.configure changes allowed settings after the owner approves and rejects owner-only settings', async (t) => {
  const results: unknown[] = [];
  const f = await fixture(
    t,
    async function* (request) {
      const tool = request.tools.find(
        ({ name }) => name === 'system.configure',
      )!;
      const text = request.context.at(-1)!.content;
      try {
        results.push(
          await tool.run(
            text === 'owner-only'
              ? {
                  summary: 'Change the owner',
                  changes: [{ path: ['owner', 'fake'], value: 'mallory' }],
                }
              : {
                  summary: 'Use the new model everywhere',
                  changes: [
                    { path: ['agents', 'test', 'model'], value: 'second' },
                    { path: ['timezone'], value: 'Asia/Taipei' },
                  ],
                  clearChatOverrides: true,
                },
          ),
        );
      } catch (error) {
        results.push((error as Error).message);
      }
    },
    true,
    { approvalWaitMs: 50 },
  );
  f.store.setChatRoute(chat, { agentId: 'test', thinking: 'high' });
  await f.platform.emit(inbound('owner-only', 'owner-only'));
  await f.gateway.idle();
  assert.match(String(results.at(-1)), /owner\.fake.*Ask the owner/);
  assert.equal(f.platform.sent.filter(({ approval }) => approval).length, 0);

  await f.platform.emit(inbound('configure', 'configure'));
  await f.gateway.idle();
  const card = f.platform.sent.find(({ approval }) => approval);
  assert.ok(card?.buttons);
  assert.match(card.text, /agents\.test\.model: "first" → "second"/);
  assert.match(card.text, /timezone: .* → "Asia\/Taipei"/);
  assert.match(card.text, /Every chat: clear/);
  await f.platform.emit({
    type: 'callback',
    chatId: card.chatId,
    callbackId: card.buttons[0]!.id,
    messageId: card.messageId,
    userId: 'owner',
  });
  await f.gateway.idle();
  const saved = async () => JSON.parse(await readFile(f.path, 'utf8'));
  for (
    let attempt = 0;
    (await saved()).agents[0].model !== 'second';
    attempt++
  ) {
    assert.ok(attempt < 200, 'settings were not saved');
    await delay(10);
  }
  const config = await saved();
  assert.equal(config.timezone, 'Asia/Taipei');
  assert.equal(config.owner.fake, 'owner');
  await until(t, () => f.store.getChat(chat)?.agentId === null);
  assert.equal(f.store.getChat(chat)?.agentId, null);
  assert.equal(f.store.getChat(chat)?.thinking, null);
});

test('workspace.edit rolls back files already changed when a later rename fails', async (t) => {
  const f = await fixture(t, async function* (request) {
    await request.tools
      .find(({ name }) => name === 'workspace.edit')!
      .run({
        summary: 'Edit two guidelines',
        changes: [
          { path: 'AGENTS.md', delete: true },
          { path: 'SOUL.md', text: 'New soul\n' },
          { path: 'references/new/guide', text: 'New guide\n' },
        ],
      });
  });
  const root = dirname(f.path);
  await writeFile(join(root, 'AGENTS.md'), 'Old instructions\n');
  await writeFile(join(root, 'SOUL.md'), 'Old soul\n');
  await f.platform.emit(inbound('rollback-edit', 'Edit guidelines'));
  await f.gateway.idle();
  const card = f.platform.sent.find(({ approval }) => approval);
  assert.ok(card?.buttons);
  const rename = fs.renameSync;
  const fault = t.mock.method(
    fs,
    'renameSync',
    (...args: Parameters<typeof fs.renameSync>) => {
      if (String(args[1]).endsWith('/guide'))
        throw new Error('Simulated rename failure');
      return rename(...args);
    },
  );
  try {
    await f.platform.emit({
      type: 'callback',
      chatId: card.chatId,
      callbackId: card.buttons[0]!.id,
      messageId: card.messageId,
      userId: 'owner',
    });
    await f.gateway.idle();
  } finally {
    fault.mock.restore();
  }
  assert.equal(
    await readFile(join(root, 'AGENTS.md'), 'utf8'),
    'Old instructions\n',
  );
  assert.equal(await readFile(join(root, 'SOUL.md'), 'utf8'), 'Old soul\n');
  await assert.rejects(realpath(join(root, 'references/new')), {
    code: 'ENOENT',
  });
  assert.equal(
    f.platform.sent.at(-1)?.text,
    'The action could not be completed.',
  );
});

test('rules approval buttons require both items and revocation cancels the requester’s pending rule write', async (t) => {
  const ruleResults: unknown[] = [];
  const f = await fixture(t, async function* (request) {
    const path = request.context.at(-1)!.content;
    if (path === 'settings') {
      await request.tools
        .find(({ name }) => name === 'workspace.configure')!
        .run({ agent: { model: 'new' } });
    } else {
      ruleResults.push(
        await request.tools
          .find(({ name }) => name === 'rules.write')!
          .run({ path, text: 'rule' }),
      );
    }
  });
  const group = { chatKind: 'group' as const };
  const member = { ...group, userId: 'member', mentionsBot: true };
  const cards = () => f.platform.sent.filter(({ approval }) => approval);
  const press = (card: (typeof f.platform.sent)[number], userId: string) =>
    f.platform.emit({
      type: 'callback',
      chatId: card.chatId,
      messageId: card.messageId,
      callbackId: card.buttons![0]!.id,
      userId,
    });
  const workdir = join(dirname(f.path), 'chats', adapterId, chat.chatId);
  await f.platform.emit(
    inbound('allow-rules-approval', '/allowlist add', group),
  );
  await f.platform.emit(
    inbound('approvals-alone', '/operator chat add alice approvals', group),
  );
  await f.platform.emit(inbound('member-rule', 'rules/pending.md', member));
  await f.gateway.idle();
  assert.equal(cards().length, 1);
  const rulesSummary =
    'The chat rules or skills will be updated once confirmed.';
  assert.deepEqual(ruleResults, [
    {
      pending: true,
      summary: rulesSummary,
      instruction: pendingInstruction,
    },
  ]);
  assert.equal(f.platform.sent.at(-1)?.messageId, cards()[0]?.messageId);
  assert.equal(f.platform.sent.at(-1)?.replyTo, 'member-rule');
  await press(cards()[0]!, 'alice');
  assert.equal(f.store.listApprovals().at(0)?.status, 'pending');
  await f.platform.emit(
    inbound('add-rules-too', '/operator chat add alice rules', group),
  );
  await press(cards()[0]!, 'alice');
  await f.gateway.idle();
  assert.equal(
    await readFile(join(workdir, 'rules', 'pending.md'), 'utf8'),
    'rule',
  );
  assert.equal(f.store.listApprovals().at(0)?.decidedBy, 'alice');

  await f.platform.emit(inbound('member-settings', 'settings', member));
  await until(t, () => cards().length === 2);
  await press(cards()[1]!, 'alice');
  assert.equal(
    f.store
      .listApprovals()
      .find(({ action }) => action === 'workspace.configure')?.status,
    'pending',
  );
  await press(cards()[1]!, 'owner');
  await f.gateway.idle();
  assert.equal(
    f.store
      .listApprovals()
      .find(({ action }) => action === 'workspace.configure')?.decidedBy,
    'owner',
  );

  await f.platform.emit(
    inbound('member-revoked-rule', 'rules/revoked.md', member),
  );
  await until(t, () => cards().length === 3);
  await f.platform.emit(
    inbound(
      'grant-pending-member',
      '/operator chat add --global member rules',
      group,
    ),
  );
  await f.platform.emit(
    inbound(
      'revoke-pending-member',
      '/operator chat remove --global member rules',
      group,
    ),
  );
  await f.gateway.idle();
  await press(cards()[2]!, 'owner');
  assert.ok(
    f.store.listApprovals().some(({ status }) => status === 'cancelled'),
  );
  await assert.rejects(readFile(join(workdir, 'rules', 'revoked.md')), {
    code: 'ENOENT',
  });
});

for (const locale of ['en', 'zh-TW'] as const) {
  test(
    `rules.write and workspace.write cards list each changed place, keep their buttons and expiry, and write the requested text (${locale})`,
    { timeout: 20_000 },
    async (t) => {
      // The scheduler that expires approvals reads the clock it started with.
      const clock = Date.now.bind(Date);
      let skew = 0;
      t.mock.method(Date, 'now', () => clock() + skew);
      const rule =
        'Lead with the result. Keep replies short.\n\n- Use labels.\n';
      const newRule =
        'Lead with the result and the next step. Keep replies short.\n\n- Use labels.\n';
      const config = '{\n  "a": 1,\n  "b": 2\n}\n';
      const steps = Array.from(
        { length: 60 },
        (_, index) => `Step ${index} ${'z'.repeat(90)}.`,
      );
      const long = steps.join(' ') + '\n';
      const requests: Record<string, [string, Record<string, unknown>]> = {
        'replace rule': [
          'rules.write',
          { path: 'rules/tone.md', text: newRule },
        ],
        'delete rule': ['rules.write', { path: 'rules/tone.md', delete: true }],
        'edit config': [
          'workspace.write',
          { path: 'config.json', text: config.replace('2', '3') },
        ],
        'write long note': ['workspace.write', { path: 'long.md', text: long }],
      };
      const f = await fixture(
        t,
        async function* (request) {
          const call = requests[request.context.at(-1)!.content];
          if (!call) return;
          await request.tools
            .find(({ name }) => name === call[0])!
            .run(call[1]);
        },
        true,
        { locale },
      );
      const group = { chatKind: 'group' as const };
      const member = { ...group, userId: 'member', mentionsBot: true };
      await f.platform.emit(inbound('allow-cards', '/allowlist add', group));
      await f.gateway.idle();
      const workdir = join(dirname(f.path), 'chats', adapterId, chat.chatId);
      await mkdir(join(workdir, 'rules'), { recursive: true });
      await writeFile(join(workdir, 'rules', 'tone.md'), rule);
      await writeFile(join(workdir, 'config.json'), config);
      const m = approvalMessages(locale);
      const ask = async (id: string, text: string) => {
        const before = f.platform.sent.length;
        await f.platform.emit(inbound(id, text, member));
        // A content write waits for the decision, so wait for the card only.
        await until(t, () =>
          f.platform.sent.slice(before).some(({ buttons }) => buttons),
        );
        const card = f.platform.sent
          .slice(before)
          .find(({ buttons }) => buttons);
        assert.ok(card?.buttons);
        assert.deepEqual(
          card.buttons.map(({ label }) => label),
          [m.buttons.approve, m.buttons.deny],
        );
        return card;
      };
      const press = async (
        card: (typeof f.platform.sent)[number],
        index: number,
      ) => {
        await f.platform.emit({
          type: 'callback',
          chatId: card.chatId,
          messageId: card.messageId,
          callbackId: card.buttons![index]!.id,
          userId: 'owner',
        });
        await f.gateway.idle();
      };
      const content = m.content + m.separator.trimEnd() + '\n';

      // Approving a replacement writes exactly the requested text.
      const replace = await ask('replace-rule', 'replace rule');
      assert.ok(
        replace.text.endsWith(
          content +
            (locale === 'en'
              ? 'Edit rule file\nrules/tone.md\n\nChange 1\nAfter “Lead with the result”, add: and the next step\n\n' +
                'Context\nChange 1\nLead with the result. Keep replies short.'
              : '修改規則檔\nrules/tone.md\n\n第 1 處\n在「Lead with the result」後面加上：and the next step\n\n' +
                '前後文\n第 1 處\nLead with the result. Keep replies short.'),
        ),
        replace.text,
      );
      await press(replace, 0);
      assert.equal(
        await readFile(join(workdir, 'rules', 'tone.md'), 'utf8'),
        newRule,
      );

      // Denying a deletion leaves the file alone.
      const remove = await ask('delete-rule', 'delete rule');
      assert.ok(
        remove.text.endsWith(
          content +
            (locale === 'en'
              ? 'Delete rule file\nrules/tone.md (delete this file)'
              : '刪除規則檔\nrules/tone.md（刪除這個檔案）'),
        ),
        remove.text,
      );
      await press(remove, 1);
      assert.equal(
        f.store.findApprovalByPrompt(chat, remove.messageId)?.status,
        'denied',
      );
      assert.equal(
        await readFile(join(workdir, 'rules', 'tone.md'), 'utf8'),
        newRule,
      );

      // A code file keeps code blocks, and expiry keeps them on the card.
      // Request it as if a day had passed, so it expires a moment from now.
      skew = 2_000 - 24 * 60 * 60_000;
      const edit = await ask('edit-config', 'edit config');
      skew = 0;
      assert.ok(
        edit.text.endsWith(
          content +
            (locale === 'en'
              ? 'Edit file\nconfig.json\n\nChange 1\nBefore:\n  "b": 2\nAfter:\n  "b": 3\n\n' +
                'Context\nChange 1\n' +
                config.trimEnd()
              : '修改檔案\nconfig.json\n\n第 1 處\n原本：\n  "b": 2\n改成：\n  "b": 3\n\n' +
                '前後文\n第 1 處\n' +
                config.trimEnd()),
        ),
        edit.text,
      );
      const blocks = edit.entities?.filter(({ type }) => type === 'pre');
      assert.deepEqual(
        blocks?.map(({ offset, length }) =>
          edit.text.slice(offset, offset + length),
        ),
        ['  "b": 2', '  "b": 3'],
      );
      const approval = f.store.findApprovalByPrompt(chat, edit.messageId);
      assert.ok(approval?.expiresAt);
      // Let the two seconds pass, so the next scheduler tick expires it.
      skew = 2_000;
      await until(t, () =>
        f.platform.feedback.some(
          ({ messageId, decision }) =>
            messageId === edit.messageId && decision === 'expired',
        ),
      );
      await f.gateway.idle();
      assert.equal(f.store.getApproval(approval.id)?.status, 'expired');
      assert.deepEqual(
        f.platform.feedback.find(
          ({ messageId }) => messageId === edit.messageId,
        )?.entities,
        blocks,
      );
      assert.equal(
        await readFile(join(workdir, 'config.json'), 'utf8'),
        config,
      );

      // A single new file longer than a card shows its start, the complete
      // content arrives before the card, and no place is counted.
      const before = f.platform.sent.length;
      const write = await ask('write-long-note', 'write long note');
      const head =
        locale === 'en'
          ? 'Add file\nlong.md (new file)\n\n'
          : '新增檔案\nlong.md（新檔案）\n\n';
      const note =
        locale === 'en'
          ? '(full content in the .txt above)'
          : '（完整內容見 .txt）';
      let start = '';
      for (const step of steps) {
        const next = start ? start + ' ' + step : step;
        if (
          next.length >
          approvalContentLimit - 32 - head.length - note.length - 1
        )
          break;
        start = next;
      }
      assert.ok(
        write.text.endsWith(content + head + start + '\n' + note),
        write.text,
      );
      assert.doesNotMatch(write.text, /more change|還有/);
      const fullContent = f.platform.sent
        .slice(before, f.platform.sent.indexOf(write))
        .map(({ text }) => text)
        .join('');
      assert.equal(fullContent, head + long.trimEnd());
    },
  );
}

test('operator content approval rechecks the symlink and grant as the write runs', async (t) => {
  let checkWrite: (() => Promise<void>) | undefined;
  let calls = 0;
  const f = await fixture(
    t,
    async function* (request) {
      const tool = request.tools.find(({ name }) => name === 'workspace.write');
      assert.ok(tool);
      await tool.run({ path: 'note.txt', text: 'new contents' });
    },
    true,
    {
      plugins: [
        {
          name: 'race-check',
          hooks: {
            'tool.before': {
              mode: 'sync',
              timeoutMs: 1_000,
              async run({ name }) {
                if (name === 'workspace.write' && ++calls % 2 === 0)
                  await checkWrite?.();
              },
            },
          },
        },
      ],
    },
  );
  const group = { chatKind: 'group' as const };
  const operator = { ...group, userId: 'alice' };
  await f.platform.emit(inbound('allow-content', '/allowlist add', group));
  await f.platform.emit(
    inbound('grant-content', '/operator chat add alice approvals', group),
  );
  const workdir = join(dirname(f.path), 'chats', adapterId, chat.chatId);
  const path = join(workdir, 'note.txt');
  const outside = join(dirname(f.path), 'outside.txt');
  await writeFile(outside, 'preserved');
  checkWrite = () => symlink(outside, path);
  async function approve(messageId: string, number: number) {
    await f.platform.emit(
      inbound(messageId, 'Write my note', { ...operator, mentionsBot: true }),
    );
    await until(
      t,
      () =>
        f.platform.sent.filter(({ approval }) => approval).length === number,
    );
    const card = f.platform.sent.filter(({ approval }) => approval).at(-1)!;
    assert.ok(card.text.split('\n').includes('Path: note.txt'));
    await until(t, () =>
      Boolean(f.store.findApprovalByPrompt(chat, card.messageId)),
    );
    assert.deepEqual(
      f.store.findApprovalByPrompt(chat, card.messageId)?.resource,
      {
        type: 'path',
        path: join(await realpath(workdir), 'note.txt'),
      },
    );
    await f.platform.emit({
      type: 'callback',
      chatId: chat.chatId,
      messageId: card.messageId,
      callbackId: card.buttons![0]!.id,
      userId: 'alice',
    });
    await f.gateway.idle();
  }
  await approve('write-race', 1);
  assert.equal(await readFile(outside, 'utf8'), 'preserved');
  assert.equal(await readFile(path, 'utf8'), 'preserved');
  await rm(path);
  checkWrite = undefined;
  await approve('write-allowed', 2);
  assert.equal(await readFile(path, 'utf8'), 'new contents');
  await writeFile(path, 'preserved after revocation');
  checkWrite = () =>
    writeFile(join(workdir, '.config', 'permissions.json'), '{"grants":[]}');
  await approve('revoked-at-write', 3);
  assert.equal(await readFile(path, 'utf8'), 'preserved after revocation');
  await f.trace.flush();
  assert.ok(
    f.trace.recent.some(
      ({ name, attrs }) =>
        name === 'approval.operator' &&
        attrs.userId === 'alice' &&
        attrs.action === 'workspace.write',
    ),
  );
});

test('withdrawing a pending schedule closes its approval card', async (t) => {
  const f = await fixture(t, async function* (request) {
    const action = request.context.at(-1)?.content;
    const tool = (name: string) =>
      request.tools.find((entry) => entry.name === name)!;
    if (action === 'new schedule')
      await tool('schedule.create').run({
        action: { kind: 'message', text: 'Recurring group reminder' },
        trigger: { kind: 'interval', at: Date.now() + 60_000, minutes: 30 },
      });
    else if (action === 'withdraw')
      await tool('schedule.cancel').run({ id: withdrawId });
  });
  let withdrawId = '';
  const group = { chatKind: 'group' as const };
  const member = { ...group, userId: 'creator', mentionsBot: true };
  await f.platform.emit(inbound('allow-withdraw', '/allowlist add', group));
  await f.platform.emit(inbound('create-withdraw', 'new schedule', member));
  await until(t, () => f.platform.sent.some(({ approval }) => approval));
  const card = f.platform.sent.find(({ approval }) => approval)!;
  await until(t, () =>
    Boolean(f.store.findApprovalByPrompt(chat, card.messageId)),
  );
  const pending = f.store.findApprovalByPrompt(chat, card.messageId)!;
  assert.equal(pending.continuation?.kind, 'schedule');
  if (pending.continuation?.kind === 'schedule')
    withdrawId = pending.continuation.change.schedule.id;
  await f.platform.emit(inbound('cancel-withdraw', 'withdraw', member));
  await f.gateway.idle();
  assert.equal(f.store.getApproval(pending.id)?.status, 'cancelled');
  const closed = f.platform.feedback.find(
    ({ messageId }) => messageId === card.messageId,
  );
  assert.equal(closed?.decision, 'cancelled');
  assert.equal(closed?.decisionText, '🚫 Withdrawn');
  assert.equal(f.store.listSchedules(chat).length, 0);
});

test('/allowlist remove closes the cards of cancelled approvals', async (t) => {
  const f = await fixture(t, async function* (request) {
    if (request.context.at(-1)?.content !== 'new schedule') return;
    await request.tools
      .find(({ name }) => name === 'schedule.create')!
      .run({
        action: { kind: 'message', text: 'Recurring group reminder' },
        trigger: { kind: 'interval', at: Date.now() + 60_000, minutes: 30 },
      });
  });
  const group = { chatKind: 'group' as const };
  const member = { ...group, userId: 'creator', mentionsBot: true };
  await f.platform.emit(inbound('allow-card', '/allowlist add', group));
  await f.platform.emit(inbound('create-card', 'new schedule', member));
  await until(t, () => f.platform.sent.some(({ approval }) => approval));
  const card = f.platform.sent.find(({ approval }) => approval)!;
  await until(t, () =>
    Boolean(f.store.findApprovalByPrompt(chat, card.messageId)),
  );
  const pending = f.store.findApprovalByPrompt(chat, card.messageId)!;
  await f.platform.emit(inbound('remove-card', '/allowlist remove', group));
  await f.gateway.idle();
  assert.equal(f.store.getApproval(pending.id)?.status, 'cancelled');
  const closed = f.platform.feedback.find(
    ({ messageId }) => messageId === card.messageId,
  );
  assert.equal(closed?.decision, 'cancelled');
  assert.equal(closed?.decisionText, '🚫 Withdrawn');
});

test('/stop closes the card of the approval the task waits on', async (t) => {
  const f = await fixture(
    t,
    async function* (request) {
      await request.tools
        .find(({ name }) => name === 'scoped_tool')!
        .run({ id: 'stopped' });
    },
    true,
  );
  const group = { chatKind: 'group', mentionsBot: true } as const;
  await f.platform.emit(inbound('source', 'Use the tool', group));
  await until(t, () => f.platform.sent.some(({ approval }) => approval));
  const card = f.platform.sent.find(({ approval }) => approval)!;
  const [approval] = f.store.listPendingApprovals(chat);
  assert.ok(approval);
  await f.platform.emit(inbound('stop', '/stop', group));
  await f.gateway.idle();
  assert.equal(f.store.getApproval(approval.id)?.status, 'cancelled');
  const closed = f.platform.feedback.find(
    ({ messageId }) => messageId === card.messageId,
  );
  assert.equal(closed?.decision, 'cancelled');
  assert.equal(closed?.decisionText, '🚫 Withdrawn');
});

test('schedule cards use current grants and revocation follows the grant used to approve', async (t) => {
  const f = await fixture(t, async function* (request) {
    const action = request.context.at(-1)?.content;
    if (action !== 'new schedule' && action !== 'cancel schedule') return;
    if (action === 'new schedule') {
      await request.tools
        .find(({ name }) => name === 'schedule.create')!
        .run({
          action: { kind: 'message', text: 'Recurring group reminder' },
          trigger: { kind: 'interval', at: Date.now() + 60_000, minutes: 30 },
        });
    } else {
      const tool = request.tools.find(
        ({ name }) => name === 'schedule.cancel',
      )!;
      await tool.run({ id: cancelId });
    }
  });
  let cancelId = '';
  const group = { chatKind: 'group' as const };
  await f.platform.emit(inbound('owner-dm', 'hello', { chatId: 'owner' }));
  await f.platform.emit(inbound('allow-schedule', '/allowlist add', group));
  async function create(userId: string, number: number) {
    await f.platform.emit(
      inbound(`schedule-${number}`, 'new schedule', {
        ...group,
        userId: 'creator',
        mentionsBot: true,
      }),
    );
    await until(
      t,
      () =>
        f.platform.sent.filter(({ approval }) => approval).length === number,
    );
    const card = f.platform.sent.filter(({ approval }) => approval).at(-1)!;
    assert.equal(card.chatId, chat.chatId);
    if (number === 1) {
      await f.platform.emit({
        type: 'callback',
        chatId: card.chatId,
        messageId: card.messageId,
        callbackId: card.buttons![0]!.id,
        userId,
      });
      assert.equal(f.store.listSchedules(chat).length, 0);
      await f.platform.emit(
        inbound(
          'grant-fallback',
          '/operator chat add --global alice schedules',
          group,
        ),
      );
      await f.platform.emit(
        inbound(
          'grant-schedule',
          '/operator chat add alice schedules /stop',
          group,
        ),
      );
    }
    await f.platform.emit({
      type: 'callback',
      chatId: card.chatId,
      messageId: card.messageId,
      callbackId: card.buttons![0]!.id,
      userId,
    });
    await f.gateway.idle();
    const schedule = f.store
      .listSchedules(chat)
      .find(
        ({ deliveryApprovedBy, status }) =>
          deliveryApprovedBy === userId && status === 'active',
      );
    assert.ok(schedule);
    return schedule;
  }
  const operatorSchedule = await create('alice', 1);
  assert.ok(operatorSchedule.operatorMutation?.deliveryGrant);
  await f.platform.emit(
    inbound('revoke-unrelated', '/operator chat remove alice /stop', group),
  );
  assert.deepEqual(f.store.getSchedule(operatorSchedule.id), operatorSchedule);
  const ownerSchedule = await create('owner', 2);
  await create('owner', 3);
  // Pick the second owner-approved schedule independently of storage order.
  cancelId = f.store
    .listSchedules(chat)
    .find(
      ({ id, deliveryApprovedBy }) =>
        id !== ownerSchedule.id && deliveryApprovedBy === 'owner',
    )!.id;
  await f.platform.emit(
    inbound('cancel-schedule', 'cancel schedule', {
      ...group,
      userId: 'alice',
      mentionsBot: true,
    }),
  );
  await f.gateway.idle();
  assert.equal(f.store.getSchedule(cancelId)?.status, 'cancelled');
  await f.platform.emit(
    inbound('revoke-schedule', '/operator chat remove alice schedules', group),
  );
  const revoked = f.store.getSchedule(operatorSchedule.id);
  assert.equal(revoked?.status, 'paused');
  assert.equal(revoked?.deliveryApprovedBy, null);
  assert.equal(revoked?.operatorDeliveryApproval, 'revoked');
  assert.equal(f.store.getSchedule(ownerSchedule.id)?.status, 'active');
  assert.equal(
    f.store.getSchedule(ownerSchedule.id)?.deliveryApprovedBy,
    'owner',
  );
  assert.deepEqual(
    f.store
      .listSchedules(chat)
      .filter(
        ({ operatorDeliveryApproval }) =>
          operatorDeliveryApproval === 'approved',
      ),
    [],
  );
});

test('operator status counts pending approvals by task origin instead of prompt destination', async (t) => {
  const f = await fixture(t, async function* () {}, false);
  const group = { chatKind: 'group' as const };
  await f.platform.emit(inbound('allow-status', '/allowlist add', group));
  await writeFile(
    join(dirname(f.path), 'permissions.json'),
    JSON.stringify({
      grants: [{ user: `${adapterId}:alice`, items: ['/status'] }],
    }),
  );
  const other = { ...chat, chatId: 'other' };
  const auth = new Auth({ store: f.store });
  const seed = (source: typeof chat, prompt: typeof chat, id: string) => {
    f.store.createTask({
      ...source,
      agentId: 'first',
      model: 'default',
      id,
      sourceMessageId: 'seed',
      status: 'running',
      createdAt: Date.now(),
      startedAt: Date.now(),
      finishedAt: null,
    });
    return auth.createApproval(prompt, id, 'owner', {
      action: 'schedule.create',
      resource: { type: 'chat', ...source },
    });
  };
  seed(other, chat, 'foreign-task');
  const status = (id: string) =>
    f.platform.emit(inbound(id, '/status', { ...group, userId: 'alice' }));
  await status('status-foreign');
  assert.doesNotMatch(
    f.platform.sent.at(-1)!.text,
    /Requests in progress|Approvals/i,
  );
  const local = seed(chat, other, 'local-task');
  await status('status-local');
  assert.match(f.platform.sent.at(-1)!.text, /Requests in progress/);
  assert.doesNotMatch(f.platform.sent.at(-1)!.text, /Approval/i);
  assert.deepEqual(f.store.approvalStatus(chat, Date.now(), false, true), {
    chat: 1,
    total: 1,
    nextExpiry: local.expiresAt,
  });
});

test(
  'operator edits apply under their grant or owner review and run with the editor’s member trust',
  { timeout: 5_000 },
  async (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    let now = Date.now();
    const at = now + 60_000;
    t.mock.method(Date, 'now', () => now);
    const trigger = { kind: 'interval', at, minutes: 30 } as const;
    const scheduled: (readonly ContextBlock[])[] = [];
    const f = await fixture(t, async function* (request) {
      const message = request.context
        .filter(({ source }) => source === 'message')
        .at(-1);
      if (!message) return;
      if (message.content.startsWith('[Scheduled task]')) {
        scheduled.push(request.context);
        assert.equal(request.resumeSessionId, undefined);
        yield { type: 'sessionId', sessionId: 'scheduled-session' };
        yield { type: 'text.final', text: 'Scheduled reply' };
      } else if (/^(edit|review) /.test(message.content)) {
        yield { type: 'sessionId', sessionId: 'chat-session' };
        const [command, id] = message.content.split(' ');
        await request.tools
          .find(({ name }) => name === 'schedule.update')!
          .run({
            id,
            action: {
              kind: 'agent',
              prompt: `Replacement for ${id}`,
              model: 'first',
            },
            trigger,
            ...(command === 'review' && {
              needsApproval: true,
              reason: 'Check the new prompt',
            }),
          });
      }
    });
    const group = { chatKind: 'group' as const };
    await f.platform.emit(inbound('allow-edit', '/allowlist add', group));
    await f.platform.emit(
      inbound('grant-edit', '/operator chat add alice schedules', group),
    );
    const original: ScheduleRecord = {
      ...chat,
      id: '00000100-0000-4000-8000-000000000000',
      action: {
        kind: 'agent',
        prompt: 'Original owner prompt',
        model: 'first',
      },
      address: { chatId: chat.chatId },
      target: { chatId: chat.chatId },
      createdBy: 'owner',
      deliveryApprovedBy: 'owner',
      mentions: [],
      missed: 'latest',
      nextDueAt: at,
      status: 'active',
      timezone: 'Asia/Taipei',
      trigger,
    };
    const second = { ...original, id: '00000200-0000-4000-8000-000000000000' };
    const cards = () => f.platform.sent.filter(({ approval }) => approval);
    // Alice's plain edit applies under her grant; an edit the agent flags for
    // review waits for the owner.
    for (const [index, existing] of [original, second].entries()) {
      assert.ok(f.store.createSchedule(existing, 20));
      await f.platform.emit(
        inbound(
          `edit-${index}`,
          `${index === 0 ? 'edit' : 'review'} ${existing.id}`,
          { ...group, userId: 'alice', mentionsBot: true },
        ),
      );
      if (index === 0) assert.equal(cards().length, 0);
      else {
        await until(t, () => cards().length === 1);
        assert.deepEqual(f.store.getSchedule(existing.id), existing);
        const card = cards().at(-1)!;
        await f.platform.emit({
          type: 'callback',
          chatId: card.chatId,
          messageId: card.messageId,
          callbackId: card.buttons![0]!.id,
          userId: 'owner',
        });
      }
      await f.gateway.idle();
      const edited = f.store.getSchedule(existing.id)!;
      assert.deepEqual(edited.action, {
        kind: 'agent',
        prompt: `Replacement for ${existing.id}`,
        model: 'first',
      });
      assert.equal(edited.deliveryApprovedBy, index === 0 ? 'alice' : 'owner');
      assert.equal(edited.operatorMutation?.editedBy, 'alice');
    }

    await f.platform.emit(
      inbound('revoke-edit', '/operator chat remove alice schedules', group),
    );
    assert.equal(f.store.getSchedule(original.id)?.status, 'paused');
    assert.equal(f.store.getSchedule(second.id)?.status, 'active');
    const session = f.store.getSession(chat, 'test');
    assert.equal(session?.sessionId, 'chat-session');
    await writeFile(join(dirname(f.path), 'AGENTS.md'), 'Updated instructions');
    now = at;
    t.mock.timers.tick(1_000);
    await until(t, () => scheduled.length > 0);
    await f.gateway.idle();
    assert.deepEqual(f.store.getSession(chat, 'test'), session);
    assert.ok(!f.trace.recent.some(({ name }) => name === 'session.reset'));
    assert.ok(
      scheduled[0]?.some(
        ({ content, scope, source, trust }) =>
          scope === 'stable' &&
          source === 'system' &&
          trust === 'trusted' &&
          content.includes(
            'An approved scheduled task may run within its approved scope.',
          ),
      ),
    );
    assert.deepEqual(
      scheduled.map((context) => {
        const { content, trust } = context
          .filter(({ source }) => source === 'message')
          .at(-1)!;
        return { content, trust };
      }),
      [
        {
          content: `[Scheduled task] Replacement for ${second.id}`,
          trust: 'member',
        },
      ],
    );
  },
);

test('a schedule request under a grant keeps a foreign destination private until the owner decides', async (t) => {
  const results: unknown[] = [];
  const due = Date.now() + 60_000;
  const f = await fixture(t, async function* (request) {
    const targetChatId = request.context
      .filter(({ source }) => source === 'message')
      .at(-1)!.content;
    try {
      results.push(
        await request.tools
          .find(({ name }) => name === 'schedule.create')!
          .run({
            targetChatId,
            action: { kind: 'message', text: 'A reminder' },
            trigger: { kind: 'once', at: due },
          }),
      );
    } catch (error) {
      results.push((error as Error).message);
    }
  });
  const group = { chatKind: 'group' as const };
  await f.platform.emit(
    inbound('allow-private-schedule', '/allowlist add', group),
  );
  await f.platform.emit(
    inbound(
      'grant-private-schedule',
      '/operator chat add alice schedules',
      group,
    ),
  );
  await f.platform.emit(
    inbound('remember-private-schedule', 'Hello', {
      chatId: 'private-dm',
      chatTitle: 'Secret Chat Title',
      userDisplay: 'Private Recipient',
      userId: 'recipient',
    }),
  );
  const cards = () => f.platform.sent.filter(({ approval }) => approval);
  for (const [index, destination] of ['private-dm', 'unknown-dm'].entries()) {
    await f.platform.emit(
      inbound(`destination-${index}`, destination, {
        ...group,
        userId: 'alice',
        mentionsBot: true,
      }),
    );
    await until(t, () => cards().length === index + 1);
    const card = cards()[index]!;
    assert.equal(card.chatId, chat.chatId);
    assert.match(card.text, /Another chat/);
    assert.doesNotMatch(card.text, /Secret Chat Title|Private Recipient/);
    assert.ok(!card.entities?.some(({ type }) => type === 'mention'));
    await f.platform.emit({
      type: 'callback',
      chatId: card.chatId,
      messageId: card.messageId,
      callbackId: card.buttons![1]!.id,
      userId: 'owner',
    });
    await f.gateway.idle();
  }
  assert.equal(cards()[0]!.text, cards()[1]!.text);
  assert.deepEqual(results, [
    'The schedule could not be saved',
    'The schedule could not be saved',
  ]);
  assert.deepEqual(f.store.listSchedules(chat), []);
});

test(
  'revoking schedule authority aborts the live agent signal and protects subsequent tools',
  { timeout: 5_000 },
  async (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    let now = Date.now();
    const due = now + 60_000;
    t.mock.method(Date, 'now', () => now);
    const agent = Promise.withResolvers<AgentRequest>();
    const release = Promise.withResolvers<void>();
    const result = Promise.withResolvers<unknown>();
    t.after(() => release.resolve());
    const f = await fixture(t, async function* (request) {
      if (
        request.context.some(
          ({ source, content }) =>
            source === 'message' && content.startsWith('[Scheduled task]'),
        )
      ) {
        agent.resolve(request);
        await release.promise;
        try {
          result.resolve(
            await request.tools
              .find(({ name }) => name === 'schedule.create')!
              .run({
                action: { kind: 'message', text: 'Created after revocation' },
                trigger: { kind: 'once', at: due + 60_000 },
              }),
          );
        } catch (error) {
          result.resolve(error);
        }
        return;
      }
      const update = request.tools.find(
        ({ name }) => name === 'schedule.update',
      )!;
      await update.run({
        id: 'abcdef',
        action: { kind: 'agent', prompt: 'Run the edited job' },
        trigger: { kind: 'once', at: due },
      });
    });
    const group = { chatKind: 'group' as const };
    await f.platform.emit(inbound('allow-revoke-run', '/allowlist add', group));
    await f.platform.emit(
      inbound('grant-revoke-run', '/operator chat add alice schedules', group),
    );
    const original: ScheduleRecord = {
      ...chat,
      id: 'abcdef00-0000-4000-8000-000000000000',
      action: { kind: 'agent', prompt: 'Original job' },
      address: { chatId: chat.chatId },
      target: { chatId: chat.chatId },
      createdBy: 'owner',
      deliveryApprovedBy: null,
      mentions: [],
      missed: 'latest',
      nextDueAt: due,
      status: 'active',
      timezone: 'Asia/Taipei',
      trigger: { kind: 'once', at: due },
    };
    assert.ok(f.store.createSchedule(original, 20));
    await f.platform.emit(
      inbound('edit-revoke-run', 'Edit the job', {
        ...group,
        userId: 'alice',
        mentionsBot: true,
      }),
    );
    await f.gateway.idle();
    assert.ok(f.store.getSchedule(original.id)?.operatorMutation?.editGrant);
    now = due;
    t.mock.timers.tick(1_000);
    const request = await agent.promise;
    assert.equal(request.signal.aborted, false);
    try {
      await f.platform.emit(
        inbound(
          'remove-revoke-run',
          '/operator chat remove alice schedules',
          group,
        ),
      );
      assert.equal(request.signal.aborted, true);
    } finally {
      release.resolve();
    }
    assert.ok((await result.promise) instanceof Error);
    await f.gateway.idle();
    assert.deepEqual(
      f.store.listSchedules(chat).map(({ id }) => id),
      [original.id],
    );
  },
);

test('a command chooser cannot switch from its opening grant to another scope', async (t) => {
  const f = await fixture(t, async function* () {}, true, {
    listModels: () => ['new-model'],
  });
  const workspace = dirname(f.path);
  const group = { chatKind: 'group' as const };
  await f.platform.emit(inbound('allow-model-grant', '/allowlist add', group));
  await f.platform.emit(
    inbound('local-model-grant', '/operator chat add alice /model', group),
  );
  await writeFile(
    join(workspace, 'permissions.json'),
    JSON.stringify({
      grants: [{ user: `${adapterId}:alice`, items: ['/model'] }],
    }),
  );
  const operator = { ...group, userId: 'alice' };
  const press = async (label: string) => {
    const card = f.platform.sent.at(-1)!;
    const button = card.buttons?.find((item) => item.label === label);
    assert.ok(button);
    await f.platform.emit({
      type: 'callback',
      chatId: card.chatId,
      messageId: card.messageId,
      callbackId: button.id,
      queryId: 'model-grant-query',
      userId: 'alice',
    });
  };
  await f.platform.emit(inbound('local-model-picker', '/model', operator));
  await press('test');
  await writeFile(
    join(
      workspace,
      'chats',
      adapterId,
      chat.chatId,
      '.config',
      'permissions.json',
    ),
    '{"grants":[]}',
  );
  await press('new-model');
  assert.equal(f.store.getChat(chat)?.model, null);
  assert.equal(
    f.platform.feedback.at(-1)?.notice,
    'This selection is unavailable.',
  );
  await f.platform.emit(inbound('global-model-picker', '/model', operator));
  await press('test');
  await press('new-model');
  assert.equal(f.store.getChat(chat)?.model, 'new-model');
});

test('owner and operator status cards show agent quota and rate limits', async (t) => {
  const f = await fixture(t, async function* () {}, true, {
    describeQuota: () => ({
      primary: { usedPercent: 73, windowDurationMins: 300 },
      rateLimitReachedType: 'plan',
    }),
  });
  const group = { chatKind: 'group' as const };
  await f.platform.emit(inbound('allow-quota-status', '/allowlist add', group));
  await writeFile(
    join(dirname(f.path), 'permissions.json'),
    JSON.stringify({
      grants: [{ user: `${adapterId}:alice`, items: ['/status'] }],
    }),
  );
  await f.platform.emit(inbound('owner-quota-status', '/status', group));
  assert.match(f.platform.sent.at(-1)!.text, /Quota.*27%.*limit reached/);
  await f.platform.emit(
    inbound('operator-quota-status', '/status', { ...group, userId: 'alice' }),
  );
  const status = f.platform.sent.at(-1)!.text;
  assert.match(status, /Agent/);
  assert.match(status, /Quota.*27%.*limit reached/);
});

const memorySourceRequired =
  "Memory requires the sender's own message in an addressed turn or a schedule that runs in its own chat. Forwarded messages cannot change memory.";

test('addressed chat memory has source attribution, forgets entries, and separates chat context and grants', async (t) => {
  const requests: AgentRequest[] = [];
  const preference = 'Prefers no tables';
  const preferenceId = 'preference (primary)';
  const bullet = `${preference} (2026-12-02, msg preference%20%28primary%29)`;
  const other = { chatId: 'private-room' };
  const handled: string[] = [];
  const task = (userId: string) => ({
    chat,
    principal: { adapterId, userId },
    taskId: 'mock',
    signal: t.signal,
  });
  const f = await fixture(t, async function* (request) {
    requests.push(request);
    const { message } =
      request.context.findLast(({ message }) => message !== undefined) ?? {};
    const tools = request.tools.filter(({ name }) =>
      name.startsWith('memory.'),
    );
    assert.equal(tools.length, 4);
    const call = (name: string, args: unknown) =>
      tools
        .find((tool) => tool.name === `memory.${name}`)!
        .run(args, task(message!.sender.id!));
    if (message?.id === preferenceId) {
      await call('save', { scope: 'person', text: preference });
      assert.deepEqual(await call('view', {}), { entries: [bullet] });
    } else if (message?.id === 'try-other') {
      await assert.rejects(
        call('save', { scope: 'person', userId: 'alice', text: 'Test note' }),
        /clearly about that person/,
      );
      await assert.rejects(call('view', { userId: 'alice' }), /memory grant/);
      await assert.rejects(
        call('delete', { scope: 'person', userId: 'alice', all: true }),
        /memory grant/,
      );
      await assert.rejects(
        call('view', { ...other, scope: 'chat' }),
        /Only the owner/,
      );
    } else if (message?.id === 'dm-memory') {
      await call('save', { scope: 'chat', text: 'DM facts stay here' });
      assert.deepEqual(
        await call('view', { chatId: chat.chatId, userId: 'alice' }),
        { entries: [bullet] },
      );
    } else if (message?.id === 'forget') {
      await call('delete', { scope: 'person', match: preference });
      assert.deepEqual(await call('view', {}), { entries: [] });
    } else if (message?.id === 'bot-memory') {
      await call('save', {
        scope: 'person',
        text: 'Bot prefers short replies',
      });
      await call('save', { scope: 'chat', text: 'This came from a bot' });
      await assert.rejects(
        call('view', { scope: 'person', userId: 'alice' }),
        /memory grant/,
      );
      assert.deepEqual(await call('view', {}), {
        entries: ['Bot prefers short replies (2026-12-02, msg bot-memory)'],
      });
      assert.deepEqual(await call('view', { scope: 'chat' }), {
        entries: ['This came from a bot (2026-12-02, msg bot-memory)'],
      });
      handled.push(message.id);
    } else if (message?.id === 'forwarded-memory') {
      await assert.rejects(
        call('save', { scope: 'chat', text: 'This was forwarded' }),
        { message: memorySourceRequired },
      );
      handled.push(message.id);
    }
    yield { type: 'text.final', text: 'NO_REPLY: no response needed' };
  });
  const say = (
    id: string,
    text: string,
    userId = 'alice',
    mentionsBot = true,
  ) =>
    f.platform.emit(
      inbound(id, text, {
        chatKind: 'group',
        mentionsBot,
        userId,
        userDisplay: userId === 'alice' ? 'Alice' : undefined,
        at: Date.UTC(2026, 11, 2),
      }),
    );
  await say('allow', '/allowlist add', 'owner');
  await say('memory-disabled', '/memory off', 'owner');
  await f.platform.emit(
    inbound('bot-memory', 'Remember what I said', {
      botMessage: true,
      chatKind: 'group',
      mentionsBot: true,
      userId: 'bot-user',
      at: Date.UTC(2026, 11, 2),
    }),
  );
  // A forward in a group triggers only when the chat handles every message.
  await say('forward-always', '/trigger always', 'owner');
  await f.platform.emit(
    inbound('forwarded-memory', 'Remember this forwarded note', {
      forwarded: true,
      chatKind: 'group',
      mentionsBot: true,
      userId: 'alice',
      at: Date.UTC(2026, 11, 2),
    }),
  );
  await f.gateway.idle();
  await say('forward-mention', '/trigger mention', 'owner');
  assert.deepEqual(handled.sort(), ['bot-memory', 'forwarded-memory']);
  for (const id of ['bot-memory', 'forwarded-memory'])
    assert.equal(
      f.store
        .listChatTasks(chat)
        .find(({ sourceMessageId }) => sourceMessageId === id)?.status,
      'completed',
    );
  await say(preferenceId, 'Please use bullets instead of tables for me.');
  await f.gateway.idle();
  const dir = requests.at(-1)!.workdir;
  const path = 'memory/people/alice.md';
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  assert.equal(git('show', `HEAD:${path}`), `- ${bullet}\n`);
  assert.match(
    git('log', '-1', '--format=%an%n%B'),
    /alice\n.*\n\nChat: "room"\nAdapter: "fake-main"\nSender: "alice"\nMessage: "preference \(primary\)"/u,
  );
  await say('new', '/new');
  await say('try-other', 'Does this chat discourage malice?', 'bob');
  await f.gateway.idle();
  assert.equal(
    f.store
      .listChatTasks(chat)
      .find(({ sourceMessageId }) => sourceMessageId === 'try-other')?.status,
    'completed',
  );
  const notes = (request: AgentRequest) =>
    request.context
      .filter(({ source }) => source === 'external')
      .map(({ content }) => content)
      .join('\n');
  assert.match(notes(requests.at(-1)!), /Prefers no tables/);

  await f.platform.emit(
    inbound('dm-memory', 'Remember this only in this DM', other),
  );
  await f.gateway.idle();
  assert.doesNotMatch(notes(requests.at(-1)!), /Prefers no tables/);
  await say('trigger-always', '/trigger always', 'owner');
  await say('forget', '請忘掉我不用表格的偏好', 'alice', false);
  await f.gateway.idle();
  assert.doesNotMatch(notes(requests.at(-1)!), /DM facts stay here/);
  await assert.rejects(readFile(join(dir, path)), { code: 'ENOENT' });
  assert.equal(git('log', '-1', '--format=%an'), 'alice\n');
  assert.equal(f.store.getSession(chat, 'test'), undefined);
  assert.equal(f.platform.feedback.length, 0);
});

test('global memory is owner-written, readable across chats, and excluded from incognito', async (t) => {
  const birthday = 'Agent birthday is 2001/01/22';
  const entry = `${birthday} (2026-12-02, msg birthday, chat fake-main/room)`;
  const corrected = 'Agent birthday is 2001/01/23';
  const dm = { ...chat, chatId: 'global-dm' };
  const f = await fixture(t, async function* (request) {
    const id = request.context.findLast(({ message }) => message)?.message?.id;
    const call = (name: string, args: Record<string, unknown> = {}) =>
      request.tools
        .find((tool) => tool.name === `memory.${name}`)!
        .run({ scope: 'global', ...args });
    const notes = request.context.filter(({ source }) => source === 'external');
    if (id === 'birthday') {
      assert.deepEqual(await call('save', { text: birthday }), {
        path: 'memory/global.md',
        changed: true,
      });
      await assert.rejects(
        call('save', { text: '年'.repeat(700) }),
        /file is full/,
      );
      await assert.rejects(
        call('edit', { match: birthday, text: '年'.repeat(700) }),
        /file is full/,
      );
    } else if (id === 'non-owner') {
      for (const [name, args] of [
        ['save', { text: corrected }],
        ['edit', { match: birthday, text: corrected }],
        ['delete', { match: birthday }],
      ] as const)
        await assert.rejects(
          call(name, args),
          /requires an owner source message/,
        );
      assert.deepEqual(await call('view'), { entries: [entry] });
      assert.match(notes[0]!.content, /Global notes.*2001\/01\/22/u);
      assert.match(notes[1]!.content, /Chat memory.*DM note/u);
    } else if (id === 'incognito-probe') {
      assert.ok(request.tools.every(({ name }) => !name.startsWith('memory.')));
      assert.ok(
        notes.every(({ content }) => !content.startsWith('Global notes')),
      );
    } else if (id === 'correct-birthday') {
      await call('edit', { match: entry, text: corrected });
    } else if (id === 'forget-birthday') {
      await call('delete', { match: corrected });
      assert.deepEqual(await call('view'), { entries: [] });
    }
    yield { type: 'text.final', text: 'NO_REPLY: quiet' };
  });

  const workspace = dirname(f.path);
  const path = join(workspace, 'memory', 'global.md');
  const local = join(workspace, 'chats', adapterId, dm.chatId, 'memory');
  await mkdir(local, { recursive: true });
  await writeFile(
    join(local, 'chat.md'),
    '- DM note (2026-12-02, msg local)\n',
  );
  const emit = async (
    id: string,
    text: string,
    ref = chat,
    userId = 'owner',
  ) => {
    await f.platform.emit(
      inbound(id, text, {
        chatId: ref.chatId,
        userId,
        mentionsBot: true,
        at: Date.UTC(2026, 11, 2),
      }),
    );
    await f.gateway.idle();
    return f.store
      .listChatTasks(ref)
      .find(({ sourceMessageId }) => sourceMessageId === id);
  };
  assert.equal(
    (await emit('birthday', '你的生日是 2001/01/22'))?.status,
    'completed',
  );
  assert.equal(await readFile(path, 'utf8'), `- ${entry}\n`);
  assert.deepEqual(await f.gateway.admin.globalMemory(), [entry]);
  await emit('allow-dm', '/allowlist add', dm);
  assert.equal(
    (await emit('non-owner', 'When is your birthday?', dm, 'alice'))?.status,
    'completed',
  );
  await emit('incognito-on', '/incognito on', dm);
  assert.equal(
    (await emit('incognito-probe', 'When is your birthday?', dm))?.status,
    'completed',
  );
  assert.equal(
    (await emit('correct-birthday', 'Your birthday is January 23, 2001.'))
      ?.status,
    'completed',
  );
  assert.equal(
    await readFile(path, 'utf8'),
    `- ${corrected} (2026-12-02, msg correct-birthday, chat fake-main/room)\n`,
  );
  assert.equal(
    (await emit('forget-birthday', 'Forget your birthday.'))?.status,
    'completed',
  );
  await assert.rejects(readFile(path), { code: 'ENOENT' });
  assert.deepEqual(await f.gateway.admin.globalMemory(), []);
});

test('background memory promotes owner facts and rejects global changes sourced from another sender', async (t) => {
  const birthday = 'Agent birthday is 2001/01/22';
  const paraphrase = 'Agent was born January 22, 2001';
  const remaining = '- Local note (2026-12-01, msg local)\n';
  const previousGlobal =
    '- Agent speaks Taiwanese (2026-12-01, msg other, chat fake-main/dm)\n';
  const f = await fixture(t, async function* (request) {
    assert.equal(request.purpose, 'memory');
    const source = (id: string) =>
      request.context
        .filter(({ source }) => source === 'message')
        .map(
          ({ content }) =>
            JSON.parse(content) as {
              messageId: string;
              owner: boolean;
              seq: number;
            },
        )
        .find(({ messageId }) => messageId === id)!;
    const owner = source('owner-birthday');
    const member = source('member-birthday');
    assert.equal(owner.owner, true);
    assert.equal(member.owner, false);
    const notes = request.context.filter(({ source }) => source === 'external');
    assert.match(notes[0]!.content, /Global notes.*Taiwanese/u);
    assert.match(notes[1]!.content, /Chat memory.*birthday/u);
    const call = (
      name: string,
      sourceSeq: number,
      args: Record<string, unknown>,
    ) =>
      request.tools
        .find((tool) => tool.name === `memory.${name}`)!
        .run({ scope: 'global', sourceSeq, ...args });
    await call('save', owner.seq, { text: birthday, dropChat: [paraphrase] });
    for (const [name, args] of [
      ['save', { text: 'Agent birthday is 2002/01/01' }],
      ['edit', { match: birthday, text: 'Agent birthday is 2002/01/01' }],
      ['delete', { match: birthday }],
    ] as const)
      await assert.rejects(
        call(name, member.seq, args),
        /requires an owner source message/,
      );
    yield { type: 'text.final', text: 'NO_REPLY: quiet' };
  });
  const workspace = dirname(f.path);
  const local = join(workspace, 'chats', adapterId, chat.chatId, 'memory');
  await mkdir(local, { recursive: true });
  const localPath = join(local, 'chat.md');
  await writeFile(
    localPath,
    `- ${birthday} (2026-12-01, msg birthday)\n- ${paraphrase} (2026-12-01, msg paraphrase)\n${remaining}`,
  );
  const global = join(workspace, 'memory');
  await mkdir(global);
  const globalPath = join(global, 'global.md');
  await writeFile(globalPath, previousGlobal);
  const group = { chatKind: 'group', at: Date.UTC(2026, 11, 2) } as const;
  await f.platform.emit(inbound('allow', '/allowlist add', group));
  await f.platform.emit(inbound('off', '/trigger off', group));
  await f.gateway.idle();
  f.store.setMemoryCursor(
    chat,
    f.store.recentMessages(chat, {
      limit: 1,
      throughSeq: Number.MAX_SAFE_INTEGER,
    })[0]!.seq,
  );
  await f.platform.emit(
    inbound('member-birthday', '你的生日是 2002/01/01', {
      ...group,
      userId: 'alice',
    }),
  );
  for (let i = 0; i < 48; i++)
    await f.platform.emit(
      inbound(`chatter-${i}`, 'Chatter', { ...group, userId: 'alice' }),
    );
  await f.platform.emit(
    inbound('owner-birthday', '你的生日是 2001/01/22', group),
  );
  await f.gateway.idle();
  const passes = f.store
    .listChatTasks(chat)
    .filter(({ purpose }) => purpose === 'memory');
  const failures = await Promise.all(
    passes.map(async ({ id }) =>
      (await f.gateway.admin.task(id))?.events.filter(
        ({ kind }) => kind === 'error',
      ),
    ),
  );
  assert.deepEqual(
    passes.map(({ status }) => status),
    ['completed'],
    JSON.stringify(failures),
  );
  assert.equal(
    await readFile(globalPath, 'utf8'),
    `${previousGlobal}- ${birthday} (2026-12-02, msg owner-birthday, chat fake-main/room)\n`,
  );
  assert.equal(await readFile(localPath, 'utf8'), remaining);
});

test('background memory defaults on with triggering off, excludes incognito, and can be disabled', async (t) => {
  const passes: AgentRequest[] = [];
  const now = Date.now();
  const f = await fixture(
    t,
    async function* (request) {
      if (request.purpose === 'memory') {
        passes.push(request);
        assert.equal(request.ephemeral, true);
        assert.deepEqual(request.tools.map(({ name }) => name).sort(), [
          'memory.delete',
          'memory.edit',
          'memory.save',
          'memory.view',
        ]);
        const excerpts = request.context
          .filter(({ source }) => source === 'message')
          .map(
            ({ content }) =>
              JSON.parse(content) as { seq: number; text: string },
          );
        const preference = excerpts.find(
          ({ text }) => text === 'I use Taipei time',
        );
        if (preference) {
          const tool = request.tools.find(
            ({ name }) => name === 'memory.save',
          )!;
          const args = {
            scope: 'person',
            sourceSeq: preference.seq,
            text: 'Uses Taipei time',
          };
          const context = {
            taskId: 'mock',
            chat,
            principal: { adapterId, userId: '' },
            signal: t.signal,
          };
          await assert.rejects(
            tool.run({ ...args, userId: 'bob' }, context),
            /must come from that person/,
          );
          await tool.run(args, context);
        }
      }
      yield { type: 'text.final', text: 'NO_REPLY: quiet' };
    },
    true,
    { locale: 'en' },
  );
  const say = (
    id: string,
    text: string,
    userId = 'owner',
    mentionsBot = false,
  ) =>
    f.platform.emit(
      inbound(id, text, {
        chatKind: 'group',
        userId,
        mentionsBot,
        at: id === 'message-0' ? Date.UTC(2025, 3, 7) : undefined,
      }),
    );
  await say('allow', '/allowlist add');
  await say('member-status', '/memory', 'alice');
  assert.match(f.platform.sent.at(-1)!.text, /consolidation is on.*default/u);
  await say('member-disable', '/memory off', 'alice');
  assert.equal(f.store.getChat(chat)?.memoryEnabled, null);
  await say('status', '/memory');
  assert.match(f.platform.sent.at(-1)!.text, /consolidation is on.*default/u);
  assert.equal(f.platform.sent.at(-1)?.buttons?.flat().length, 2);
  await say('trigger', '/trigger off');
  await say('incognito', '/incognito on');
  await say('secret', 'Excluded incognito text', 'alice');
  await say('resume', '/incognito off');
  await say('private-thread', '/incognito Excluded private thread', 'alice');
  const sent = f.platform.sent.length;
  for (let i = 0; i < 50; i++)
    await say(
      `message-${i}`,
      i === 0 ? 'I use Taipei time' : 'Chatter',
      'alice',
    );
  await f.gateway.idle();
  assert.equal(passes.length, 1);
  assert.equal(f.store.getChat(chat)?.memoryEnabled, null);
  assert.doesNotMatch(
    JSON.stringify(passes[0]!.context),
    /Excluded incognito text|Excluded private thread/,
  );
  assert.equal(f.platform.sent.length, sent);
  const rows = f.store
    .listChatTasks(chat)
    .filter(({ purpose }) => purpose === 'memory');
  assert.equal(rows.length, 1);
  const detail = await f.gateway.admin.task(rows[0]!.id);
  assert.equal(detail?.task.purpose, 'memory');
  assert.equal(detail?.task.status, 'completed');
  const memory = join(
    dirname(f.path),
    'chats',
    adapterId,
    chat.chatId,
    'memory',
    'people',
    'alice.md',
  );
  assert.match(
    await readFile(memory, 'utf8'),
    /^- Uses Taipei time \(2025-04-07, msg message-0\)\n$/u,
  );
  assert.ok(
    detail.task.tools.some(
      ({ name, status }) => name === 'memory.save' && status === 'ok',
    ),
  );

  await say('grant-toggle', '/operator chat add alice /memory');
  await say('disable', '/memory off', 'alice');
  assert.equal(f.store.getChat(chat)?.memoryEnabled, false);
  await say('status-off', '/memory', 'alice');
  assert.match(f.platform.sent.at(-1)!.text, /consolidation is off/u);
  for (let i = 0; i < 50; i++) await say(`disabled-${i}`, 'Chatter', 'alice');
  await f.gateway.idle();
  assert.equal(passes.length, 1);

  await say('enable', '/memory on', 'alice');
  assert.equal(f.store.getChat(chat)?.memoryEnabled, true);
  await f.gateway.idle();
  assert.equal(passes.length, 2);
  const excerpts = JSON.stringify(
    passes[1]!.context.filter(({ source }) => source === 'message'),
  );
  assert.doesNotMatch(
    excerpts,
    /"message-0"|Excluded incognito text|Excluded private thread/,
  );

  for (let i = 0; i < 10; i++) {
    f.store.createTask({
      ...chat,
      id: `earlier-memory-${i}`,
      purpose: 'memory',
      agentId: 'test',
      model: 'first',
      sourceMessageId: 'enable',
      status: 'completed',
      createdAt: now - i * 60_000,
      startedAt: now - i * 60_000,
      finishedAt: now - i * 60_000,
    });
  }
  for (let i = 0; i < 50; i++) await say(`limited-${i}`, 'Chatter', 'alice');
  await f.gateway.idle();
  assert.equal(passes.length, 2);
});

function seedMemoryMessage(
  store: SqliteStore,
  room: typeof chat,
  messageId: string,
  metadata?: { botMessage: boolean; forwarded: boolean },
) {
  return store.recordInbound(
    { ...room, kind: 'group', title: null },
    { adapterId, userId: 'alice', display: 'Alice' },
    {
      ...room,
      direction: 'inbound',
      messageId,
      userId: 'alice',
      replyTo: null,
      raw: null,
      threadId: null,
      text: messageId,
      metadata,
    },
  )!;
}

const humanMemoryMetadata = { botMessage: false, forwarded: false };

function memoryExcerpts(request: AgentRequest): string[] {
  return request.context
    .filter(({ source }) => source === 'message')
    .map(
      ({ content }) => (JSON.parse(content) as { messageId: string }).messageId,
    );
}

test('startup and first observation initialize the memory cursor and exclude unclassified history', async (t) => {
  const passes: AgentRequest[] = [];
  const established = { ...chat, chatId: 'already-initialized' };
  let lastHistoricalSeq = 0;
  const f = await fixture(
    t,
    async function* (request) {
      passes.push(request);
      yield { type: 'text.final', text: 'NO_REPLY: quiet' };
    },
    true,
    {
      now: () => Date.now() + 31 * 60_000,
      beforeStart: (store) => {
        seedMemoryMessage(store, chat, 'unclassified history');
        lastHistoricalSeq = seedMemoryMessage(
          store,
          chat,
          'classified history',
          humanMemoryMetadata,
        ).seq;
        store.setAllowlisted(chat, true);
        seedMemoryMessage(store, established, 'baseline');
        store.initializeMemoryCursor(established);
        store.setAllowlisted(established, true);
        seedMemoryMessage(store, established, 'unclassified row beyond cursor');
        seedMemoryMessage(store, established, 'bot beyond cursor', {
          botMessage: true,
          forwarded: false,
        });
        seedMemoryMessage(store, established, 'forward beyond cursor', {
          botMessage: false,
          forwarded: true,
        });
        seedMemoryMessage(
          store,
          established,
          'pending post-rollout message',
          humanMemoryMetadata,
        );
      },
    },
  );
  await f.gateway.idle();
  assert.equal(f.store.getChat(chat)?.memoryThroughSeq, lastHistoricalSeq);
  assert.equal(f.store.getChat(chat)?.memoryEnabled, null);
  assert.deepEqual(passes.map(memoryExcerpts), [
    ['pending post-rollout message'],
  ]);
  assert.deepEqual(f.store.listChatTasks(chat), []);

  await f.platform.emit(
    inbound('unclassified row beyond cursor', 'Edited legacy row', {
      ...established,
      chatKind: 'group',
      userId: 'alice',
      edited: true,
    }),
  );
  await f.platform.emit(
    inbound('after startup', 'Normal post-rollout message', {
      chatKind: 'group',
      userId: 'alice',
    }),
  );
  await f.gateway.idle();
  assert.equal(
    f.store.getMessage(established, 'unclassified row beyond cursor')?.metadata
      ?.botMessage,
    undefined,
  );
  assert.deepEqual(passes.map(memoryExcerpts), [
    ['pending post-rollout message'],
    ['after startup'],
  ]);

  const observed = { ...chat, chatId: 'first-observed' };
  seedMemoryMessage(
    f.store,
    observed,
    'before first observation',
    humanMemoryMetadata,
  );
  f.store.setAllowlisted(observed, true);
  await f.platform.emit(
    inbound('first observed', 'Initialize the cursor', {
      ...observed,
      chatKind: 'group',
      userId: 'alice',
    }),
  );
  await f.gateway.idle();
  assert.equal(
    f.store.getChat(observed)?.memoryThroughSeq,
    f.store.getMessage(observed, 'first observed')?.seq,
  );
  assert.equal(passes.length, 2);

  assert.equal(f.platform.sent.length, 0);
});

test('background memory requires allowlisting at startup, on observation, and before a queued pass', async (t) => {
  const passes: AgentRequest[] = [];
  const f = await fixture(
    t,
    async function* (request) {
      passes.push(request);
      if (request.purpose === 'memory') {
        const source = request.context.find(
          ({ source }) => source === 'message',
        )!;
        const { seq } = JSON.parse(source.content) as { seq: number };
        await request.tools
          .find(({ name }) => name === 'memory.save')!
          .run({
            scope: 'chat',
            sourceSeq: seq,
            text: 'This note requires an allowlisted chat.',
          });
      }
    },
    true,
    {
      now: () => Date.now() + 31 * 60_000,
      beforeStart: (store) => {
        seedMemoryMessage(store, chat, 'baseline');
        store.initializeMemoryCursor(chat);
        seedMemoryMessage(store, chat, 'ready at startup', humanMemoryMetadata);
      },
    },
  );
  await f.gateway.idle();
  assert.deepEqual(passes, []);

  await f.platform.emit(
    inbound('denied message', 'A new message', {
      chatKind: 'group',
      userId: 'alice',
    }),
  );
  await f.gateway.idle();
  assert.deepEqual(passes, []);

  f.store.setAllowlisted(chat, true);
  f.store.recordOutbound({
    ...chat,
    direction: 'outbound',
    userId: null,
    messageId: 'wake memory scan',
    replyTo: null,
    raw: null,
    threadId: null,
    text: 'Bot reply',
    metadata: { botMessage: true, forwarded: false },
  });
  f.store.setAllowlisted(chat, false);
  await f.gateway.idle();
  assert.deepEqual(passes, []);
  assert.deepEqual(f.store.listChatTasks(chat), []);
  await assert.rejects(
    readFile(
      join(
        dirname(f.path),
        'chats',
        adapterId,
        chat.chatId,
        'memory',
        'chat.md',
      ),
    ),
    { code: 'ENOENT' },
  );
});

test('a failed and timed-out memory batch is skipped after two attempts, while newer messages proceed', async (t) => {
  const passes: AgentRequest[] = [];
  const timeout = new AbortController();
  const originalTimeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, 'timeout', (ms: number) =>
    ms === 120_000 && passes.length === 1
      ? timeout.signal
      : originalTimeout(ms),
  );
  let now = Date.now() + 31 * 60_000;
  let failedThrough = 0;
  const f = await fixture(
    t,
    async function* (request) {
      passes.push(request);
      if (passes.length === 1) throw new Error('First attempt failed');
      if (passes.length === 2)
        timeout.abort(
          new DOMException('Memory attempt timed out', 'TimeoutError'),
        );
      yield { type: 'text.final', text: 'NO_REPLY: quiet' };
    },
    true,
    {
      now: () => now,
      beforeStart: (store) => {
        seedMemoryMessage(store, chat, 'baseline');
        store.initializeMemoryCursor(chat);
        store.setAllowlisted(chat, true);
        failedThrough = seedMemoryMessage(
          store,
          chat,
          'failing message',
          humanMemoryMetadata,
        ).seq;
      },
    },
  );
  await f.gateway.idle();
  assert.deepEqual(passes.map(memoryExcerpts), [['failing message']]);
  assert.ok(f.store.getChat(chat)!.memoryThroughSeq! < failedThrough);

  const say = (index: number) =>
    f.platform.emit(
      inbound(`new-${index}`, 'Newer message', {
        chatKind: 'group',
        userId: 'alice',
      }),
    );
  for (let i = 0; i < 49; i++) await say(i);
  await f.gateway.idle();
  assert.equal(passes.length, 1);

  now += 30 * 60_000 + 1;
  await say(49);
  await f.gateway.idle();
  assert.deepEqual(passes.map(memoryExcerpts), [
    ['failing message'],
    ['failing message'],
    Array.from({ length: 50 }, (_, index) => `new-${index}`),
  ]);
  assert.equal(
    f.store.getChat(chat)?.memoryThroughSeq,
    f.store.getMessage(chat, 'new-49')?.seq,
  );
  const failed = f.store
    .listChatTasks(chat)
    .filter(({ status }) => status === 'failed');
  assert.equal(failed.length, 2);
  const retry = failed.find(
    ({ memoryBatch }) => memoryBatch?.priorFailures === 1,
  );
  assert.ok(retry);
  const detail = await f.gateway.admin.task(retry.id);
  assert.match(
    detail?.outcome?.error?.message ?? '',
    /Skipped memory batch through sequence \d+ after 2 failed attempts/u,
  );
});

test('gateway restart cancels an in-flight memory pass and backs off for 30 minutes', async (t) => {
  const passes: AgentRequest[] = [];
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const f = await fixture(
    t,
    async function* (request) {
      passes.push(request);
      yield { type: 'text.final', text: 'NO_REPLY: quiet' };
    },
    true,
    {
      beforeStart: (store) => {
        seedMemoryMessage(store, chat, 'baseline');
        store.initializeMemoryCursor(chat);
        store.setAllowlisted(chat, true);
        let throughSeq = 0;
        for (let i = 0; i < 50; i++)
          throughSeq = seedMemoryMessage(
            store,
            chat,
            `pending-${i}`,
            humanMemoryMetadata,
          ).seq;
        store.createTask({
          ...chat,
          id: 'previous-memory-run',
          purpose: 'memory',
          memoryBatch: { throughSeq, priorFailures: 0 },
          agentId: 'test',
          model: 'first',
          sourceMessageId: 'pending-49',
          status: 'running',
          createdAt: now - 60_000,
          startedAt: now - 60_000,
          finishedAt: null,
        });
      },
    },
  );
  await f.gateway.idle();
  assert.equal(f.store.getTask('previous-memory-run')?.status, 'cancelled');
  assert.deepEqual(passes, []);

  const wake = (messageId: string) =>
    f.platform.emit(
      inbound(messageId, 'New message', {
        chatKind: 'group',
        userId: 'alice',
      }),
    );
  now += 30 * 60_000 - 1;
  await wake('before-backoff');
  await f.gateway.idle();
  assert.deepEqual(passes, []);

  now += 1;
  await wake('after-backoff');
  await f.gateway.idle();
  assert.deepEqual(passes.map(memoryExcerpts), [
    Array.from({ length: 50 }, (_, index) => `pending-${index}`),
  ]);
  assert.equal(
    f.store.getChat(chat)?.memoryThroughSeq,
    f.store.getMessage(chat, 'pending-49')?.seq,
  );
});

test('memory tools skip malformed bullets and delete from files above both size limits', async (t) => {
  const forgotten = 'Forget this note';
  const kept = 'Keep this note (2026-12-01, msg keep-1)';
  const malformed = 'A line without a source tag';
  const forgottenLine = '- ' + forgotten + ' (2026-12-01, msg old-1)\n';
  const keptLine = '- ' + kept + '\n';
  const oversized = keptLine.repeat(2000);
  const views: unknown[] = [];
  const deletes: unknown[] = [];
  const contexts: AgentRequest[] = [];
  const f = await fixture(t, async function* (request) {
    contexts.push(request);
    const name = request.context.at(-1)?.message?.id;
    if (name === 'view-memory')
      views.push(
        await request.tools.find(({ name }) => name === 'memory.view')!.run({}),
      );
    else
      deletes.push(
        await request.tools
          .find(({ name }) => name === 'memory.delete')!
          .run(
            name === 'delete-bullet'
              ? { scope: 'person', match: forgotten }
              : { scope: 'person', all: true },
          ),
      );
    yield { type: 'text.final', text: 'NO_REPLY: quiet' };
  });
  const dir = join(
    dirname(f.path),
    'chats',
    adapterId,
    chat.chatId,
    'memory',
    'people',
  );
  const path = join(dir, 'owner.md');
  await mkdir(dir, { recursive: true });
  await writeFile(path, malformed + '\n' + keptLine);
  await f.platform.emit(inbound('view-memory', 'What do you remember?'));
  await f.gateway.idle();
  assert.deepEqual(views, [{ entries: [kept] }]);
  assert.match(JSON.stringify(contexts.at(-1)?.context), /Keep this note/u);
  assert.doesNotMatch(
    JSON.stringify(contexts.at(-1)?.context),
    /A line without a source tag/u,
  );
  assert.ok(
    f.logs.some(
      ({ event, reason }) =>
        event === 'memory.malformed_bullet' && reason === 'Line 1',
    ),
  );

  assert.ok(Buffer.byteLength(oversized) > 64 * 1024);
  await writeFile(path, forgottenLine + malformed + '\n' + oversized);
  await f.platform.emit(inbound('delete-bullet', 'Forget one note'));
  await f.gateway.idle();
  assert.equal(await readFile(path, 'utf8'), oversized);
  assert.deepEqual(deletes, [
    { path: 'memory/people/owner.md', changed: true },
  ]);

  await writeFile(path, (malformed + '\n').repeat(3500));
  await f.platform.emit(inbound('forget-all', 'Forget all of my notes'));
  await f.gateway.idle();
  await assert.rejects(readFile(path), { code: 'ENOENT' });
  assert.deepEqual(deletes.at(-1), {
    path: 'memory/people/owner.md',
    changed: true,
  });
});

test('long native user IDs use the same hashed memory file for tools and context', async (t) => {
  const userId = '長'.repeat(75);
  const file =
    '@sha256-' + createHash('sha256').update(userId).digest('hex') + '.md';
  const saved = 'Uses Traditional Chinese';
  const updated = 'Uses Taiwanese Traditional Chinese';
  const views: unknown[] = [];
  const writes: unknown[] = [];
  const contexts: AgentRequest[] = [];
  const f = await fixture(t, async function* (request) {
    contexts.push(request);
    const call = (name: string, args: unknown) =>
      request.tools.find((tool) => tool.name === 'memory.' + name)!.run(args);
    if (request.context.at(-1)?.message?.id === 'save-long-id')
      writes.push(await call('save', { scope: 'person', text: saved }));
    else if (request.context.at(-1)?.message?.id === 'edit-long-id')
      writes.push(
        await call('edit', { scope: 'person', match: saved, text: updated }),
      );
    else writes.push(await call('delete', { scope: 'person', match: updated }));
    views.push(await call('view', {}));
    yield { type: 'text.final', text: 'NO_REPLY: quiet' };
  });
  const say = (id: string, text: string) =>
    f.platform.emit(
      inbound(id, text, {
        chatKind: 'group',
        mentionsBot: true,
        userId,
        at: Date.UTC(2026, 11, 2),
      }),
    );
  await f.platform.emit(
    inbound('allow-long-id', '/allowlist add', { chatKind: 'group' }),
  );
  await say('save-long-id', 'Remember my language');
  await f.gateway.idle();
  const path = join(
    dirname(f.path),
    'chats',
    adapterId,
    chat.chatId,
    'memory',
    'people',
    file,
  );
  assert.equal(
    await readFile(path, 'utf8'),
    '- ' + saved + ' (2026-12-02, msg save-long-id)\n',
  );

  await say('edit-long-id', 'Correct my language');
  await f.gateway.idle();
  assert.match(
    JSON.stringify(contexts.at(-1)?.context),
    /Uses Traditional Chinese/u,
  );
  assert.equal(
    await readFile(path, 'utf8'),
    '- ' + updated + ' (2026-12-02, msg edit-long-id)\n',
  );

  await say('delete-long-id', 'Forget my language');
  await f.gateway.idle();
  await assert.rejects(readFile(path), { code: 'ENOENT' });
  assert.deepEqual(views, [
    { entries: [saved + ' (2026-12-02, msg save-long-id)'] },
    { entries: [updated + ' (2026-12-02, msg edit-long-id)'] },
    { entries: [] },
  ]);
  assert.deepEqual(
    writes,
    Array.from({ length: 3 }, () => ({
      path: 'memory/people/' + file,
      changed: true,
    })),
  );
});

test('turns record promised follow-ups without a schedule and unrequested schedules', async (t) => {
  const at = Date.now() + 3_600_000;
  const f = await fixture(t, async function* (request) {
    const text = request.context.findLast(
      ({ source }) => source === 'message',
    )?.content;
    if (text?.includes('tool')) {
      const tool = request.tools.find(({ name }) => name === 'schedule.create');
      assert.ok(tool);
      await tool.run({
        action: { kind: 'message', text: 'ping' },
        trigger: { kind: 'once', at },
      });
      yield { type: 'text.final', text: '好，我晚點再提醒你。' };
      return;
    }
    yield {
      type: 'text.final',
      text: text?.includes('promise') ? '我晚點再幫你查。' : '查好了。',
    };
  });
  await f.platform.emit(inbound('owner-dm', 'Register', { chatId: 'owner' }));
  await f.gateway.idle();
  for (const [id, body] of [
    ['promise', 'promise please'],
    ['plain', 'plain question'],
    ['scheduled', 'tool 明天提醒我'],
    ['unasked', 'tool please'],
  ])
    await f.platform.emit(inbound(id!, body!));
  await f.gateway.idle();
  await f.trace.flush();
  const hits = (source: string) => {
    const task = f.store
      .listChatTasks(chat)
      .find(({ sourceMessageId }) => sourceMessageId === source)!;
    return f.store
      .taskTrace(task.id)
      .filter(({ name }) =>
        ['promise.unbacked', 'schedule.unrequested'].includes(name),
      )
      .map(({ name, attrs }) => [name, attrs.phrase]);
  };
  assert.deepEqual(hits('promise'), [['promise.unbacked', '我晚點再幫你查']]);
  assert.deepEqual(hits('plain'), []);
  assert.deepEqual(hits('scheduled'), []);
  assert.deepEqual(hits('unasked'), [['schedule.unrequested', undefined]]);
});
