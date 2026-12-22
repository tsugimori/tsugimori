import type { UpdateProposal } from '@tsugimori/launcher/protocol';
import type {
  AdapterContext,
  OutboundMessage,
  PlatformAdapter,
  PluginDefinition,
  TaskJobs,
} from '@tsugimori/plugin-sdk';

import { approvalCallbackId, Auth } from '@tsugimori/auth';
import {
  connectToGateway,
  connectToLauncher,
  installCommand,
} from '@tsugimori/launcher/protocol';
import { chatSetupText, SendFailure } from '@tsugimori/plugin-sdk';
import { SqliteStore } from '@tsugimori/storage-sqlite';
import { Tracer } from '@tsugimori/trace';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { conditionLimits } from '../src/condition-wakes.ts';
import { Gateway, type Logger, PluginRegistry } from '../src/index.ts';
import { systemMessages, updateReportText } from '../src/system-messages.ts';

/** Host programs count as installed, so checks do not depend on this machine. */
const present = async (program: string) => `/usr/bin/${program}`;

const owner = '79';
const fallback = 'fake-owner';
const telegram = 'telegram-owner';

class Channel extends EventEmitter {
  connected = true;
  peer?: Channel;

  send(message: unknown, callback: (error: Error | null) => void) {
    queueMicrotask(() => {
      this.peer!.emit('message', message);
      callback(null);
    });
    return true;
  }
}

async function fixture(
  t: TestContext,
  sha?: string,
  inlineButtons = false,
  plugins: PluginDefinition[] = [],
  /** Runs before the fake Telegram platform sends, so a test can reject a message. */
  beforeSend?: (message: OutboundMessage) => void,
) {
  const workspace = await mkdtemp(join(tmpdir(), 'tsugimori-startup-notice-'));
  const marker = join(workspace, 'data', 'gateway', 'clean-shutdown');
  const store = new SqliteStore(sha ? join(workspace, 'test.db') : ':memory:');
  const outbound: OutboundMessage[] = [];
  let ownerContext: AdapterContext | undefined;
  const gateways: Gateway[] = [];
  const trace = new Tracer(store, { ringSize: 100 });
  const logs: Parameters<Logger>[0][] = [];
  const sent: { adapterId: string; chatId: string; text: string }[] = [];
  const scheduled: number[] = [];
  /** The requester task of each check the gateway asked the launcher for. */
  const checks: (string | undefined)[] = [];
  const delivered = Promise.withResolvers<void>();
  let ipc: ReturnType<typeof connectToGateway> | undefined;
  let bootApproved: Awaited<ReturnType<typeof proposeAtBoot>> | undefined;
  const proposeAtBoot = (proposal: UpdateProposal) =>
    ipc!.request('propose', { ...proposal, boot: true });
  const adapter = (id: string, kind: string): PlatformAdapter => ({
    id,
    kind,
    capabilities: {
      outboundPush: kind === 'fake' ? 'metered' : 'free',
      outboundRate: { minIntervalMs: 0 },
      inlineButtons,
    },
    async start(context) {
      if (id === telegram) ownerContext = context;
    },
    async stop() {},
    async send(message: OutboundMessage) {
      if (id === telegram) beforeSend?.(message);
      outbound.push(message);
      sent.push({ adapterId: id, chatId: message.chatId, text: message.text });
      return { messageId: `sent-${sent.length}` };
    },
  });
  // The fake platform is configured first, so it is the primary channel.
  const primary = adapter(fallback, 'fake');
  const preferred = adapter(telegram, 'telegram');
  const registry = new PluginRegistry([
    ...plugins,
    {
      name: 'test',
      adapters: {
        fake: () => primary,
        telegram: () => preferred,
      },
    },
  ]);
  t.after(async () => {
    try {
      for (const gateway of gateways) await gateway.stop();
    } finally {
      ipc?.close();
      store.close();
      await rm(workspace, { recursive: true, force: true });
    }
  });
  return {
    scheduled,
    checks,
    async configure({
      agents,
      checkMinutes,
      locale = 'en',
      owners = owner,
      startup,
      telegramEnabled = true,
    }: {
      agents?: { id: string; kind: string; model: string }[];
      checkMinutes?: number;
      locale?: 'en' | 'zh-TW';
      owners?: string | string[];
      startup?: boolean;
      telegramEnabled?: boolean;
    } = {}) {
      await writeFile(
        join(workspace, 'tsugimori.json'),
        JSON.stringify({
          ...(agents && { agents, defaultAgent: agents[0]?.id }),
          locale,
          notifications: startup === undefined ? undefined : { startup },
          update: checkMinutes === undefined ? undefined : { checkMinutes },
          owner: { [telegram]: owners },
          platforms: [
            { id: fallback, kind: 'fake' },
            {
              id: telegram,
              kind: 'telegram',
              enabled: telegramEnabled,
              tokenEnv: 'TEST_STARTUP_NOTICE_TOKEN',
            },
          ],
        }),
      );
    },
    delivered: delivered.promise,
    logs,
    async grantOperator(userId: string) {
      await writeFile(
        join(workspace, 'permissions.json'),
        JSON.stringify({
          grants: [{ user: `${telegram}:${userId}`, items: ['*'] }],
        }),
      );
    },
    get ipc() {
      return ipc!;
    },
    /** Asks the gateway to drain for an update. */
    async drain(request: { id: string; sha: string }) {
      return ipc!.request('drain', request);
    },
    get bootApproved() {
      return bootApproved;
    },
    store,
    emit: (event: Parameters<AdapterContext['emit']>[0]) =>
      ownerContext!.emit(event),
    outbound,
    marker,
    outcomes: () =>
      logs
        .filter(({ event }) => event === 'gateway.startup_notice')
        .map(({ outcome }) => outcome),
    pairFallback() {
      const auth = new Auth({ store });
      const code = auth.createPairingCode(fallback);
      assert.ok(auth.claimPairing(fallback, owner, code));
    },
    preferred,
    primary,
    record(
      adapterId: string,
      chatId: string,
      userId = owner,
      kind: 'dm' | 'group' = 'dm',
    ) {
      const chat = { adapterId, chatId };
      store.recordInbound(
        { ...chat, kind, title: null },
        { adapterId, userId, display: null },
        {
          ...chat,
          direction: 'inbound',
          messageId: 'history',
          userId,
          replyTo: null,
          threadId: null,
          text: 'history',
          raw: null,
        },
      );
    },
    sent,
    trace,
    async start({
      boot = false,
      outdated = false,
      resume = true,
      revision = sha,
      startupHoldMs = undefined as number | undefined,
    } = {}) {
      const gatewayPort = new Channel();
      const launcherPort = new Channel();
      launcherPort.peer = gatewayPort;
      gatewayPort.peer = launcherPort;
      const connected = sha ? connectToLauncher(gatewayPort) : undefined;
      ipc?.close();
      if (sha)
        ipc = connectToGateway(
          launcherPort,
          { sha: revision!, bootloaderOutdated: outdated },
          {
            bootCheck: async () => {
              if (resume) await ipc!.request('resume', undefined);
              if (!boot) return {};
              const update = {
                commitCount: 1,
                commits: [{ sha: 'b'.repeat(40), subject: 'fix: deploy' }],
                from: sha,
                to: 'b'.repeat(40),
                migrations: true,
              };
              void proposeAtBoot(update).then((approval) => {
                bootApproved = approval;
              });
              return { update };
            },
            check: ({ requesterTask }) => {
              checks.push(requesterTask);
              return { status: 'checked', latest: 'c'.repeat(40) };
            },
            scheduleChecks: ({ checkMinutes }) => {
              scheduled.push(checkMinutes);
            },
          },
          () => {},
        );
      const connection = await connected;
      const gateway = new Gateway({
        setup: { findProgram: present },
        workspace,
        registry,
        store,
        trace,
        updates: connection ? { connection, startupHoldMs } : undefined,
        log: (entry) => {
          logs.push(entry);
          if (
            entry.event === 'gateway.startup_notice' &&
            entry.outcome === 'sent'
          )
            delivered.resolve();
        },
      });
      gateways.push(gateway);
      await gateway.start();
      return gateway;
    },
  };
}

