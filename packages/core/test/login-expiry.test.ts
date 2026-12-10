import type { AgentLoginExpiry } from '@tsugimori/plugin-sdk';

import { setupCode as c } from '@tsugimori/plugin-sdk';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  dueThreshold,
  LoginExpiryNotices,
  type LoginExpiryTarget,
  loginExpiryText,
} from '../src/login-expiry.ts';
import { fixture, inbound, migratedStore, until } from './fixtures/gateway.ts';

const day = 86_400_000;
const start = Date.UTC(2026, 11, 10, 5, 0);

async function* silent() {}

/** The sent text without the platform's Markdown escapes. */
const plain = (text: string) => text.replaceAll('\\', '');

test('the most urgent threshold reached is due: a week, a day, then ended', () => {
  const at = start + 30 * day;
  assert.equal(dueThreshold(at, at - 8 * day), undefined);
  assert.equal(dueThreshold(at, at - 7 * day), '7d');
  assert.equal(dueThreshold(at, at - 2 * day), '7d');
  assert.equal(dueThreshold(at, at - day), '1d');
  assert.equal(dueThreshold(at, at), 'expired');
});

test('the reminder names the end in the workspace time zone, the impact and the login command', () => {
  const target: LoginExpiryTarget = {
    kind: 'agent',
    id: 'claude-sdk',
    expiresAt: Date.UTC(2026, 11, 23, 13, 5, 36),
    sharedBy: ['here'],
  };
  const now = target.expiresAt - 7 * day;
  assert.equal(
    loginExpiryText(target, { locale: 'zh-TW', timezone: 'Asia/Taipei', now }),
    [
      `代理 ${c('claude-sdk')} 的登入將於 2026-12-23 21:05 (Asia/Taipei) 到期，剩 7 天。`,
      `到期後，它回覆的聊天和共用這份登入的 runner ${c('here')} 的 job 都會失效，要重新登入才會恢復。`,
      `按下按鈕或執行 ${c('/setup login claude-sdk')} 重新登入。`,
    ].join('\n'),
  );
  assert.equal(
    loginExpiryText(
      { kind: 'runner', id: 'box', expiresAt: target.expiresAt },
      { locale: 'en', timezone: 'UTC', now: target.expiresAt + 1 },
    ),
    [
      `Runner ${c('box')}'s login expired on 2026-12-23 13:05 (UTC).`,
      'Jobs on this runner no longer start until you log in again.',
      `Tap the button or run ${c('/setup login box')} to log in again.`,
    ].join('\n'),
  );
});

test('each threshold is sent once per expiry, survives a restart, retries when undelivered and starts over after a new login', async () => {
  const store = await migratedStore();
  let now = start;
  let expiresAt = start + 8 * day;
  let deliver = true;
  const sent: string[] = [];
  const notices = () =>
    new LoginExpiryNotices({
      config: () => ({ locale: 'en', timezone: 'UTC' }),
      log: () => {},
      now: () => now,
      redact: (text) => text,
      send: async (text) => {
        if (!deliver) return 'undelivered';
        sent.push(text);
        return 'sent';
      },
      store,
      targets: async () => [{ kind: 'agent', id: 'claude-sdk', expiresAt }],
      trace: { record: () => {} },
    });
  let current = notices();
  await current.check();
  assert.deepEqual(sent, []);
  now = expiresAt - 7 * day;
  deliver = false;
  await current.check();
  assert.deepEqual(sent, []);
  deliver = true;
  await current.check();
  await current.check();
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /in 7 days/u);
  // A restart reads the record and does not send it again.
  current = notices();
  await current.check();
  assert.equal(sent.length, 1);
  now = expiresAt - day;
  await current.check();
  now = expiresAt + 60_000;
  await current.check();
  await notices().check();
  assert.equal(sent.length, 3);
  assert.match(sent[1]!, /in 1 day\./u);
  assert.match(sent[2]!, /expired/u);
  // A new login moves the end, and the thresholds start over.
  expiresAt = now + 30 * day;
  await current.check();
  assert.equal(sent.length, 3);
  now = expiresAt - 7 * day;
  await current.check();
  assert.equal(sent.length, 4);
  store.close();
});

