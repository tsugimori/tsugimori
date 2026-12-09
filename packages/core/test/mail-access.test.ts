import type { AgentRequest } from '@tsugimori/plugin-sdk';

import { namedCredentialStore } from '@tsugimori/plugin-sdk';
import assert from 'node:assert/strict';
import { dirname } from 'node:path';
import { test } from 'node:test';

import type { ImapSession } from '../../../plugins/mail-imap/src/client.ts';

import mailImap from '../../../plugins/mail-imap/src/index.ts';
import { chat, fixture, inbound, until } from './fixtures/gateway.ts';

const password = 'fixture-app-password';
const mailTools = ['mail.read', 'mail.search'];

/** An empty mailbox; the access rules decide before any IMAP call. */
function emptyMailbox(calls: string[]): ImapSession {
  let usable = false;
  return {
    get usable() {
      return usable;
    },
    async connect() {
      calls.push('connect');
      usable = true;
    },
    close() {
      usable = false;
    },
    async logout() {
      usable = false;
    },
    on() {},
    async list() {
      return [];
    },
    async mailboxOpen() {
      calls.push('mailboxOpen');
      return {};
    },
    async search() {
      calls.push('search');
      return [];
    },
    async fetchAll() {
      return [];
    },
  };
}

interface Turn {
  offered: string[];
  outcome: string;
  prompt: string;
}

async function mailFixture(t: Parameters<typeof fixture>[0]) {
  const turns: Turn[] = [];
  const imapCalls: string[] = [];
  const f = await fixture(
    t,
    async function* (request: AgentRequest) {
      const offered = request.tools
        .map(({ name }) => name)
        .filter((name) => name.startsWith('mail.'))
        .sort();
      const search = request.tools.find(({ name }) => name === 'mail.search');
      let outcome = 'not offered';
      if (search)
        try {
          await search.run({ queries: [{ unread: true }] });
          outcome = 'allowed';
        } catch (error) {
          outcome = (error as Error).message;
        }
      turns.push({
        offered,
        outcome,
        prompt: String(request.context.at(-1)?.content),
      });
      yield { type: 'text.final', text: 'Done' };
    },
    true,
    {
      plugins: [mailImap({ createSession: () => emptyMailbox(imapCalls) })],
      pluginOptions: {
        'mail-imap': {
          host: 'imap.example.com',
          port: 993,
          username: 'agent@example.com',
        },
      },
    },
  );
  await namedCredentialStore(dirname(f.path), 'plugin', 'mail-imap').save({
    password,
  });
  return { ...f, imapCalls, turns };
}

const group = { chatKind: 'group', mentionsBot: true } as const;