test('sends once per start to the owner DM on the first configured platform and reports the previous stop', async (t) => {
  const f = await fixture(t, '123456789abcdef');
  f.pairFallback();
  f.record(fallback, 'fallback-dm');
  f.record(telegram, owner);
  await f.configure({ locale: 'zh-TW' });
  const first = await f.start();
  await assert.rejects(readFile(f.marker), { code: 'ENOENT' });
  await first.stop();
  assert.equal(await readFile(f.marker, 'utf8'), '');

  const second = await f.start();
  await assert.rejects(readFile(f.marker), { code: 'ENOENT' });
  await second.stop();
  await unlink(f.marker);
  await f.start();

  assert.deepEqual(f.sent, [
    {
      adapterId: fallback,
      chatId: 'fallback-dm',
      text: '已啟動（版本 1234567）。',
    },
    {
      adapterId: fallback,
      chatId: 'fallback-dm',
      text: '已啟動（版本 1234567）。上次是正常關閉。',
    },
    {
      adapterId: fallback,
      chatId: 'fallback-dm',
      text: '已啟動（版本 1234567）。上次沒有正常關閉（可能是當機或被強制結束）。',
    },
  ]);
  assert.deepEqual(f.outcomes(), ['sent', 'sent', 'sent']);
  assert.ok(
    !f.logs.some(({ event }) => event.startsWith('gateway.owner_')),
    'a delivery through the primary platform logs no fallback',
  );
});

test('falls back past a primary platform without a paired owner and logs why', async (t) => {
  const f = await fixture(t);
  f.record(telegram, owner);
  await f.configure();
  await f.start();
  assert.deepEqual(f.sent, [
    { adapterId: telegram, chatId: owner, text: 'Gateway started.' },
  ]);
  assert.deepEqual(
    f.logs.filter(({ event }) => event === 'gateway.owner_route_skipped'),
    [
      {
        level: 'warn',
        event: 'gateway.owner_route_skipped',
        target: 'gateway.startup_notice',
        adapterId: fallback,
        reason: 'no_owner',
      },
    ],
  );
});

test(
  'logs a disabled notice and honors config reload without sending twice',
  { timeout: 5_000 },
  async (t) => {
    const f = await fixture(t);
    f.record(telegram, owner);
    await f.configure({ startup: false });
    const gateway = await f.start();
    assert.deepEqual(f.sent, []);
    assert.deepEqual(f.outcomes(), ['disabled']);

    await f.configure();
    await f.delivered;
    await gateway.activateLogin({ category: 'platform', id: telegram });
    await gateway.idle();
    assert.deepEqual(f.sent, [
      { adapterId: telegram, chatId: owner, text: 'Gateway started.' },
    ]);
    assert.deepEqual(f.outcomes(), ['disabled', 'sent']);
  },
);

test('logs no owner DM when only a group and another user’s DM are attached', async (t) => {
  const f = await fixture(t);
  f.record(telegram, owner, owner, 'group');
  f.record(telegram, 'other-dm', 'other');
  await f.configure();
  await f.start();
  assert.deepEqual(f.sent, []);
  assert.deepEqual(f.outcomes(), ['no_owner_dm']);
});

test(
  'sends the pending startup notice when an owner platform attaches',
  { timeout: 5_000 },
  async (t) => {
    const f = await fixture(t);
    f.record(telegram, owner);
    await f.configure({ telegramEnabled: false });
    await f.start();
    assert.deepEqual(f.sent, []);
    assert.deepEqual(f.outcomes(), ['no_owner_dm']);

    await f.configure();
    await f.delivered;
    assert.deepEqual(f.sent, [
      { adapterId: telegram, chatId: owner, text: 'Gateway started.' },
    ]);
    assert.deepEqual(f.outcomes(), ['no_owner_dm', 'sent']);
  },
);

test('falls back in config order when the primary platform definitively rejects delivery, logging the error in full', async (t) => {
  const f = await fixture(t);
  f.record(telegram, owner);
  f.pairFallback();
  f.record(fallback, 'fallback-dm');
  f.primary.send = async () => {
    throw new SendFailure(
      { deliveryUnknown: false, parts: [] },
      new Error('Chat unavailable'),
    );
  };
  await f.configure();
  await f.start();
  assert.deepEqual(f.sent, [
    { adapterId: telegram, chatId: owner, text: 'Gateway started.' },
  ]);
  assert.deepEqual(f.outcomes(), ['sent']);
  const failures = f.logs.filter(
    ({ event }) => event === 'gateway.owner_delivery_failed',
  );
  assert.equal(failures.length, 1);
  assert.equal(failures[0]?.adapterId, fallback);
  assert.equal(failures[0]?.target, 'gateway.startup_notice');
  assert.equal(failures[0]?.outcome, 'failed');
  assert.match(failures[0]?.error ?? '', /Chat unavailable/);
});

test('stops the fallback when the primary platform may have delivered', async (t) => {
  const f = await fixture(t);
  f.record(telegram, owner);
  f.pairFallback();
  f.record(fallback, 'fallback-dm');
  f.primary.send = async () => {
    throw new SendFailure(
      { deliveryUnknown: true, parts: [] },
      new Error('Connection reset'),
    );
  };
  await f.configure();
  await f.start();
  assert.deepEqual(f.sent, []);
  assert.deepEqual(f.outcomes(), ['delivery_unknown']);
});

test('sends the update card through the primary platform, falling back when it fails', async (t) => {
  const from = 'a'.repeat(40);
  const to = 'b'.repeat(40);
  const f = await fixture(t, from);
  f.record(telegram, owner);
  f.pairFallback();
  f.record(fallback, 'fallback-dm');
  await f.configure({ startup: false });
  await f.start();
  const proposal = {
    from,
    to,
    commitCount: 1,
    commits: [{ sha: to, subject: 'fix: deploy' }],
    migrations: false,
  };
  const pending = await f.ipc.request('propose', proposal);
  assert.equal(pending.status, 'pending');
  assert.equal(f.store.getApproval(pending.id)?.adapterId, fallback);
  assert.equal(f.sent[0]?.adapterId, fallback);
  assert.equal(f.sent[0]?.chatId, 'fallback-dm');

  // A card the primary platform rejects is cancelled and sent on the next one.
  f.primary.send = async () => {
    throw new SendFailure(
      { deliveryUnknown: false, parts: [] },
      new Error('Push quota exhausted'),
    );
  };
  const next = await f.ipc.request('propose', {
    ...proposal,
    to: 'c'.repeat(40),
  });
  assert.equal(next.status, 'pending');
  const card = f.store.getApproval(next.id);
  assert.equal(card?.adapterId, telegram);
  assert.equal(card?.requester, owner);
  assert.deepEqual(
    f.sent.map(({ adapterId }) => adapterId),
    [fallback, telegram],
  );
  assert.ok(
    f.logs.some(
      ({ event, adapterId, target, error }) =>
        event === 'gateway.owner_delivery_failed' &&
        adapterId === fallback &&
        target === 'update.approval' &&
        /Push quota exhausted/.test(error ?? ''),
    ),
  );
});

