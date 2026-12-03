import type {
  AdapterContext,
  OutboundMessage,
  PlatformAdapter,
} from '@tsugimori/plugin-sdk';

import { Auth } from '@tsugimori/auth';
import {
  connectToGateway,
  connectToLauncher,
  installCommand,
} from '@tsugimori/launcher/protocol';
import { SendFailure } from '@tsugimori/plugin-sdk';
import { SqliteStore } from '@tsugimori/storage-sqlite';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

import { Gateway, type Logger, PluginRegistry } from '../src/index.ts';

const owner = '79';
const fallback = 'fake:owner';
const telegram = 'telegram:owner';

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

async function fixture(t: TestContext, sha?: string, inlineButtons = false) {
  const workspace = await mkdtemp(join(tmpdir(), 'tsugimori-startup-notice-'));
  const marker = join(workspace, 'data', 'gateway', 'clean-shutdown');
  const store = new SqliteStore(sha ? join(workspace, 'test.db') : ':memory:');
  const outbound: OutboundMessage[] = [];
  let ownerContext: AdapterContext | undefined;
  const gateways: Gateway[] = [];
  const logs: Parameters<Logger>[0][] = [];
  const sent: { adapterId: string; chatId: string; text: string }[] = [];
  const delivered = Promise.withResolvers<void>();
  let ipc: ReturnType<typeof connectToGateway> | undefined;
  let bootApproved: Awaited<ReturnType<typeof proposeAtBoot>> | undefined;
  const proposeAtBoot = (
    proposal: import('@tsugimori/launcher/protocol').UpdateProposal,
  ) => ipc!.request('propose', { ...proposal, boot: true });
  const adapter = (id: string, kind: string): PlatformAdapter => ({
    id,
    kind,
    capabilities: {
      outboundPush: kind === 'fake' ? 'metered' : 'free',
      inlineButtons,
    },
    async start(context) {
      if (id === telegram) ownerContext = context;
    },
    async stop() {},
    async send(message: OutboundMessage) {
      outbound.push(message);
      sent.push({ adapterId: id, chatId: message.chatId, text: message.text });
      return { messageId: `sent-${sent.length}` };
    },
  });
  const preferred = adapter(telegram, 'telegram');
  const registry = new PluginRegistry([
    {
      name: 'test',
      adapters: {
        fake: () => adapter(fallback, 'fake'),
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
    async configure({
      locale = 'en',
      startup,
      telegramEnabled = true,
    }: {
      locale?: 'en' | 'zh-TW';
      startup?: boolean;
      telegramEnabled?: boolean;
    } = {}) {
      await writeFile(
        join(workspace, 'tsugimori.json'),
        JSON.stringify({
          locale,
          notifications: startup === undefined ? undefined : { startup },
          owner: { [telegram]: owner },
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
    get ipc() {
      return ipc!;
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
    async start({ boot = false, outdated = false } = {}) {
      const gatewayPort = new Channel();
      const launcherPort = new Channel();
      launcherPort.peer = gatewayPort;
      gatewayPort.peer = launcherPort;
      const connected = sha ? connectToLauncher(gatewayPort) : undefined;
      ipc?.close();
      if (sha)
        ipc = connectToGateway(
          launcherPort,
          { sha, bootloaderOutdated: outdated },
          {
            bootCheck: async () => {
              await ipc!.request('resume', undefined);
              if (!boot) return {};
              const update = {
                from: sha,
                to: 'b'.repeat(40),
                migrations: true,
                subjects: ['fix: deploy'],
              };
              void proposeAtBoot(update).then((approval) => {
                bootApproved = approval;
              });
              return { update };
            },
            check: () => ({ status: 'checking' }),
          },
          () => {},
        );
      const connection = await connected;
      const gateway = new Gateway({
        workspace,
        registry,
        store,
        updates: connection ? { connection } : undefined,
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

test('sends once per start, preferring the owner Telegram DM and reporting the previous stop', async (t) => {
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
    { adapterId: telegram, chatId: owner, text: '已啟動（版本 1234567）。' },
    {
      adapterId: telegram,
      chatId: owner,
      text: '已啟動（版本 1234567）。上次是正常關閉。',
    },
    {
      adapterId: telegram,
      chatId: owner,
      text: '已啟動（版本 1234567）。上次沒有正常關閉（可能是當機或被強制結束）。',
    },
  ]);
  assert.deepEqual(f.outcomes(), ['sent', 'sent', 'sent']);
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

test('falls back to a paired owner’s DM when Telegram definitively rejects delivery', async (t) => {
  const f = await fixture(t);
  f.record(telegram, owner);
  f.pairFallback();
  f.record(fallback, 'fallback-dm');
  f.preferred.send = async () => {
    throw new SendFailure(
      { deliveryUnknown: false, parts: [] },
      new Error('Chat unavailable'),
    );
  };
  await f.configure();
  await f.start();
  assert.deepEqual(f.sent, [
    { adapterId: fallback, chatId: 'fallback-dm', text: 'Gateway started.' },
  ]);
  assert.deepEqual(f.outcomes(), ['sent']);
});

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
    /^Gateway started \(version aaaaaaa\)\.\n\nDeploy framework update\?/,
  );
  assert.match(f.sent[0]!.text, /Migrations: yes\n• fix: deploy/);
  assert.equal(f.outbound[0]?.buttons?.length, 2);
  const { id } = f.bootApproved!;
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
  assert.ok('database' in (await f.ipc.request('drain', { id, sha })));
  await f.ipc.request('resume', undefined);
  await f.ipc.request('report', {
    approvalId: id,
    text: 'Updated to ' + 'b'.repeat(40),
  });
  assert.equal(f.outbound[1]?.replyTo, 'sent-1');
});

test('includes text approval instructions and the bootloader installer when needed', async (t) => {
  const f = await fixture(t, 'a'.repeat(40));
  f.record(telegram, owner);
  await f.configure();
  await f.start({ boot: true, outdated: true });
  assert.equal(f.sent.length, 1);
  assert.match(
    f.sent[0]!.text,
    /The bootloader changed\. Re-run the installer:\n/,
  );
  assert.ok(f.sent[0]!.text.includes(installCommand));
  assert.match(f.sent[0]!.text, /Reply yes to approve or no to deny\.$/);
  assert.equal(f.outbound[0]?.buttons, undefined);
});

test('expires pending deploy approvals at startup and on a build failure', async (t) => {
  const sha = 'a'.repeat(40);
  const f = await fixture(t, sha, true);
  f.record(telegram, owner);
  await f.configure({ startup: false });
  const gateway = await f.start();
  const proposal = {
    from: sha,
    to: 'b'.repeat(40),
    migrations: true,
    subjects: ['fix: deploy'],
  };
  const first = await f.ipc.request('propose', proposal);
  const second = await f.ipc.request('propose', proposal);
  assert.deepEqual(
    await f.ipc.request('approval', { id: first.id, end: true }),
    { status: 'ended' },
  );
  assert.equal(f.store.getApproval(first.id)?.status, 'expired');
  assert.equal(f.store.getApproval(second.id)?.status, 'pending');
  await gateway.stop();
  await f.start();
  assert.deepEqual(await f.ipc.request('approval', { id: second.id }), {
    status: 'ended',
  });
  assert.equal(f.store.getApproval(second.id)?.status, 'expired');
  assert.equal(f.sent.length, 2);
});
