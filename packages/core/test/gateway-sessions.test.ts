import type {
  AgentRequest,
  ChoiceUpdate,
  InboundMessage,
  OutboundMessage,
  ToolDefinition,
} from '@tsugimori/plugin-sdk';

import {
  AgentFailure,
  isStableInstruction,
  renderMarkdown,
  SendFailure,
  ToolFailure,
} from '@tsugimori/plugin-sdk';
import { SqliteStore } from '@tsugimori/storage-sqlite';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay, setImmediate } from 'node:timers/promises';

import { messageParts as lineMessageParts } from '../../../plugins/platform-line/src/message-text.ts';
import { sessionScope } from '../src/agent-run.ts';
import { Gateway } from '../src/index.ts';
import { RunnerHub } from '../src/runners.ts';
import {
  getAttachment,
  humanMemoryMetadata,
  seedMemoryMessage,
} from './fixtures/gateway-helpers.ts';
import {
  adapterId,
  chat,
  fixture,
  inbound,
  staticStickerPng,
  until,
} from './fixtures/gateway.ts';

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

test('a startup check failure reaches the owner once and the unchanged config is not applied again', async (t) => {
  const checked: boolean[] = [];
  const { gateway, platform } = await fixture(
    t,
    async function* () {
      yield { type: 'text.final', text: 'Reply' };
    },
    true,
    {
      beforeStart(store) {
        const dm = { adapterId, chatId: 'owner-dm' };
        store.recordInbound(
          { ...dm, kind: 'dm', title: null },
          { adapterId, userId: 'owner', display: null },
          {
            ...dm,
            messageId: 'hello',
            direction: 'inbound',
            userId: 'owner',
            replyTo: null,
            threadId: null,
            text: 'Hello',
            raw: null,
          },
        );
      },
      locale: 'en',
      plugins: [
        {
          name: 'health',
          checks({ startup }) {
            checked.push(startup === true);
            return [
              {
                id: 'binary',
                title: 'Fixture binary',
                detail: 'Fixture binary needs repair',
                status: 'fail',
                startup: true,
              },
            ];
          },
          createTaskTools: () => ({ tools: [] }),
        },
      ],
    },
  );
  const reports = () =>
    platform.sent.filter(({ text }) =>
      text?.startsWith('Environment checks failed:'),
    );
  await gateway.idle();
  assert.equal(reports().length, 1);
  assert.match(reports()[0]!.text!, /Fixture binary needs repair/u);
  // Longer than the config watcher's first check after the start.
  await delay(300);
  await gateway.idle();
  assert.equal(reports().length, 1);
  assert.deepEqual(checked, [true]);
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

test('a startup install that repairs a failed startup check restores the plugin tools without /doctor', async (t) => {
  let installed = false;
  const install = Promise.withResolvers<void>();
  const checked: boolean[] = [];
  const offered: string[][] = [];
  const { gateway, platform } = await fixture(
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
      pluginOptions: { health: {} },
      plugins: [
        {
          name: 'health',
          workspaceSetup: { label: 'Health' },
          updateOnStartup: true,
          async install(_ctx, { upgrade }) {
            assert.equal(upgrade, true);
            await install.promise;
            installed = true;
            return undefined;
          },
          checks({ startup }) {
            checked.push(startup === true);
            return [
              {
                id: 'binary',
                title: 'Fixture binary',
                detail: installed ? 'Installed' : 'Missing',
                status: installed ? 'ok' : 'fail',
                startup: true,
              },
            ];
          },
          createTaskTools: () => ({ tools: [sdkTool('health.task')] }),
        },
      ],
    },
  );
  const message = async (id: string) => {
    await platform.emit(inbound(id, 'Check the tools'));
    await gateway.idle();
  };
  await message('before-install');
  install.resolve();
  await until(t, () => checked.length === 2);
  await delay(50);
  await message('after-install');
  assert.deepEqual(checked, [true, false]);
  assert.deepEqual(offered, [[], ['health.task']]);
});

test('a startup install leaves passing or still failing checks alone', async (t) => {
  for (const outcome of ['healthy', 'install-failed'] as const) {
    const done = Promise.withResolvers<void>();
    const checked: boolean[] = [];
    const { gateway, logs } = await fixture(t, async function* () {}, true, {
      pluginOptions: { health: {} },
      plugins: [
        {
          name: 'health',
          workspaceSetup: { label: 'Health' },
          updateOnStartup: true,
          async install() {
            try {
              if (outcome === 'install-failed')
                throw new Error('fixture download failed');
              return undefined;
            } finally {
              done.resolve();
            }
          },
          checks({ startup }) {
            checked.push(startup === true);
            return [
              {
                id: 'binary',
                title: 'Fixture binary',
                detail: 'Fixture binary',
                status: outcome === 'healthy' ? 'ok' : 'fail',
                startup: true,
              },
            ];
          },
          createTaskTools: () => ({ tools: [sdkTool('health.task')] }),
        },
      ],
    });
    await done.promise;
    await delay(50);
    await gateway.idle();
    assert.deepEqual(checked, [true], outcome);
    assert.equal(
      logs.some(({ event }) => event === 'plugin.startup_update_failed'),
      outcome === 'install-failed',
    );
    await gateway.stop();
  }
});

test('an unusable sandbox backend logs its full check error and doctor keeps only the output lines', async (t) => {
  const secret = 'fixture-sandbox-credential';
  const stderr = [
    'STEP 1/2: FROM docker.io/library/debian:trixie-slim',
    `proxy token ${secret}`,
    'Error: crun: sd-bus call: Interactive authentication required: Permission denied',
  ].join('\n');
  const failure = new Error('Podman exited with code 125.\n' + stderr, {
    cause: new Error('Base image build stopped'),
  });
  const { gateway, logs } = await fixture(t, async function* () {}, true, {
    credentials: { apiKey: secret },
    exec: { kind: ['local-sandbox'] },
    plugins: [
      {
        name: 'fixture-exec',
        checks: () => [
          {
            id: 'image',
            title: 'Base image',
            status: 'fail',
            detail: 'The base image could not be built.',
            fix: { hint: 'Check the storage.' },
            error: failure,
            output: stderr.split('\n').slice(-2).join('\n'),
            capabilities: ['exec'],
          },
        ],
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
              assert.fail('An unusable backend must stay disabled');
            },
            async run() {
              assert.fail('An unusable backend must stay disabled');
            },
            async stop() {},
            async discard() {},
          },
        ],
      },
    ],
  });
  const unavailable = logs.filter(
    ({ event }) => event === 'exec.backend_unavailable',
  );
  assert.equal(unavailable.length, 1);
  const error = String(unavailable[0]?.error);
  // The log keeps the whole error: every output line, the cause, the stack.
  assert.match(error, /^local-sandbox: The base image could not be built\.\n/);
  assert.ok(error.includes('Podman exited with code 125.'), error);
  assert.ok(error.includes('STEP 1/2: FROM'), error);
  assert.ok(error.includes('sd-bus call: Interactive authentication'), error);
  assert.ok(error.includes('Caused by: Error: Base image build stopped'));
  assert.match(error, /\n {4}at /u);
  assert.equal(JSON.stringify(logs).includes(secret), false);

  const reports = await gateway.doctor();
  const image = reports.find(({ id }) => id === 'image');
  assert.equal(
    image?.output,
    'proxy token [redacted]\nError: crun: sd-bus call: Interactive authentication required: Permission denied',
  );
  assert.ok(image?.cause?.includes('Podman exited with code 125.'));
  assert.equal('error' in image!, false);
  const selection = reports.find(({ id }) => id === 'exec-backend');
  // The summary names the failure; the full error stays in the cause.
  assert.equal(
    selection?.detail,
    'No sandbox backend is usable. local-sandbox: The base image could not be built.',
  );
  assert.ok(selection?.cause?.includes('sd-bus call'));
  assert.equal(JSON.stringify(reports).includes(secret), false);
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