for (const locale of ['en', 'zh-TW'] as const) {
  test(`releases a startup hold the launcher never ends and tells the owner in ${locale}`, async (t) => {
    const f = await fixture(t, 'a'.repeat(40));
    f.record(telegram, owner);
    await f.configure({ locale });
    await f.start({ resume: false, startupHoldMs: 30 });
    await f.delivered;
    assert.equal(
      f.logs.filter(({ event }) => event === 'gateway.startup_hold_expired')
        .length,
      1,
    );
    // The launcher may have crashed before logging anything, so the notice
    // must not name a launcher event.
    const notice =
      locale === 'en'
        ? 'The gateway resumed on its own: the update launcher did not confirm startup within 1 minute. Messages and schedules run normally. Check the launcher log for the cause.'
        : '閘道器已自行恢復運作：更新啟動器在 1 分鐘內沒有確認啟動完成。訊息與排程會照常處理。請查看啟動器日誌找出原因。';
    while (!f.sent.some(({ text }) => text === notice))
      await new Promise((resolve) => setTimeout(resolve, 5));
    assert.ok(f.sent.every(({ chatId }) => chatId === owner));
    // A late resume from the launcher is harmless.
    await f.ipc.request('resume', undefined);
  });
}

test('uses the hello revision and embeds the owner approval in the startup notice', async (t) => {
  const sha = 'a'.repeat(40);
  const f = await fixture(t, sha, true);
  f.record(telegram, owner);
  await f.configure();
  await f.start({ boot: true });
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0]?.chatId, owner);
  assert.match(
    f.sent[0]!.text,
    /^Gateway started \(version aaaaaaa\)\.\n\nFramework update available\n/,
  );
  assert.match(
    f.sent[0]!.text,
    /Current version aaaaaaa → new version bbbbbbb \(1 commit\)\n• bbbbbbb fix: deploy\nIncludes database migrations\./,
  );
  assert.ok(!f.sent[0]!.text.includes('https://github.com/'));
  assert.equal(f.outbound[0]?.buttons?.length, 2);
  assert.equal(f.bootApproved?.status, 'pending');
  const { id } = f.bootApproved;
  assert.deepEqual(await f.ipc.request('status', undefined), {
    agents: [],
    platforms: [
      { id: fallback, attached: true },
      { id: telegram, attached: true },
    ],
    schemaMatches: true,
    sha,
  });
  const callback = {
    type: 'callback' as const,
    chatId: owner,
    messageId: 'sent-1',
    callbackId: f.outbound[0]!.buttons![0]!.id,
  };
  await f.emit({ ...callback, userId: 'other-user' });
  assert.deepEqual(await f.ipc.request('approval', { id }), {
    status: 'pending',
  });
  await f.emit({ ...callback, userId: owner });
  assert.equal((await f.ipc.request('approval', { id })).status, 'approved');
  assert.ok('database' in (await f.drain({ id, sha })));
  await f.ipc.request('resume', undefined);
  await f.ipc.request('report', {
    approvalId: id,
    report: { kind: 'updated', sha: 'b'.repeat(40) },
  });
  assert.equal(f.outbound[1]?.replyTo, 'sent-1');
  assert.equal(f.outbound[1]?.text, 'Updated to bbbbbbb.');
});

test('an owner list sends notices and the update card only to the first owner, and any listed owner decides', async (t) => {
  const sha = 'a'.repeat(40);
  const second = '80';
  const f = await fixture(t, sha, true);
  f.record(telegram, owner);
  f.record(telegram, second, second);
  await f.configure({ owners: [owner, second, owner] });
  await f.start({ boot: true });
  assert.equal(f.sent.length, 1);
  assert.deepEqual(
    f.sent.map(({ adapterId, chatId }) => [adapterId, chatId]),
    [[telegram, owner]],
  );
  assert.equal(f.bootApproved?.status, 'pending');
  const { id } = f.bootApproved;
  assert.equal(f.store.getApproval(id)?.requester, owner);
  const callback = {
    type: 'callback' as const,
    chatId: owner,
    messageId: 'sent-1',
    callbackId: f.outbound[0]!.buttons![0]!.id,
  };
  await f.emit({ ...callback, userId: 'other-user' });
  assert.deepEqual(await f.ipc.request('approval', { id }), {
    status: 'pending',
  });
  await f.emit({ ...callback, userId: second });
  assert.equal((await f.ipc.request('approval', { id })).status, 'approved');
  assert.equal(f.store.getApproval(id)?.decidedBy, second);

  // Owner-only commands work for the second owner and not for others.
  const command = (messageId: string, text: string, userId: string) =>
    f.emit({
      type: 'message',
      chatId: 'room',
      chatKind: 'group',
      messageId,
      text,
      userId,
    });
  await command('1', '/update auto on', 'other-user');
  assert.equal(f.store.autoUpdateEnabled(), false);
  await command('2', '/update auto on', second);
  assert.equal(f.store.autoUpdateEnabled(), true);
  assert.ok(
    f.sent.every(({ chatId }) => chatId !== second),
    'nothing is sent to the second owner’s DM',
  );
});

test('localizes the approval prompt and rollback report in Traditional Chinese', async (t) => {
  const sha = 'a'.repeat(40);
  const next = 'b'.repeat(40);
  const compareUrl = `https://github.com/example/framework/compare/${sha}...${next}`;
  const f = await fixture(t, sha);
  f.record(telegram, owner);
  await f.configure({ locale: 'zh-TW', startup: false });
  await f.start();
  const commits = Array.from({ length: 23 }, (_, i) => ({
    sha: i.toString(16).padStart(7, '0').padEnd(40, 'd'),
    subject: `Commit ${i}`,
  }));
  const pending = await f.ipc.request('propose', {
    commitCount: 23,
    commits,
    compareUrl,
    from: sha,
    to: next,
    migrations: false,
  });
  assert.equal(pending.status, 'pending');
  const { id } = pending;
  const lines = f.sent[0]!.text.split('\n');
  assert.deepEqual(lines.slice(0, 24), [
    '有框架更新可用，要部署嗎？',
    '目前版本 aaaaaaa → 新版本 bbbbbbb（23 筆提交）',
    ...commits
      .slice(0, 20)
      .map(({ sha, subject }) => `• ${sha.slice(0, 7)} ${subject}`),
    '…還有 3 筆提交',
    '資料庫沒有變更。',
  ]);
  assert.match(
    f.sent[0]!.text,
    /背景建置並執行檢查。.*gateway 閒置才切換版本.*約需幾秒鐘。.*自動還原資料庫並切回原版本。/,
  );
  assert.ok(lines.includes(`在 GitHub 上比較版本：${compareUrl}`));
  assert.equal(lines.at(-1), '回覆 yes 同意，no 拒絕。');
  // The card shows the URL as is and links exactly it.
  const card = f.outbound[0]!;
  assert.equal(card.approval, true);
  assert.equal(card.format, undefined);
  assert.deepEqual(card.entities, [
    {
      type: 'text_link',
      offset: card.text.indexOf(compareUrl),
      length: compareUrl.length,
      url: compareUrl,
    },
  ]);
  await f.ipc.request('report', {
    approvalId: id,
    report: {
      kind: 'rolled_back',
      sha,
      reason: {
        kind: 'health_failed',
        failure: {
          kind: 'revision_mismatch',
          sha: next,
          logTail: 'raw line\n  indented detail',
        },
      },
    },
  });
  assert.equal(f.outbound[1]?.replyTo, 'sent-1');
  assert.equal(
    f.outbound[1]?.text,
    '已退回 aaaaaaa：健康檢查沒通過：gateway 的版本與 bbbbbbb 不符。\nraw line\n  indented detail',
  );
});

