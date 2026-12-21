import type { Config, SandboxNetworkMode } from '@tsugimori/config';
import type {
  AgentConnector,
  AgentRequest,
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
} from '@tsugimori/plugin-sdk';
import type { ScheduleRecord } from '@tsugimori/storage';

import { Auth } from '@tsugimori/auth';
import {
  isStableInstruction,
  pendingApprovalResult,
  ToolFailure,
} from '@tsugimori/plugin-sdk';
import { SqliteStore } from '@tsugimori/storage-sqlite';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import {
  mkdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import net, { createConnection } from 'node:net';
import { dirname, join } from 'node:path';
import { text as streamText } from 'node:stream/consumers';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { messageParts as lineMessageParts } from '../../../plugins/platform-line/src/message-text.ts';
import { TelegramAdapter } from '../../../plugins/platform-telegram/src/index.ts';
import { telegramMessageParts } from '../../../plugins/platform-telegram/src/message-text.ts';
import { mapUpdate } from '../../../plugins/platform-telegram/src/updates.ts';
import {
  approvalDeniedNotice,
  approvalExpiredNotice,
} from '../src/approval-denials.ts';
import {
  approvalContentLimit,
  approvalMessages,
  approvalPrompt,
  sandboxApprovalOptions,
} from '../src/approval-messages.ts';
import { changeCard } from '../src/change-card.ts';
import { Gateway, PluginRegistry } from '../src/index.ts';
import { requestedPackages } from '../src/sandbox-packages.ts';
import { secretRedactor } from '../src/tool-details.ts';
import {
  adapterId,
  chat,
  createPlatform,
  fixture,
  inbound,
  migratedStore,
  until,
} from './fixtures/gateway.ts';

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
      const prompt = request.context
        .at(-1)
        ?.content.replace(/^\[Scheduled task\] /, '');
      if (
        typeof prompt === 'string' &&
        prompt.startsWith('Network sequence ')
      ) {
        // Requests each domain in turn within one task.
        const tool = request.tools.find(({ name }) => name === 'exec.request')!;
        for (const domain of prompt
          .slice('Network sequence '.length)
          .split(','))
          results.push(await tool.run({ cmd, reason, domains: [domain] }));
      } else if (
        typeof prompt === 'string' &&
        prompt.startsWith('Install request ')
      ) {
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
  const openSequence = (
    id: string,
    domains: readonly string[],
    overrides?: Partial<InboundMessage>,
  ) =>
    openCard(() =>
      f.platform.emit(
        inbound(id, `Network sequence ${domains.join(',')}`, overrides),
      ),
    );
  const openInstall = (
    id: string,
    packages: object,
    overrides?: Partial<InboundMessage>,
  ) => openCard(() => install(id, packages, overrides));
  /** Presses the button at `choice`, or the one for that sandbox option. */
  const press = (
    card: Awaited<ReturnType<typeof open>>,
    userId: string,
    choice: number | 'once' | 'turn' | 'chat' | 'all' | 'deny' = 0,
    chatId = card.chatId,
  ) =>
    f.platform.emit({
      type: 'callback',
      chatId,
      userId,
      callbackId:
        typeof choice === 'number'
          ? card.buttons![choice]!.id
          : card.buttons!.find(({ id }) =>
              id.startsWith(`approval:${choice}:`),
            )!.id,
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
    openSequence,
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
    const allowlist = await sandboxFixture(t, { packages: true }, 'zh-TW', [], {
      ...settings,
      mode: 'allowlist',
    });
    const card = await allowlist.openInstall('base-package', {
      apt: ['htop'],
    });
    assert.match(card.text, /請求的套件：apt htop/);
    await allowlist.press(card, 'owner', 2);
    await allowlist.gateway.idle();
    assert.ok(allowlist.builds[0]?.base.apt.includes('htop'));
    assert.deepEqual(allowlist.builds[0]?.chat, { apt: [], pip: [] });
    await allowlist.install(
      'another-chat',
      { apt: ['htop'] },
      { chatId: 'elsewhere' },
    );
    await allowlist.gateway.idle();
    assert.equal(allowlist.runs.length, 2);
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

test(
  'open mode installs unlisted packages for members without a card and logs the mode, packages and command',
  { timeout: 10_000 },
  async (t) => {
    const f = await sandboxFixture(t, { packages: true }, 'en', [], {
      mode: 'open',
    });
    await f.platform.emit(inbound('allow-open', '/allowlist add'));
    const member = {
      chatKind: 'group' as const,
      mentionsBot: true,
      userId: 'member',
    };
    await f.install('open-pip', { pip: ['faster-whisper'] }, member);
    await f.gateway.idle();
    await f.install('open-apt', { apt: ['python3-pip'] }, member);
    await f.gateway.idle();
    assert.equal(
      f.platform.sent.some(({ approval }) => approval),
      false,
    );
    assert.deepEqual(f.packageErrors, []);
    assert.equal(f.runs.length, 2);
    // Each install is for this run only; the manifests stay as they were.
    assert.deepEqual(
      f.builds.map(({ temporary, chat: local }) => [temporary, local]),
      [
        [
          { apt: [], pip: ['faster-whisper'] },
          { apt: [], pip: [] },
        ],
        [
          { apt: ['python3-pip'], pip: [] },
          { apt: [], pip: [] },
        ],
      ],
    );
    assert.ok(f.builds.every(({ base }) => !base.apt.includes('python3-pip')));
    for (const run of f.runs) {
      assert.equal(run.ephemeral, true);
      // Without domains, open mode still reaches the network, so the
      // command can run its own pip install.
      assert.equal(run.network.mode, 'proxy');
      assert.deepEqual(run.network.mode === 'proxy' && run.network.domains, []);
    }
    assert.deepEqual(
      f.logs
        .filter(({ event }) => event === 'exec.request')
        .map(({ mode, outcome, packages, cmd }) => ({
          mode,
          outcome,
          packages,
          cmd,
        })),
      [
        {
          mode: 'open',
          outcome: 'open',
          packages: { apt: [], pip: ['faster-whisper'] },
          cmd: f.cmd,
        },
        {
          mode: 'open',
          outcome: 'open',
          packages: { apt: ['python3-pip'], pip: [] },
          cmd: f.cmd,
        },
      ],
    );
  },
);

for (const mode of ['allowlist', 'auto-approve', 'strict'] as const) {
  test(
    `${mode} mode still asks before installing unlisted packages`,
    { timeout: 10_000 },
    async (t) => {
      const f = await sandboxFixture(t, { packages: true }, 'en', [], {
        mode,
        review: {
          async *run() {
            yield {
              type: 'text.final' as const,
              text: '{"verdict":"escalate","reason":"Ask the owner."}',
            };
          },
        },
      });
      const card = await f.openInstall('ask-package', {
        pip: ['faster-whisper'],
      });
      assert.match(card.text, /Requested packages: pip faster-whisper/);
      assert.equal(f.runs.length, 0);
      await f.press(card, 'owner', 'once');
      await f.gateway.idle();
      assert.equal(f.runs.length, 1);
      assert.equal(f.runs[0]?.network.mode, 'none');
    },
  );
}

test(
  'open mode keeps using standing manifests and a chat switched to allowlist asks again',
  { timeout: 10_000 },
  async (t) => {
    const f = await sandboxFixture(t, { packages: true }, 'en', [], {
      mode: 'open',
    });
    // The base manifest keeps covering its packages without a one-time image.
    await f.install('standing-open', { apt: ['git'] });
    await f.gateway.idle();
    assert.equal(f.runs[0]?.ephemeral, false);
    assert.equal(f.builds[0]?.temporary, undefined);
    await f.platform.emit(
      inbound('allowlist-mode', '/sandbox network allowlist'),
    );
    const card = await f.openInstall('allowlist-package', {
      pip: ['faster-whisper'],
    });
    assert.match(card.text, /Requested packages: pip faster-whisper/);
    assert.equal(f.runs.length, 1);
    await f.press(card, 'owner', 'deny');
    await f.gateway.idle();
    assert.equal(f.runs.length, 1);
  },
);

test(
  'a pending package card goes stale when the chat switches to open mode, like a network card',
  { timeout: 5_000 },
  async (t) => {
    const f = await sandboxFixture(t, { packages: true });
    const card = await f.openInstall('pending-package', {
      pip: ['faster-whisper'],
    });
    await f.platform.emit(inbound('change-mode', '/sandbox network open'));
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
    assert.equal(f.runs.length, 0);
    assert.deepEqual(f.results, [
      {
        denied: true,
        mode: 'open',
        message: 'The sandbox network mode changed. This request is stale.',
      },
    ]);
  },
);

test('allow all this turn is offered only for proxy domains on an owner turn', () => {
  const review = {
    backendId: 'local-sandbox',
    capabilities: {
      fork: false,
      network: 'proxy',
      packages: false,
      persistent: false,
      remote: false,
    } satisfies SandboxCapabilities,
    newDomains: ['example.com'],
    packageApproval: false,
    turnApproval: true,
    args: { cmd: ['true'], reason: 'Fetch', domains: ['example.com'] },
  };
  assert.deepEqual(sandboxApprovalOptions(review), [
    'once',
    'turn',
    'chat',
    'all',
    'deny',
  ]);
  // Only the owner may choose it, even on an owner turn's card.
  assert.deepEqual(sandboxApprovalOptions(review, false), [
    'once',
    'chat',
    'deny',
  ]);
  assert.deepEqual(sandboxApprovalOptions({ ...review, turnApproval: false }), [
    'once',
    'chat',
    'all',
    'deny',
  ]);
  assert.deepEqual(sandboxApprovalOptions({ ...review, newDomains: [] }), [
    'once',
    'deny',
  ]);
});

test(
  'allow all this turn lets the rest of an owner turn reach new domains without cards and the next turn asks again',
  { timeout: 10_000 },
  async (t) => {
    const f = await sandboxFixture(t, {}, 'zh-TW');
    const cards = () => f.platform.sent.filter(({ approval }) => approval);
    const card = await f.openSequence('turn', [
      'first.example',
      'second.example',
      'third.example',
    ]);
    assert.deepEqual(
      card.buttons?.map(({ label }) => label),
      ['這次就好', '這一輪都允許', '此聊天室', '所有聊天室', '拒絕'],
    );
    await f.press(card, 'owner', 'turn');
    await f.gateway.idle();
    assert.equal(cards().length, 1);
    assert.deepEqual(
      f.runs.map(({ network }) =>
        network.mode === 'proxy' ? network.domains : [],
      ),
      [['first.example'], ['second.example'], ['third.example']],
    );
    assert.ok(
      f.platform.feedback.some(
        ({ messageId, decisionText }) =>
          messageId === card.messageId &&
          decisionText ===
            '已核准，這一輪接下來的連外請求都直接放行，不再跳卡。',
      ),
    );
    assert.deepEqual(
      f.logs
        .filter(({ event }) => event === 'exec.request')
        .map(({ outcome }) => outcome),
      ['approval-required', 'turn-approved', 'turn-grant', 'turn-grant'],
    );
    // Nothing was saved, so the next turn asks for the same domain again.
    const next = await f.openSequence('next', ['second.example']);
    assert.equal(cards().length, 2);
    assert.equal(next.buttons?.length, 5);
    await f.press(next, 'owner', 'deny');
    await f.gateway.idle();
    assert.equal(f.runs.length, 3);
  },
);

test(
  'a declined exec.request card holds back further cards in the task but not requests without one',
  { timeout: 10_000 },
  async (t) => {
    const f = await sandboxFixture(t);
    const cards = () => f.platform.sent.filter(({ approval }) => approval);
    const first = await f.openSequence('declined', [
      'a.example',
      'b.example',
      'a.example',
      'c.example',
    ]);
    await f.press(first, 'owner', 'chat');
    await until(t, () => cards().length === 2);
    await f.press(cards().at(-1)!, 'owner', 'deny');
    await f.gateway.idle();
    // a.example has a standing approval, so it runs without a card; the new
    // c.example would need one and is held back.
    assert.equal(cards().length, 2);
    assert.deepEqual(
      f.runs.map(({ network }) =>
        network.mode === 'proxy' ? network.domains : [],
      ),
      [['a.example'], ['a.example']],
    );
    assert.deepEqual(f.results[1], {
      denied: true,
      mode: 'allowlist',
      message: approvalDeniedNotice('exec.request', true),
    });
    assert.equal((f.results[3] as { denied?: boolean }).denied, true);
    assert.match(
      (f.results[3] as { message: string }).message,
      /^Not sent: the approval card for exec\.request was already declined in this task/,
    );
    assert.deepEqual(
      f.logs
        .filter(({ event }) => event === 'exec.request')
        .map(({ outcome }) => outcome)
        .slice(-3),
      ['standing-grant', 'approval-required', 'blocked'],
    );
    // The next task asks again.
    await f.openSequence('next', ['c.example']);
    assert.equal(cards().length, 3);
  },
);

test(
  'once, this chat and all chats keep their effect on an owner turn',
  { timeout: 10_000 },
  async (t) => {
    const f = await sandboxFixture(t);
    const cards = () => f.platform.sent.filter(({ approval }) => approval);
    const once = await f.openSequence('once', ['a.example', 'b.example']);
    // The console summarizes a sandbox request by the reason the agent gave.
    assert.equal(
      f.store.findApprovalByPrompt(chat, once.messageId)?.summary,
      'Download the requested file',
    );
    assert.deepEqual(
      once.buttons?.map(({ label }) => label),
      [
        'This time only',
        'Allow all this turn',
        'This chat',
        'All chats',
        'Deny',
      ],
    );
    await f.press(once, 'owner', 'once');
    // "This time only" allows only this request; the next domain asks again.
    await until(t, () => cards().length === 2);
    const local = cards().at(-1)!;
    await f.press(local, 'owner', 'chat');
    await f.gateway.idle();
    assert.equal(f.runs.length, 2);
    const global = await f.open('global', undefined, 'c.example');
    await f.press(global, 'owner', 'all');
    await f.gateway.idle();
    // Standing domains still skip the card in later turns.
    await f.request('standing', 'b.example');
    await f.request('standing-other', 'c.example', { chatId: 'elsewhere' });
    await f.gateway.idle();
    assert.equal(f.runs.length, 5);
    assert.equal(cards().length, 3);
    // The console shows who approved each standing domain; "once" adds none.
    assert.deepEqual(
      f.store
        .listStandingGrantRecords([null, chat])
        .map(({ scope, subject, grantedBy }) => [
          scope ? 'chat' : 'global',
          subject,
          grantedBy.userId,
        ])
        .sort(),
      [
        ['chat', 'b.example', 'owner'],
        ['global', 'c.example', 'owner'],
      ],
    );
  },
);

test(
  'a member turn shows no allow-all-this-turn button and a forged choice is refused',
  { timeout: 10_000 },
  async (t) => {
    const f = await sandboxFixture(t);
    const group = { chatKind: 'group' as const };
    await f.platform.emit(inbound('allow', '/allowlist add', group));
    await f.platform.emit(
      inbound('grant', '/operator chat add helper sandbox', group),
    );
    await f.gateway.idle();
    // The console shows who added the /operator grant.
    assert.deepEqual(
      f.store
        .listStandingGrantRecords([chat])
        .map(({ kind, subject, grantedBy }) => [
          kind,
          subject,
          grantedBy.userId,
        ]),
      [['operator', `${chat.adapterId}:helper`, 'owner']],
    );
    const card = await f.open('member', {
      ...group,
      userId: 'helper',
      mentionsBot: true,
    });
    assert.deepEqual(
      card.buttons?.map(({ label }) => label),
      ['This time only', 'This chat', 'All chats', 'Deny'],
    );
    const approval = f.store.findApprovalByPrompt(chat, card.messageId)!;
    for (const userId of ['owner', 'helper'])
      await f.platform.emit({
        type: 'callback',
        chatId: card.chatId,
        userId,
        callbackId: `approval:turn:${approval.id}`,
        messageId: card.messageId,
        queryId: 'forged',
      });
    assert.equal(
      f.store.findApprovalByPrompt(chat, card.messageId)?.status,
      'pending',
    );
    const pending = f.gateway.admin.chat(chat)?.approvals?.[0];
    assert.equal(pending?.status, 'pending');
    assert.equal(pending?.taskId, approval.taskId);
    assert.equal(pending?.expiresAt, approval.expiresAt);
    await f.press(card, 'owner', 'deny');
    await f.gateway.idle();
    // A decided approval leaves the chat page's pending approvals.
    assert.deepEqual(f.gateway.admin.chat(chat)?.approvals, []);
  },
);

test(
  'a scheduled turn started by the owner shows no allow-all-this-turn button',
  { timeout: 10_000 },
  async (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    let now = Date.now();
    const at = now + 60_000;
    t.mock.method(Date, 'now', () => now);
    const f = await sandboxFixture(t);
    await f.platform.emit(inbound('hello', 'Hello'));
    await f.gateway.idle();
    assert.ok(
      f.store.createSchedule(
        {
          ...chat,
          id: '00000300-0000-4000-8000-000000000000',
          action: {
            kind: 'agent',
            prompt: 'Network request scheduled.example',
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
          trigger: { kind: 'interval', at, minutes: 30 },
        },
        20,
      ),
    );
    now = at;
    t.mock.timers.tick(1_000);
    await until(t, () => f.platform.sent.some(({ approval }) => approval));
    const card = f.platform.sent.find(({ approval }) => approval)!;
    assert.deepEqual(
      card.buttons?.map(({ label }) => label),
      ['This time only', 'This chat', 'All chats', 'Deny'],
    );
    await until(
      t,
      () => f.store.findApprovalByPrompt(chat, card.messageId) !== undefined,
    );
    await f.press(card, 'owner', 'deny');
    await f.gateway.idle();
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
      await f.press(card, 'owner', 'chat');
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
      await f.press(next, 'owner', 'deny');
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
      await f.press(card, 'owner', scenario === 'escalate' ? 'once' : 'deny');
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
      await f.press(card, 'owner', 'chat');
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
      await f.press(next, 'owner', 'deny');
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
      [
        'This time only',
        'Allow all this turn',
        'This chat',
        'All chats',
        'Deny',
      ],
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
    await f.press(local, 'helper', 'all');
    assert.equal(
      f.store.findApprovalByPrompt(chat, local.messageId)?.status,
      'pending',
    );
    assert.equal(
      f.platform.feedback.at(-1)?.notice,
      'This option requires owner approval.',
    );
    await f.press(local, 'helper', 'chat');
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
    await f.press(mixed, 'owner', 'deny');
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
    await f.press(card, 'helper', 'deny');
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
      message: approvalDeniedNotice('exec.request', true),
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
    await f.press(pending, 'helper', 'deny');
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
      await f.press(card, 'owner', kind === 'remote' ? 'once' : 'deny');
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
    assert.deepEqual(f.results[2], {
      denied: true,
      mode: 'allowlist',
      message: approvalExpiredNotice('exec.request'),
    });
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

const pendingInstruction = pendingApprovalResult.instruction;

test(
  'tool execution requires a linked decision for each single request',
  { timeout: 5_000 },
  async (t) => {
    let runCount = 0;
    const f = await fixture(t, async function* (request) {
      // A member's text reply to the card is a reply to the bot, not a decision.
      const current = request.context.findLast(({ message }) => message);
      if (current?.message?.id === 'forged') {
        yield { type: 'text.final', text: 'NO_REPLY: not a decision' };
        return;
      }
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
  'approval cards and their stored summaries show paths relative to the chat, workspace or basename',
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
      // The console's one-sentence summary is the description as the card shows it.
      assert.equal(
        f.store.findApprovalByPrompt(chat, card.messageId)?.summary,
        `Target: ${displayed}`,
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
      [
        '/memory unknown',
        ['/memory', '/memory reorganize'],
        ['/memory [on|off]'],
      ],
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
  // Each request is its own task, so the denial of the first does not hold
  // back the second; a member's request is not called declined by the owner.
  assert.equal(results.length, 2);
  for (const result of results) {
    assert.match(String(result), /^Not approved: .*schedule\.create/);
    assert.match(String(result), /not confirmed this time/);
    assert.match(String(result), /Do not say that the owner .* declined it/);
    assert.doesNotMatch(String(result), /they declined it/);
  }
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

test('system.configure turns reply review on after approval without a restart, rejects an invalid value and turns it off', async (t) => {
  const results: unknown[] = [];
  const requests: Record<string, unknown> = {
    on: {
      summary: 'Turn on reply review',
      changes: [
        {
          path: ['replyReview'],
          value: { model: 'second', ticket: 149, weeklyBudgetUsd: 65 },
        },
      ],
    },
    invalid: {
      summary: 'A negative budget',
      changes: [{ path: ['replyReview', 'weeklyBudgetUsd'], value: -1 }],
    },
    off: {
      summary: 'Turn off reply review',
      changes: [{ path: ['replyReview'], delete: true }],
    },
  };
  const f = await fixture(
    t,
    async function* (request) {
      // Background review runs carry no system.configure tool.
      const tool = request.tools.find(
        ({ name }) => name === 'system.configure',
      );
      if (!tool) return;
      const text = request.context.at(-1)!.content;
      try {
        results.push(await tool.run(requests[text]));
      } catch (error) {
        results.push((error as Error).message);
      }
    },
    true,
    { approvalWaitMs: 50 },
  );
  const saved = async () => JSON.parse(await readFile(f.path, 'utf8'));
  const approve = async (text: string) => {
    const before = f.platform.sent.length;
    await f.platform.emit(inbound(`configure-${text}`, text));
    await f.gateway.idle();
    const card = f.platform.sent.slice(before).find(({ approval }) => approval);
    assert.ok(card?.buttons, `card for ${text}`);
    await f.platform.emit({
      type: 'callback',
      chatId: card.chatId,
      callbackId: card.buttons[0]!.id,
      messageId: card.messageId,
      userId: 'owner',
    });
    await f.gateway.idle();
    return card;
  };

  const card = await approve('on');
  assert.match(card.text, /replyReview: \(unset\) → \{"model":"second"/);
  for (
    let attempt = 0;
    f.store.getChat(chat)?.reviewThroughSeq == null;
    attempt++
  ) {
    assert.ok(attempt < 300, 'reply review did not start without a restart');
    await delay(10);
  }
  // The running gateway's reviewer read the new setting: it started a
  // cursor for the chat where the approval's outcome was posted.
  assert.deepEqual((await saved()).replyReview, {
    model: 'second',
    ticket: 149,
    weeklyBudgetUsd: 65,
  });

  // An invalid value fails against the schema before any card is sent.
  const sentBefore = f.platform.sent.length;
  await f.platform.emit(inbound('configure-invalid', 'invalid'));
  await f.gateway.idle();
  assert.match(
    String(results.at(-1)),
    /Invalid tsugimori\.json: \/replyReview\/weeklyBudgetUsd/u,
  );
  assert.equal(
    f.platform.sent.slice(sentBefore).filter(({ approval }) => approval).length,
    0,
  );
  assert.equal((await saved()).replyReview.weeklyBudgetUsd, 65);

  await approve('off');
  for (let attempt = 0; 'replyReview' in (await saved()); attempt++) {
    assert.ok(attempt < 200, 'reply review was not turned off');
    await delay(10);
  }
});
