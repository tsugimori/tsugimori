import { ClaudeAgent } from '@tsugimori/agent-claude-sdk';
import { Gateway, PluginRegistry } from '@tsugimori/core';
import { SqliteStore } from '@tsugimori/storage-sqlite';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import type {
  AdapterContext,
  OutboundMessage,
} from '../../plugin-sdk/src/index.ts';

import { loginExpiryCheck } from '../../../plugins/agent-claude-sdk/src/login-expiry.ts';
import { Tracer } from '../../trace/src/index.ts';

const day = 86_400_000;

/**
 * The Claude agent's login expiry, read from a fake `.credentials.json`,
 * through doctor and the owner's reminders, across a gateway restart.
 */
test(
  'a Claude login file drives doctor and the owner reminders: 8 days ok, 7 days and 1 day remind, expired fails, a restart does not resend, an unreadable expiry only warns',
  { timeout: 30_000 },
  async (t) => {
    const workspace = await mkdtemp(join(tmpdir(), 'tsugimori-login-expiry-'));
    const home = join(workspace, 'agents', 'claude-sdk', 'home');
    await mkdir(home, { recursive: true, mode: 0o700 });
    const credentials = join(home, '.credentials.json');
    const writeLogin = async (oauth: Record<string, unknown>) => {
      await writeFile(
        credentials,
        JSON.stringify({
          claudeAiOauth: {
            accessToken: 'sk-ant-oat-fixture',
            refreshToken: 'sk-ant-ort-fixture',
            ...oauth,
          },
        }),
        { mode: 0o600 },
      );
      await chmod(credentials, 0o600);
    };
    const start = Date.UTC(2026, 11, 10, 5, 0);
    let expiresAt = start + 8 * day;
    let now = start;
    await writeLogin({ refreshTokenExpiresAt: expiresAt });
    const sent: OutboundMessage[] = [];
    let adapter: AdapterContext | undefined;
    const registry = new PluginRegistry([
      {
        name: 'test',
        adapters: {
          test: ({ id }) => ({
            id,
            kind: 'test',
            capabilities: {
              inlineButtons: true,
              outboundPush: 'free',
              outboundRate: { minIntervalMs: 0 },
            },
            async start(ctx) {
              adapter = ctx;
            },
            async stop() {},
            async send(message) {
              sent.push(message);
              return { messageId: 'bot-' + sent.length };
            },
            async respondToApproval() {},
          }),
        },
        agents: {
          'claude-sdk': ({ id }) =>
            new ClaudeAgent({}, id, null, { home, workspace }),
        },
      },
    ]);
    await writeFile(
      join(workspace, 'tsugimori.json'),
      JSON.stringify({
        owner: { test: 'owner' },
        platforms: [{ id: 'test-main', kind: 'test' }],
        agents: [{ id: 'claude-sdk', kind: 'claude-sdk' }],
        defaultAgent: 'claude-sdk',
        timezone: 'Asia/Taipei',
        locale: 'zh-TW',
        notifications: { startup: false },
      }),
    );
    const database = join(workspace, 'gateway.db');
    let store: SqliteStore | undefined;
    let gateway: Gateway | undefined;
    const open = async () => {
      store = new SqliteStore(database);
      gateway = new Gateway({
        workspace,
        registry,
        store,
        trace: new Tracer(store, { ringSize: 100 }),
        now: () => now,
        log: () => {},
      });
      await gateway.start();
    };
    const close = async () => {
      await gateway?.stop();
      store?.close();
      gateway = undefined;
      store = undefined;
    };
    t.after(async () => {
      await close();
      await rm(workspace, { recursive: true, force: true });
    });
    const reminders = () =>
      sent.filter(({ text }) => text.replaceAll('\\', '').includes('的登入'));
    /** Runs doctor, which also checks the login expiry, and waits for it. */
    const doctor = async () => {
      await gateway!.doctor();
      await gateway!.idle();
      return loginExpiryCheck(
        {
          entryId: 'claude-sdk',
          home,
          now,
          timezone: 'Asia/Taipei',
          workspace,
        },
        {},
      );
    };

    await open();
    // The owner's DM, which the reminders go to.
    await adapter!.emit({
      type: 'message',
      chatId: 'owner',
      chatKind: 'dm',
      userId: 'owner',
      messageId: 'hello',
      text: '/status',
    });
    await gateway!.idle();

    // 8 days left: doctor ok, no reminder.
    assert.equal((await doctor())?.status, 'ok');
    assert.equal(reminders().length, 0);

    // 7 days left: doctor warns and the owner gets one reminder with a button.
    now = expiresAt - 7 * day;
    assert.equal((await doctor())?.status, 'warn');
    assert.equal(reminders().length, 1);
    const week = reminders()[0]!;
    assert.equal(week.chatId, 'owner');
    assert.match(
      week.text.replaceAll('\\', ''),
      /^代理 `claude-sdk` 的登入將於 2026-12-18 13:00 \(Asia\/Taipei\) 到期，剩 7 天。\n到期後，它回覆的聊天都會失效，要重新登入才會恢復。\n按下按鈕或執行 `\/setup login claude-sdk` 重新登入。$/u,
    );
    assert.deepEqual(
      week.buttons?.map(({ label }) => label),
      ['重新登入'],
    );
    assert.doesNotMatch(JSON.stringify(sent), /sk-ant/u);
    await doctor();
    assert.equal(reminders().length, 1);

    // A restart does not send the same reminder again.
    await close();
    await open();
    await doctor();
    assert.equal(reminders().length, 1);

    // 1 day left: one more reminder.
    now = expiresAt - day;
    assert.equal((await doctor())?.status, 'warn');
    assert.equal(reminders().length, 2);
    assert.match(reminders()[1]!.text, /剩 1 天/u);

    // Expired: doctor fails and the owner gets one last reminder.
    now = expiresAt + 60_000;
    assert.equal((await doctor())?.status, 'fail');
    assert.equal(reminders().length, 3);
    assert.match(
      reminders()[2]!.text.replaceAll('\\', ''),
      /已於 .* 到期。\n目前它回覆的聊天都無法運作/u,
    );
    await close();
    await open();
    await doctor();
    assert.equal(reminders().length, 3);

    // A new login moves the end; its thresholds start over.
    expiresAt = now + 30 * day;
    await writeLogin({ refreshTokenExpiresAt: expiresAt });
    assert.equal((await doctor())?.status, 'ok');
    assert.equal(reminders().length, 3);

    // An unreadable expiry warns in doctor and sends nothing.
    await writeLogin({});
    now = expiresAt - day;
    const unknown = await doctor();
    assert.equal(unknown?.status, 'warn');
    assert.match(
      unknown?.localized?.['zh-TW']?.detail ?? '',
      /^無法確認 Claude 登入到期時間。Claude 登入檔沒有 refreshTokenExpiresAt 欄位。$/u,
    );
    assert.equal(reminders().length, 3);
  },
);