test('a turn more than an hour after the last one starts a new session with the summary', async (t) => {
  const requests: AgentRequest[] = [];
  let now = 1_000_000_000;
  const { gateway, platform, store, trace } = await fixture(
    t,
    async function* (request) {
      requests.push(request);
      if (!request.resumeSessionId)
        yield { type: 'sessionId', sessionId: `native-${requests.length}` };
      yield { type: 'text.final', text: 'reply' };
    },
    true,
    { now: () => now },
  );
  const summaryIn = (request: AgentRequest | undefined) =>
    request?.context.some(
      ({ source, content }) =>
        source === 'summary' && content === 'Rolling summary',
    );
  const sessionRef = () =>
    store.getTaskExecution(store.listChatTasks(chat)[0]!.id)?.refs.session;
  await platform.emit(inbound('first', 'First prompt', { at: 1000 }));
  await gateway.idle();
  assert.equal(store.getSession(chat, 'test')?.updatedAt, now);
  assert.ok(
    store.saveSummary({
      ...store.beginSummary(chat),
      throughSeq: store.getMessage(chat, 'first')!.seq,
      text: 'Rolling summary',
    }),
  );

  now += 59 * 60_000;
  await platform.emit(inbound('second', 'Within the hour', { at: 2000 }));
  await gateway.idle();
  assert.equal(requests[1]?.resumeSessionId, 'native-1');
  assert.ok(!summaryIn(requests[1]));
  assert.equal(sessionRef()?.mode, 'resumed');
  assert.equal(store.getSession(chat, 'test')?.updatedAt, now);

  now += 61 * 60_000;
  await platform.emit(inbound('third', 'After a long break', { at: 3000 }));
  await gateway.idle();
  assert.equal(requests[2]?.resumeSessionId, undefined);
  assert.ok(summaryIn(requests[2]));
  assert.ok(
    requests[2]?.context.some(
      ({ source, content }) =>
        source === 'message' && content === 'Within the hour',
    ),
  );
  assert.deepEqual(sessionRef(), {
    mode: 'new',
    previousSessionId: 'native-1',
    reason: 'idle',
    sessionId: 'native-3',
  });
  const reset = trace.recent.find(({ name }) => name === 'session.reset');
  assert.equal(reset?.attrs.reason, 'idle');
  assert.equal(reset?.attrs.idleMs, 61 * 60_000);
  assert.equal(store.getSession(chat, 'test')?.sessionId, 'native-3');

  now += 60_000;
  await platform.emit(inbound('fourth', 'Right after', { at: 4000 }));
  await gateway.idle();
  assert.equal(requests[3]?.resumeSessionId, 'native-3');
  assert.ok(!summaryIn(requests[3]));
});

