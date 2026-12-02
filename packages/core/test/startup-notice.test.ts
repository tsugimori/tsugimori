import type { OutboundMessage, PlatformAdapter } from '@tsugimori/plugin-sdk';

import { Auth } from '@tsugimori/auth';
import { SendFailure } from '@tsugimori/plugin-sdk';
import { SqliteStore } from '@tsugimori/storage-sqlite';
import assert from 'node:assert/strict';
import fs, { mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

import { Gateway, type Logger, PluginRegistry } from '../src/index.ts';

const owner = '79';
const fallback = 'fake:owner';
const telegram = 'telegram:owner';

async function fixture(t: TestContext, sha?: string) {
  const load = fs.readFile;
  const mock = t.mock.method(
    fs,
    'readFile',
    async (...args: Parameters<typeof load>) => {
      if (
        args[0] instanceof URL &&
        args[0].pathname.endsWith('/DEPLOYED_COMMIT')
      ) {
        if (sha !== undefined) return sha;
        throw Object.assign(new Error('Missing test revision'), {
          code: 'ENOENT',
        });
      }
      return load(...args);
    },
  );
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
  const workspace = await mkdtemp(join(tmpdir(), 'tsugimori-startup-notice-'));
  const marker = join(workspace, 'data', 'gateway', 'clean-shutdown');
  const store = new SqliteStore(':memory:');
  const gateways: Gateway[] = [];
  const logs: Parameters<Logger>[0][] = [];
  const sent: { adapterId: string; chatId: string; text: string }[] = [];
  const delivered = Promise.withResolvers<void>();
  const adapter = (id: string, kind: string): PlatformAdapter => ({
    id,
    kind,
    capabilities: { outboundPush: kind === 'fake' ? 'metered' : 'free' },
    async start() {},
    async stop() {},
    async send({ chatId, text }: OutboundMessage) {
      sent.push({ adapterId: id, chatId, text });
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
    async start() {
      const gateway = new Gateway({
        workspace,
        registry,
        store,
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
  const f = await fixture(t, '123456789abcdef\n');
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