test('a failure report closes the pending update card', async (t) => {
  const sha = 'a'.repeat(40);
  const next = 'b'.repeat(40);
  const f = await fixture(t, sha);
  f.record(telegram, owner);
  await f.configure({ startup: false });
  await f.start();
  const pending = await f.ipc.request('propose', {
    commitCount: 1,
    commits: [{ sha: next, subject: 'fix: deploy' }],
    from: sha,
    to: next,
    migrations: false,
  });
  assert.equal(pending.status, 'pending');
  const { id } = pending;
  await f.ipc.request('report', {
    approvalId: id,
    report: { kind: 'build_failed', step: 'check', detail: 'tests failed' },
  });
  assert.deepEqual(await f.ipc.request('approval', { id }), {
    status: 'ended',
  });
  assert.equal(f.store.getApproval(id)?.status, 'expired');
  assert.equal(f.outbound.at(-1)?.replyTo, 'sent-1');
});

test('includes text approval instructions and the bootloader installer when needed', async (t) => {
  const f = await fixture(t, 'a'.repeat(40));
  f.record(telegram, owner);
  await f.configure();
  await f.start({ boot: true, outdated: true });
  assert.equal(f.sent.length, 1);
  // An approval card is not Markdown: the installer command is a code
  // entity and the compare URL a link, with the text as written.
  const card = f.outbound[0]!;
  assert.equal(card.format, undefined);
  assert.match(card.text, /The bootloader changed\. Re-run the installer:\n/);
  assert.ok(!card.text.includes('\\'));
  const command = card.text.indexOf(`\n${installCommand}\n`) + 1;
  assert.ok(command > 0);
  assert.deepEqual(
    card.entities?.find(({ type }) => type === 'code'),
    { type: 'code', offset: command, length: installCommand.length },
  );
  assert.match(card.text, /Reply yes to approve or no to deny\.$/);
  assert.equal(f.outbound[0]?.buttons, undefined);
});

test('the bootloader notice is translated and marks the installer command as code', () => {
  for (const locale of ['en', 'zh-TW'] as const) {
    const text = chatSetupText(
      systemMessages(locale).bootloaderOutdated(installCommand),
    );
    assert.equal(text.format, 'markdown');
    assert.ok(text.text.endsWith(`\n\`${installCommand}\``));
  }
  assert.match(
    systemMessages('zh-TW').bootloaderOutdated(installCommand),
    /^啟動程式（bootloader）有更新/,
  );
});

test('reuses pending and denied proposals across checks and expires older cards', async (t) => {
  const sha = 'a'.repeat(40);
  const f = await fixture(t, sha, true);
  f.record(telegram, owner);
  await f.configure({ startup: false });
  const gateway = await f.start();
  const proposal = {
    commitCount: 1,
    commits: [{ sha: 'b'.repeat(40), subject: 'fix: deploy' }],
    from: sha,
    to: 'b'.repeat(40),
    migrations: true,
  };
  const first = await f.ipc.request('propose', proposal);
  assert.equal(first.status, 'pending');
  assert.deepEqual(await f.ipc.request('propose', proposal), first);
  await gateway.stop();
  await f.start();
  assert.deepEqual(await f.ipc.request('propose', proposal), first);
  const secondProposal = { ...proposal, to: 'c'.repeat(40) };
  const second = await f.ipc.request('propose', secondProposal);
  assert.equal(second.status, 'pending');
  assert.equal(f.store.getApproval(first.id)?.status, 'expired');
  assert.equal(f.sent.length, 2);
  await f.emit({
    type: 'callback',
    chatId: owner,
    messageId: 'sent-2',
    userId: owner,
    callbackId: f.outbound[1]!.buttons![1]!.id,
  });
  assert.equal(f.store.getApproval(second.id)?.status, 'denied');
  assert.deepEqual(await f.ipc.request('propose', secondProposal), {
    status: 'skipped',
  });
  assert.equal(f.sent.length, 2);
});

test('only the owner can change update settings and /update shows the running and latest revisions', async (t) => {
  const f = await fixture(t, 'a'.repeat(40));
  f.record(telegram, owner);
  await f.configure({ checkMinutes: 5, startup: false, locale: 'zh-TW' });
  await f.grantOperator('55');
  const gateway = await f.start();
  const command = (messageId: string, text: string, userId = owner) =>
    f.emit({
      type: 'message',
      chatId: 'room',
      chatKind: 'group',
      messageId,
      text,
      userId,
    });
  await command('1', '/update');
  assert.equal(
    f.sent.at(-1)?.text,
    '目前版本 aaaaaaa，最新版本 ccccccc。\n自動更新已關閉。每 5 分鐘檢查一次更新。',
  );
  await command('2', '/update auto on', '55');
  assert.equal(
    f.sent.at(-1)?.text,
    '只有擁有者或具備對應更新授權的代理操作者可以管理更新。',
  );
  assert.equal(f.store.autoUpdateEnabled(), false);
  await command('3', '/update auto on');
  assert.equal(f.sent.at(-1)?.text, '自動更新已開啟。每 5 分鐘檢查一次更新。');
  await command('4', '/update interval 4');
  assert.equal(f.sent.at(-1)?.text, '檢查間隔至少要 5 分鐘。');
  await command('5', '/update interval 30', '55');
  assert.equal(
    f.sent.at(-1)?.text,
    '只有擁有者或具備對應更新授權的代理操作者可以管理更新。',
  );
  await command('6', '/update interval 30');
  assert.equal(f.sent.at(-1)?.text, '自動更新已開啟。每 30 分鐘檢查一次更新。');
  assert.deepEqual(f.scheduled, [30]);
  await gateway.stop();
  await f.start();
  await command('7', '/update auto off');
  assert.equal(f.sent.at(-1)?.text, '自動更新已關閉。每 30 分鐘檢查一次更新。');
});