test('a stored session without a last turn time resumes', async (t) => {
  const requests: AgentRequest[] = [];
  const { gateway, platform, store } = await fixture(
    t,
    async function* (request) {
      requests.push(request);
      if (!request.resumeSessionId)
        yield { type: 'sessionId', sessionId: 'native' };
      yield { type: 'text.final', text: 'reply' };
    },
  );
  await platform.emit(inbound('first', 'First prompt'));
  await gateway.idle();
  store.setSession({ ...store.getSession(chat, 'test')!, updatedAt: null });
  await platform.emit(inbound('second', 'Second prompt'));
  await gateway.idle();
  assert.equal(requests[1]?.resumeSessionId, 'native');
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
  assert.deepEqual(firstReply?.from, ['owner']);
  assert.deepEqual(
    firstReply?.replyChain?.map(({ id }) => id),
    ['previous'],
  );
  assert.deepEqual(
    first.context
      .at(-1)
      ?.message?.attachments?.map(({ index, name }) => ({ index, name })),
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
      restartReply?.replyChain?.[0]?.attachments?.[0]?.name,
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
  assert.deepEqual(reply?.from, ['member', 'Ada']);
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

      // A schedule's run starts its own session.
      if (side === 'scheduled')
        assert.equal(
          requests.get('[Scheduled task] side question')?.resumeSessionId,
          undefined,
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
          from: ['member', 'Jamie'],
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

test('a changed agent login asks the gateway-host runner to report its login again; an unchanged one does not', async (t) => {
  const checks = t.mock.method(RunnerHub.prototype, 'checkLocalAgents');
  const { gateway } = await fixture(t, async function* () {
    yield { type: 'text.final', text: 'Ready.' };
  });
  await gateway.activateLogin(
    { category: 'agent', id: 'test' },
    undefined,
    async () => false,
  );
  assert.equal(checks.mock.callCount(), 0);
  await gateway.activateLogin(
    { category: 'agent', id: 'test' },
    undefined,
    async () => true,
  );
  assert.equal(checks.mock.callCount(), 1);
});