test('the gateway DMs the owner a reminder with a button that starts /setup login', async (t) => {
  let expiry: AgentLoginExpiry = { state: 'known', expiresAt: start + 8 * day };
  let now = start;
  const f = await fixture(t, silent, true, {
    now: () => now,
    loginExpiry: async () => expiry,
  });
  // The owner's DM, which private notices go to.
  await f.platform.emit(inbound('hello', '/status', { chatId: 'owner' }));
  await f.gateway.idle();
  const reminders = () =>
    f.platform.sent.filter(({ text }) => plain(text).includes('login expires'));
  await f.gateway.doctor();
  await f.gateway.idle();
  assert.equal(reminders().length, 0);

  now = start + day + 60_000;
  await f.gateway.doctor();
  await f.gateway.idle();
  const [reminder] = reminders();
  assert.ok(reminder);
  assert.equal(reminder.chatId, 'owner');
  assert.match(
    plain(reminder.text),
    /Agent `test`'s login expires on .*, in 7 days\./u,
  );
  assert.match(plain(reminder.text), /Chats it answers stop working/u);
  assert.match(plain(reminder.text), /`\/setup login test`/u);
  assert.deepEqual(
    reminder.buttons?.map(({ label }) => label),
    ['Log in again'],
  );
  await f.gateway.doctor();
  await f.gateway.idle();
  assert.equal(reminders().length, 1);

  // The button does what typing the command does.
  const setupReplies = () =>
    f.platform.sent.filter(({ text }) => text.includes('No login step')).length;
  await f.platform.emit(
    inbound('typed', '/setup login test', { chatId: 'owner' }),
  );
  await until(t, () => setupReplies() === 1);
  await f.platform.emit({
    type: 'callback',
    callbackId: reminder.buttons![0]!.id,
    chatId: reminder.chatId,
    messageId: reminder.messageId,
    userId: 'owner',
  });
  await until(t, () => setupReplies() === 2);

  // An expiry that cannot be read sends nothing.
  expiry = {
    state: 'unknown',
    reason: 'The Claude home has no .credentials.json.',
  };
  now = start + 7 * day + 60_000;
  const count = f.platform.sent.length;
  await f.gateway.doctor();
  await f.gateway.idle();
  assert.equal(f.platform.sent.length, count);
});

test('a runner with its own login is reminded with its own command; a shared runner is named in the agent reminder and /runner show', async (t) => {
  const expiresAt = start + 3 * day;
  const f = await fixture(t, silent, true, {
    now: () => start,
    loginExpiry: async () => ({ state: 'known', expiresAt }),
  });
  const runner = (
    id: string,
    local: boolean,
    login: 'ok' | 'shared',
    at: number,
  ) =>
    f.store.saveRunner({
      id,
      tokenHash: null,
      pairingDigest: null,
      pairingExpiresAt: null,
      local,
      createdByAdapterId: f.adapterId,
      createdByUserId: 'owner',
      setupChat: null,
      createdAt: start,
      pairedAt: start,
      lastConnectedAt: start,
      lastSeenAt: start,
      sha: 'abc1234',
      protocol: 2,
      capabilities: {
        agents: [{ kind: 'claude', login, loginExpiresAt: at }],
        arch: 'x64',
        backend: 'podman',
        backendErrors: [],
        git: { name: 'Bot', email: 'bot@example.com' },
        hostname: id,
        loggedInTools: [],
        maxJobs: 2,
        os: 'linux',
        proxy: { https: false },
        sshPublicKey: 'ssh-ed25519 AAAA',
        tools: [],
      },
    });
  runner('here', true, 'shared', expiresAt);
  runner('box', false, 'ok', start + 6 * day);
  await f.platform.emit(inbound('hello', '/status', { chatId: 'owner' }));
  await f.gateway.idle();
  await f.gateway.doctor();
  await f.gateway.idle();
  const agent = f.platform.sent.find(({ text }) =>
    plain(text).startsWith('Agent `test`'),
  );
  assert.match(
    plain(agent?.text ?? ''),
    /Chats it answers and jobs on runner `here`, which shares this login, stop working then/u,
  );
  const own = f.platform.sent.find(({ text }) =>
    plain(text).startsWith('Runner `box`'),
  );
  assert.match(plain(own?.text ?? ''), /in 6 days/u);
  assert.match(plain(own?.text ?? ''), /`\/setup login box`/u);
  assert.equal(
    f.platform.sent.filter(({ text }) =>
      plain(text).startsWith('Runner `here`'),
    ).length,
    0,
  );

  await f.platform.emit(
    inbound('show', '/runner show here', { chatId: 'owner' }),
  );
  await f.gateway.idle();
  assert.match(
    plain(f.platform.sent.at(-1)!.text),
    /Claude shared, login expires 2026-12-13 13:00 \(Asia\/Taipei\)/u,
  );
});