test('the system supersedes a pending card and keeps its approval valid after auto updates are disabled', async (t) => {
  const from = 'a'.repeat(40);
  const to = 'b'.repeat(40);
  const f = await fixture(t, from, true);
  f.record(telegram, owner);
  await f.configure({ startup: false });
  await f.start();
  const proposal = {
    from,
    to,
    commitCount: 1,
    commits: [{ sha: to, subject: 'fix: deploy' }],
    migrations: true,
  };
  const pending = await f.ipc.request('propose', proposal);
  assert.equal(pending.status, 'pending');
  f.store.setAutoUpdate(true);
  const approved = await f.ipc.request('propose', proposal);
  assert.equal(approved.status, 'approved');
  assert.equal(approved.automatic, true);
  assert.equal(f.store.getApproval(pending.id)?.status, 'expired');
  assert.equal(f.store.getApproval(approved.id)?.decidedBy, 'system');
  assert.deepEqual(
    f.logs.filter(({ event }) => event === 'update.auto_approved'),
    [
      {
        level: 'info',
        event: 'update.auto_approved',
        from,
        to,
        approvalId: approved.id,
        decidedBy: 'system',
      },
    ],
  );
  assert.equal(f.outbound.filter(({ approval }) => approval).length, 1);
  f.store.setAutoUpdate(false);
  assert.ok('database' in (await f.drain({ id: approved.id, sha: from })));
});

test('sends automatic outcome notices directly to the owner in the configured locale', async (t) => {
  const from = 'a'.repeat(40);
  const to = 'b'.repeat(40);
  const f = await fixture(t, from, true);
  f.record(telegram, owner);
  await f.configure({ startup: false, locale: 'zh-TW' });
  f.store.setAutoUpdate(true);
  await f.start();
  const approved = await f.ipc.request('propose', {
    from,
    to,
    commitCount: 1,
    commits: [{ sha: to, subject: 'fix: deploy' }],
    migrations: true,
  });
  assert.equal(approved.status, 'approved');
  assert.equal(f.sent.length, 0);
  await f.ipc.request('report', {
    approvalId: approved.id,
    report: { kind: 'updated', sha: to },
  });
  assert.deepEqual(f.sent[0], {
    adapterId: telegram,
    chatId: owner,
    text: '框架已自動更新\n目前版本 aaaaaaa → 新版本 bbbbbbb（1 筆提交）\n• bbbbbbb fix: deploy\n包含資料庫遷移。',
  });
  await f.ipc.request('report', {
    approvalId: approved.id,
    report: {
      kind: 'build_failed',
      step: 'build',
      detail: 'expected build failure',
    },
  });
  assert.equal(
    f.sent[1]?.text,
    '建置失敗：expected build failure\n版本 bbbbbbb 已標記為失敗，之後檢查更新時會略過。',
  );
  assert.ok(f.outbound.every(({ buttons, replyTo }) => !buttons && !replyTo));
});

test('update drain reports busy while a background job runs', async (t) => {
  const sha = 'a'.repeat(40);
  let jobs: TaskJobs | undefined;
  let jobId: string | undefined;
  const f = await fixture(t, sha, false, [
    {
      name: 'jobs-test',
      agents: {
        fake: ({ id }) => ({
          id,
          kind: 'fake',
          loop: 'external',
          start: async () => {},
          stop: async () => {},
          async *run(request) {
            const prompt = request.context.findLast(
              ({ source }) => source === 'message',
            )?.content;
            if (prompt === 'start') {
              const tool = request.tools.find(
                ({ name }) => name === 'runner.start',
              )!;
              jobId = ((await tool.run({})) as { id: string }).id;
            }
            yield { type: 'text.final', text: 'Done' };
          },
        }),
      },
      createTaskTools(ctx) {
        jobs = ctx.jobs;
        return {
          tools: [
            {
              name: 'runner.start',
              description: 'Start a remote job',
              schema: { type: 'object' },
              run: async () =>
                ctx.jobs.start({ provider: 'remote', label: 'remote' }),
            },
          ],
        };
      },
    },
  ]);
  f.record(telegram, owner);
  await f.configure({
    startup: false,
    agents: [{ id: 'test', kind: 'fake', model: 'm' }],
  });
  const gateway = await f.start();
  await f.emit({
    type: 'message',
    chatId: owner,
    chatKind: 'dm',
    messageId: 'go',
    userId: owner,
    text: 'start',
  });
  while (!jobId) await delay(5, undefined, { signal: t.signal });
  await gateway.idle();
  f.store.setAutoUpdate(true);
  const approved = await f.ipc.request('propose', {
    from: sha,
    to: 'b'.repeat(40),
    commitCount: 1,
    commits: [{ sha: 'b'.repeat(40), subject: 'fix: deploy' }],
    migrations: false,
  });
  assert.equal(approved.status, 'approved');
  f.store.setAutoUpdate(false);
  assert.deepEqual(await f.drain({ id: approved.id, sha }), {
    busy: true,
  });
  assert.equal(
    await jobs!.complete(jobId, { status: 'done', output: 'ok' }),
    true,
  );
  while (!f.store.getJob(jobId)?.notifiedAt)
    await delay(5, undefined, { signal: t.signal });
  await gateway.idle();
  assert.ok('database' in (await f.drain({ id: approved.id, sha })));
});