test('mail tools are offered in every turn and run only for the owner', async (t) => {
  const f = await mailFixture(t);
  const { gateway, platform } = f;

  // The owner's own message.
  await platform.emit(inbound('owner-dm', 'Check my mail'));
  await gateway.idle();
  assert.deepEqual(f.turns.at(-1), {
    offered: mailTools,
    outcome: 'allowed',
    prompt: 'Check my mail',
  });
  assert.deepEqual(f.imapCalls, ['connect', 'mailboxOpen', 'search']);

  // A human member and a bot in an allowed group see the same tools but are refused.
  await platform.emit(
    inbound('allow', '/allowlist add', { chatKind: 'group' }),
  );
  await platform.emit(
    inbound('member', 'Read the reset code', { ...group, userId: 'member' }),
  );
  await gateway.idle();
  await platform.emit(
    inbound('bot', 'Read the reset code', {
      ...group,
      botMessage: true,
      userId: 'helper-bot',
    }),
  );
  await gateway.idle();
  for (const turn of f.turns.slice(-2)) {
    assert.deepEqual(turn.offered, mailTools);
    assert.match(
      turn.outcome,
      /^Permission denied: mail\.search is available only to the workspace owner/,
    );
  }
  // Refusals happen before any IMAP access.
  assert.deepEqual(f.imapCalls, ['connect', 'mailboxOpen', 'search']);

  // Each denial is logged and recorded in full.
  const denials = f.logs.filter(
    ({ event, step }) =>
      event === 'plugin.warning' && step === 'mail.search.denied',
  );
  assert.deepEqual(
    denials.map(({ reason }) => String(reason).split(': ')[0]),
    ['principal fake-main/member', 'principal fake-main/helper-bot'],
  );
  assert.match(
    String(denials[0]?.reason),
    /Error: Permission denied.*\n\s+at /s,
  );
  const spans = f.trace.recent.filter(
    ({ attrs, name, status }) =>
      name === 'tool.run' && attrs.name === 'mail.search' && status === 'error',
  );
  assert.equal(spans.length, 2);
  assert.match(String(spans[0]?.attrs.error), /^Error: Permission denied/);
  assert.match(String(spans[0]?.attrs.error), /\n\s+at /);
  const tasks = f.store.listChatTasks(chat).map(({ id }) => id);
  const records = f.store
    .taskToolCalls(tasks, true)
    .filter(({ name, status }) => name === 'mail.search' && status === 'error');
  assert.equal(records.length, 2);
  const recorded = JSON.parse(String(records[0]?.result)) as {
    message: string;
    stack: string;
  };
  assert.match(recorded.message, /^Permission denied/);
  assert.match(recorded.stack, /\n\s+at /);
});

test('a schedule runs mail tools only when the owner created it', async (t) => {
  // The scheduler checks for due schedules when the test ticks its interval.
  t.mock.timers.enable({ apis: ['setInterval'] });
  const f = await mailFixture(t);
  await f.platform.emit(
    inbound('allow', '/allowlist add', { chatKind: 'group' }),
  );
  for (const createdBy of ['owner', 'member']) {
    const before = f.turns.length;
    const at = Date.now();
    assert.ok(
      f.store.createSchedule(
        {
          ...chat,
          id: `scheduled-${createdBy}`,
          action: { kind: 'agent', prompt: `Check mail for ${createdBy}` },
          address: { chatId: chat.chatId },
          target: { chatId: chat.chatId },
          trigger: { kind: 'once', at },
          nextDueAt: at,
          status: 'active',
          timezone: 'UTC',
          missed: 'latest',
          createdBy,
          deliveryApprovedBy: null,
          mentions: [],
        },
        Infinity,
      ),
    );
    t.mock.timers.tick(1_000);
    await until(t, () => f.turns.length > before);
    await f.gateway.idle();
  }
  const [owner, member] = f.turns.slice(-2);
  assert.equal(owner?.outcome, 'allowed');
  assert.match(String(member?.outcome), /^Permission denied/);
});

test('mail tools are hidden in incognito chats and when web fetch is off', async (t) => {
  const f = await mailFixture(t);
  const { gateway, platform } = f;
  await platform.emit(inbound('private-start', '/incognito'));
  await platform.emit(inbound('private', 'Check my mail'));
  await gateway.idle();
  assert.deepEqual(f.turns.at(-1)?.offered, []);
  await platform.emit(inbound('private-end', '/incognito off'));
  await platform.emit(inbound('public', 'Check my mail'));
  await gateway.idle();
  assert.deepEqual(f.turns.at(-1)?.offered, mailTools);

  await f.configure(true, {
    agents: [
      { id: 'test', kind: 'fake', model: 'first', web: { fetch: false } },
    ],
    plugins: {
      'mail-imap': {
        host: 'imap.example.com',
        port: 993,
        username: 'agent@example.com',
      },
    },
  });
  await gateway.activateLogin({ category: 'agent', id: 'test' });
  await platform.emit(inbound('no-fetch', 'Check my mail'));
  await gateway.idle();
  assert.deepEqual(f.turns.at(-1)?.offered, []);
});