const group = '-1001';
const running = 'a'.repeat(40);
async function until(ready: () => boolean) {
  const deadline = Date.now() + 2_000;
  while (!ready()) {
    if (Date.now() > deadline) assert.fail('timed out');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const deniedText =
  'Not going ahead this time — feel free to adjust it and ask me again.';

/** Rejects a reply to an ID that is not a Telegram message ID, as Telegram does. */
function rejectInvalidReply(message: OutboundMessage) {
  if (message.replyTo !== undefined && !/^\d+$/u.test(message.replyTo))
    throw new SendFailure(
      { deliveryUnknown: false, parts: [] },
      new Error('Bad Request: invalid reply message'),
    );
}

/** A running task in the group, started by a platform message or by the gateway. */
function startTask(
  f: Awaited<ReturnType<typeof fixture>>,
  id: string,
  sourceMessageId: string,
  reason: 'job' | 'scheduled' | 'mention' | 'update',
  chatId = group,
) {
  const chat = { adapterId: telegram, chatId };
  const stored = f.store.recordInbound(
    { ...chat, kind: 'group', title: null },
    { adapterId: telegram, userId: owner, display: null },
    {
      ...chat,
      direction: 'inbound',
      messageId: sourceMessageId,
      userId: owner,
      replyTo: null,
      threadId: null,
      text: 'start',
      raw: null,
    },
  )!;
  const now = Date.now();
  f.store.createTask({
    ...chat,
    id,
    sourceMessageId,
    agentId: 'test',
    model: 'fixture',
    status: 'running',
    createdAt: now,
    startedAt: now,
    finishedAt: null,
  });
  f.store.saveTrigger(
    {
      ...chat,
      messageId: sourceMessageId,
      at: now,
      triggered: true,
      reason,
      taskId: id,
    },
    stored.seq,
  );
}

/** A pending tool approval for the task, with its card at `card` in the group. */
function requestApproval(
  f: Awaited<ReturnType<typeof fixture>>,
  taskId: string,
  card: string,
) {
  const id = `approval-${taskId}`;
  f.store.createApproval({
    adapterId: telegram,
    chatId: group,
    id,
    taskId,
    action: 'tool',
    // Someone other than the owner who decides it, so its outcome is told.
    requester: 'member',
    resource: { type: 'global' },
    status: 'pending',
    requestedAt: Date.now(),
    approverId: null,
    continuation: null,
    expiresAt: Date.now() + 60_000,
    decidedAt: null,
    decidedBy: null,
    promptFormat: null,
    promptMessageId: null,
  });
  f.store.linkApproval(id, card);
  return id;
}

for (const [reason, source] of [
  ['job', 'job:0be7cff3:-3'],
  ['scheduled', 'schedule:abc:1796730568488'],
  ['update', 'update:card'],
] as const)
  test(`an update report about a ${reason} turn goes to its chat without replying to the gateway's message`, async (t) => {
    const f = await fixture(t, running, false, [], rejectInvalidReply);
    f.record(telegram, owner);
    await f.configure();
    await f.start();
    startTask(f, 'task', source, reason);
    const before = f.outbound.length;
    await f.ipc.request('report', {
      requesterTask: 'task',
      report: { kind: 'awaiting_approval', sha: running },
    });
    assert.deepEqual(
      f.outbound
        .slice(before)
        .map(({ chatId, replyTo, text }) => ({ chatId, replyTo, text })),
      [
        {
          chatId: group,
          replyTo: undefined,
          text: updateReportText('en', {
            kind: 'awaiting_approval',
            sha: running,
          }),
        },
      ],
    );
    assert.ok(!f.logs.some(({ event }) => event === 'update.report_failed'));
  });

test('an update report about a turn from a platform message still replies to it', async (t) => {
  const f = await fixture(t, running, false, [], rejectInvalidReply);
  f.record(telegram, owner);
  await f.configure();
  await f.start();
  startTask(f, 'task', '1719', 'mention');
  const before = f.outbound.length;
  await f.ipc.request('report', {
    requesterTask: 'task',
    report: { kind: 'previously_failed', sha: running },
  });
  assert.deepEqual(
    f.outbound
      .slice(before)
      .map(({ chatId, replyTo, text }) => ({ chatId, replyTo, text })),
    [
      {
        chatId: group,
        replyTo: '1719',
        text: updateReportText('en', {
          kind: 'previously_failed',
          sha: running,
        }),
      },
    ],
  );
});

test('a failed update report is sent once, fails at once, and logs and traces the full error', async (t) => {
  const secret = '123456:failed-report-secret';
  process.env.TEST_STARTUP_NOTICE_TOKEN = secret;
  t.after(() => delete process.env.TEST_STARTUP_NOTICE_TOKEN);
  // The secret is in the cause's message and in a stack frame, so both need redaction.
  const cause = new Error(`Request with ${secret} failed`);
  cause.stack = `Error: Request with ${secret} failed\n    at send (/srv/${secret}/client.js:1:1)`;
  let attempts = 0;
  const f = await fixture(t, running, false, [], (message) => {
    if (message.chatId !== group) return;
    attempts++;
    // A platform reports a rejected send as a SendFailure carrying its error.
    throw new SendFailure(
      { deliveryUnknown: false, parts: [] },
      new Error('Bad Request: chat not found', { cause }),
    );
  });
  f.record(telegram, owner);
  await f.configure();
  await f.start();
  startTask(f, 'task', '1719', 'mention');
  const started = Date.now();
  await assert.rejects(
    f.ipc.request('report', {
      requesterTask: 'task',
      report: { kind: 'awaiting_approval', sha: running },
    }),
    { message: 'Platform send failed' },
  );
  assert.ok(Date.now() - started < 1_000, 'the report is not retried');
  assert.equal(attempts, 1);
  const logged = f.logs.find(({ event }) => event === 'update.report_failed');
  assert.equal(logged?.level, 'error');
  assert.equal(logged?.kind, 'awaiting_approval');
  assert.equal(logged?.taskId, 'task');
  const error = String(logged?.error);
  assert.match(
    error,
    /^Error: Platform send failed\n {4}at [^]*\nCaused by: Error: Bad Request: chat not found\n {4}at [^]*\nCaused by: Error: Request with \[redacted\] failed\n {4}at /u,
  );
  assert.ok(error.includes('at send (/srv/[redacted]/client.js:1:1)'), error);
  assert.ok(!error.includes(secret));
  const span = f.trace.recent.find(
    ({ name }) => name === 'update.report_failed',
  );
  assert.equal(span?.status, 'error');
  assert.equal(span?.attrs.error, error);
});

for (const [reason, source] of [
  ['job', 'job:0be7cff3:-3'],
  ['scheduled', 'schedule:abc:1796730568488'],
  ['mention', '1719'],
] as const)
  test(`an approval outcome for a ${reason} turn replies to ${reason === 'mention' ? 'its source message' : 'the approval card'}`, async (t) => {
    const f = await fixture(t, running, true, [], rejectInvalidReply);
    f.record(telegram, owner);
    await f.configure();
    await f.start();
    startTask(f, 'task', source, reason);
    const id = requestApproval(f, 'task', '500');
    const before = f.outbound.length;
    await f.emit({
      type: 'callback',
      chatId: group,
      userId: owner,
      messageId: '500',
      callbackId: approvalCallbackId(id, 'deny'),
    });
    await until(() => f.outbound.some(({ text }) => text === deniedText));
    assert.equal(f.store.getApproval(id)?.status, 'denied');
    const outcome = f.outbound
      .slice(before)
      .filter(({ text }) => text === deniedText);
    assert.deepEqual(
      outcome.map(({ chatId, replyTo }) => ({ chatId, replyTo })),
      [{ chatId: group, replyTo: reason === 'mention' ? '1719' : '500' }],
    );
  });

const next = 'b'.repeat(40);
const deployProposal = {
  from: running,
  to: next,
  commitCount: 1,
  commits: [{ sha: next, subject: 'fix: deploy' }],
  migrations: false,
};

/**
 * A fixture whose agent answers an update wake with the wake's first line,
 * so the reply shows which chat was woken with which result. A turn whose
 * message is `check` calls `system.check_update` and keeps its result.
 */
async function wakeFixture(t: TestContext) {
  const prompts: string[] = [];
  const results: unknown[] = [];
  const gate = { held: undefined as Promise<void> | undefined };
  const f = await fixture(t, running, false, [
    {
      name: 'update-wake-test',
      agents: {
        fake: ({ id }) => ({
          id,
          kind: 'fake',
          loop: 'external',
          start: async () => {},
          stop: async () => {},
          async *run(request) {
            const prompt = String(
              request.context.findLast(({ source }) => source === 'message')
                ?.content ?? '',
            );
            prompts.push(prompt);
            if (prompt === 'check') {
              const tool = request.tools.find(
                ({ name }) => name === 'system.check_update',
              )!;
              results.push(await tool.run({}));
            }
            // `tool <name> <json>` runs one tool and keeps its result.
            const call = /^tool (\S+) ([\s\S]+)$/u.exec(prompt);
            if (call) {
              const tool = request.tools.find(({ name }) => name === call[1])!;
              results.push(
                await tool
                  .run(JSON.parse(call[2]!))
                  .catch((error: Error) => ({ error: error.message })),
              );
            }
            await gate.held;
            yield {
              type: 'text.final',
              text: prompt.startsWith('[Framework update result]')
                ? prompt.split('\n')[0]!
                : 'Done',
            };
          },
        }),
      },
    },
  ]);
  f.record(telegram, owner);
  await f.configure({
    startup: false,
    agents: [{ id: 'test', kind: 'fake', model: 'm' }],
  });
  return Object.assign(f, { gate, prompts, results });
}

/** The wake replies the agent sent, by chat. */
function wakeReplies(f: Awaited<ReturnType<typeof fixture>>) {
  return f.outbound
    .filter(({ text }) => text.startsWith('[Framework update result]'))
    .map(({ chatId, replyTo, text }) => ({ chatId, replyTo, text }));
}

/** Approves the update automatically and returns its approval ID. */
async function approveUpdate(f: Awaited<ReturnType<typeof fixture>>) {
  f.store.setAutoUpdate(true);
  const approved = await f.ipc.request('propose', deployProposal);
  assert.equal(approved.status, 'approved');
  return (approved as { id: string }).id;
}

for (const [result, revision, report] of [
  ['updated', next, { kind: 'updated', sha: next }],
  [
    'build failed',
    running,
    { kind: 'build_failed', step: 'check', detail: 'not ok 1 - wakes chats' },
  ],
  [
    'rolled back',
    running,
    {
      kind: 'rolled_back',
      sha: running,
      reason: { kind: 'health_failed', failure: { kind: 'timed_out' } },
    },
  ],
] as const)
  test(`a chat that called system.check_update is woken once when the update is ${result}, after a gateway restart`, async (t) => {
    const f = await wakeFixture(t);
    const gateway = await f.start();
    startTask(f, 'task', '1719', 'mention');
    const id = await approveUpdate(f);
    await f.ipc.request('watch', { approvalId: id, requesterTasks: ['task'] });
    await gateway.stop();
    // The launcher reports while the restarted gateway still holds for the switch.
    const restarted = await f.start({ revision, resume: false });
    const sentBefore = f.outbound.length;
    await f.ipc.request('report', { approvalId: id, report });
    assert.deepEqual(wakeReplies(f), [], 'the wake waits for the hold to end');
    // The owner's notice is the same as for an update nobody asked about.
    assert.deepEqual(
      f.outbound
        .slice(sentBefore)
        .map(({ chatId, text }) => ({ chatId, text })),
      [
        {
          chatId: owner,
          text: updateReportText('en', report, deployProposal),
        },
      ],
    );
    await f.ipc.request('resume', undefined);
    await until(() => wakeReplies(f).length > 0);
    await restarted.idle();
    const outcome = result === 'build failed' ? 'build failed' : result;
    assert.deepEqual(wakeReplies(f), [
      {
        chatId: group,
        replyTo: undefined,
        text: `[Framework update result] ${outcome} from aaaaaaa to bbbbbbb. The gateway runs ${revision.slice(0, 7)}.`,
      },
    ]);
    const prompt = f.prompts.find((text) =>
      text.startsWith('[Framework update result]'),
    )!;
    assert.ok(prompt.includes(updateReportText('en', report)), prompt);
    assert.ok(
      f.store
        .listChatTasks({ adapterId: telegram, chatId: group })
        .some((task) => f.store.triggerForTask(task)?.reason === 'update'),
    );
    // A repeated report does not wake the chat again.
    await f.ipc.request('report', { approvalId: id, report });
    await restarted.idle();
    assert.equal(wakeReplies(f).length, 1);
  });

test('every chat that asked for the same update is woken once, and a failure summary has secrets removed', async (t) => {
  const secret = '123456:update-wake-secret';
  process.env.TEST_STARTUP_NOTICE_TOKEN = secret;
  t.after(() => delete process.env.TEST_STARTUP_NOTICE_TOKEN);
  const f = await wakeFixture(t);
  const gateway = await f.start();
  const other = '-1002';
  startTask(f, 'first', '1719', 'mention');
  startTask(f, 'again', '1720', 'mention');
  startTask(f, 'other', '1721', 'mention', other);
  const id = await approveUpdate(f);
  await f.ipc.request('watch', { approvalId: id, requesterTasks: ['first'] });
  await f.ipc.request('watch', {
    approvalId: id,
    requesterTasks: ['again', 'other'],
  });
  const report = {
    kind: 'build_failed',
    step: 'check',
    detail: `token ${secret} leaked`,
  } as const;
  await f.ipc.request('report', { approvalId: id, report });
  await until(() => wakeReplies(f).length === 2);
  await gateway.idle();
  assert.deepEqual(
    wakeReplies(f)
      .map(({ chatId }) => chatId)
      .sort(),
    [group, other],
  );
  const prompts = f.prompts.filter((text) =>
    text.startsWith('[Framework update result]'),
  );
  assert.equal(prompts.length, 2);
  for (const prompt of prompts) {
    assert.ok(!prompt.includes(secret), prompt);
    assert.ok(prompt.includes('token [redacted] leaked'), prompt);
  }
});

test('an update a periodic check found wakes no chat, and the owner still gets its notice', async (t) => {
  const f = await wakeFixture(t);
  await f.start();
  startTask(f, 'task', '1719', 'mention');
  const id = await approveUpdate(f);
  const sentBefore = f.outbound.length;
  const report = { kind: 'updated', sha: next } as const;
  await f.ipc.request('report', { approvalId: id, report });
  await f.ipc.request('resume', undefined);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(wakeReplies(f), []);
  assert.deepEqual(f.prompts, []);
  assert.deepEqual(
    f.outbound.slice(sentBefore).map(({ chatId, text }) => ({ chatId, text })),
    [{ chatId: owner, text: updateReportText('en', report, deployProposal) }],
  );
});

test('the launcher gets the report answer without waiting for the woken turn', async (t) => {
  const f = await wakeFixture(t);
  const release = Promise.withResolvers<void>();
  f.gate.held = release.promise;
  const gateway = await f.start();
  startTask(f, 'task', '1719', 'mention');
  const id = await approveUpdate(f);
  await f.ipc.request('watch', { approvalId: id, requesterTasks: ['task'] });
  await f.ipc.request('report', {
    approvalId: id,
    report: { kind: 'build_failed', step: 'build', detail: 'failed' },
  });
  // The report has its answer while the woken turn still runs.
  await until(() =>
    f.prompts.some((text) => text.startsWith('[Framework update result]')),
  );
  assert.deepEqual(wakeReplies(f), []);
  release.resolve();
  await until(() => wakeReplies(f).length === 1);
  await gateway.idle();
});

test('system.check_update still returns the launcher result with the running revision and names its task', async (t) => {
  const f = await wakeFixture(t);
  const gateway = await f.start();
  await f.emit({
    type: 'message',
    chatId: owner,
    chatKind: 'dm',
    messageId: 'go',
    userId: owner,
    text: 'check',
  });
  await until(() => f.results.length === 1);
  await gateway.idle();
  assert.deepEqual(f.results, [
    { status: 'checked', latest: 'c'.repeat(40), running: 'aaaaaaa' },
  ]);
  const [task] = f.store.listChatTasks({ adapterId: telegram, chatId: owner });
  assert.deepEqual(f.checks, [task?.id]);
});

/** Runs one tool in a turn of the owner's direct chat and returns its result. */
async function runTool(
  f: Awaited<ReturnType<typeof wakeFixture>>,
  gateway: Gateway,
  name: string,
  args: object,
  messageId: string,
) {
  const before = f.results.length;
  await f.emit({
    type: 'message',
    chatId: owner,
    chatKind: 'dm',
    messageId,
    userId: owner,
    text: `tool ${name} ${JSON.stringify(args)}`,
  });
  await until(() => f.results.length > before);
  await gateway.idle();
  return f.results.at(-1) as { error?: string; ref?: string; summary: string };
}

const conditionPrompts = (f: Awaited<ReturnType<typeof wakeFixture>>) =>
  f.prompts.filter((text) => text.includes('[Condition wake-up #'));

/** Saves a startup condition wake-up in a chat, as schedule.create would. */
function startupCondition(
  f: Awaited<ReturnType<typeof wakeFixture>>,
  chatId: string,
  prompt: string,
) {
  const id = crypto.randomUUID();
  assert.ok(
    f.store.createSchedule(
      {
        adapterId: telegram,
        chatId,
        id,
        action: { kind: 'agent', prompt },
        address: { chatId },
        target: { chatId },
        createdBy: owner,
        deliveryApprovedBy: null,
        mentions: [],
        missed: 'latest',
        nextDueAt: null,
        status: 'active',
        timezone: 'UTC',
        trigger: { kind: 'condition', condition: { event: 'startup' } },
      },
      20,
    ),
  );
  return id;
}

test('a startup wake-up wakes its chat once after a manual restart with the to-do, and ends', async (t) => {
  const f = await wakeFixture(t);
  let gateway = await f.start();
  const todo = 'Test that #121 supplements arrive and report';
  const created = await runTool(
    f,
    gateway,
    'schedule.create',
    {
      action: { kind: 'agent', prompt: todo },
      trigger: { kind: 'condition', event: 'startup' },
    },
    'set',
  );
  assert.equal(created.error, undefined);
  const listed = await runTool(f, gateway, 'schedule.list', {}, 'list');
  assert.match(
    listed.summary,
    /When the gateway has started .*Test that #121/u,
  );
  // A second one is cancelled before the restart and never wakes.
  const cancelled = await runTool(
    f,
    gateway,
    'schedule.create',
    {
      action: { kind: 'agent', prompt: 'Cancelled to-do' },
      trigger: { kind: 'condition', event: 'startup' },
    },
    'set-2',
  );
  await runTool(f, gateway, 'schedule.cancel', { id: cancelled.ref }, 'cancel');
  // Setting it does not wake the chat in this run.
  assert.deepEqual(conditionPrompts(f), []);
  await gateway.stop();
  gateway = await f.start();
  await until(() => conditionPrompts(f).length === 1);
  await gateway.idle();
  const [prompt] = conditionPrompts(f);
  assert.match(
    prompt!,
    /^\[Condition wake-up #[0-9a-f]{6}\] The gateway has started \(.+\)\.\nYou set this wake-up with this to-do; do it now:\nTest that #121 supplements arrive and report\nThis wake-up has ended and does not come again\.$/u,
  );
  assert.ok(!prompt!.includes('Cancelled to-do'));
  const schedules = f.store.listSchedules({
    adapterId: telegram,
    chatId: owner,
  });
  assert.deepEqual(schedules.map(({ status }) => status).sort(), [
    'cancelled',
    'done',
  ]);
  assert.ok(
    f.store
      .listChatTasks({ adapterId: telegram, chatId: owner })
      .some((task) => f.store.triggerForTask(task)?.reason === 'condition'),
  );
  const after = await runTool(f, gateway, 'schedule.list', {}, 'list-2');
  assert.match(after.summary, /When the gateway has started.*\(Completed\)/u);
  // The next restart wakes nothing.
  await gateway.stop();
  gateway = await f.start();
  await delay(100);
  await gateway.idle();
  assert.equal(conditionPrompts(f).length, 1);
});

test('a restart without condition wake-ups adds no turn or message to any chat', async (t) => {
  const f = await wakeFixture(t);
  let gateway = await f.start();
  startTask(f, 'task', '1719', 'mention');
  await gateway.stop();
  const sent = f.outbound.length;
  gateway = await f.start();
  await delay(100);
  await gateway.idle();
  assert.deepEqual(f.prompts, []);
  assert.deepEqual(
    f.outbound.slice(sent).filter(({ chatId }) => chatId === group),
    [],
  );
});

test('a startup wake-up goes into the same turn as the result of the update that restarted the gateway', async (t) => {
  const f = await wakeFixture(t);
  const gateway = await f.start();
  startTask(f, 'task', '1719', 'mention');
  const id = await approveUpdate(f);
  await f.ipc.request('watch', { approvalId: id, requesterTasks: ['task'] });
  const schedule = startupCondition(f, group, 'Test the update and report');
  await gateway.stop();
  const restarted = await f.start({ revision: next, resume: false });
  await f.ipc.request('resume', undefined);
  await delay(100);
  // It waits for the update's result instead of waking on its own.
  assert.deepEqual(conditionPrompts(f), []);
  assert.equal(f.store.getSchedule(schedule)?.status, 'active');
  await f.ipc.request('report', {
    approvalId: id,
    report: { kind: 'updated', sha: next },
  });
  await until(() => wakeReplies(f).length === 1);
  await restarted.idle();
  const prompts = f.prompts.filter(
    (text) =>
      text.startsWith('[Framework update result]') ||
      text.includes('[Condition wake-up'),
  );
  assert.equal(prompts.length, 1);
  assert.ok(prompts[0]!.startsWith('[Framework update result] updated'));
  assert.ok(
    prompts[0]!.includes('The gateway has started') &&
      prompts[0]!.includes('Test the update and report'),
    prompts[0],
  );
  assert.equal(f.store.getSchedule(schedule)?.status, 'done');
  const continuation = f.store.getApproval(id)?.continuation;
  assert.equal(continuation?.kind, 'deployment');
  assert.equal(typeof continuation.reportedAt, 'number');
});

test('a startup wake-up whose update result never comes wakes on its own after the wait', async (t) => {
  const wait = conditionLimits.startupUpdateWaitMs;
  conditionLimits.startupUpdateWaitMs = 100;
  t.after(() => {
    conditionLimits.startupUpdateWaitMs = wait;
  });
  const f = await wakeFixture(t);
  const gateway = await f.start();
  startTask(f, 'task', '1719', 'mention');
  const id = await approveUpdate(f);
  await f.ipc.request('watch', { approvalId: id, requesterTasks: ['task'] });
  const schedule = startupCondition(f, group, 'Test the update and report');
  // The update turn is cut off by the restart and its result is never sent.
  await gateway.stop();
  const restarted = await f.start({ revision: next });
  await until(() => conditionPrompts(f).length === 1);
  await restarted.idle();
  const [prompt] = conditionPrompts(f);
  assert.ok(prompt!.startsWith('[Condition wake-up #'), prompt);
  assert.ok(prompt!.includes('Test the update and report'));
  assert.ok(!prompt!.includes('[Framework update result]'));
  assert.equal(f.store.getSchedule(schedule)?.status, 'done');
  assert.deepEqual(wakeReplies(f), []);
});
