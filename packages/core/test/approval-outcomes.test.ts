import type {
  ChoiceUpdate,
  OutboundMessage,
  ToolResult,
} from '@tsugimori/plugin-sdk';

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test, type TestContext } from 'node:test';

import { chat, fixture, inbound, until } from './fixtures/gateway.ts';

type Fixture = Awaited<ReturnType<typeof fixture>>;
type Options = NonNullable<Parameters<typeof fixture>[3]>;

const deniedNotice =
  'Not going ahead this time — feel free to adjust it and ask me again.';
const group = { chatKind: 'group' as const, mentionsBot: true };
const member = { ...group, userId: 'member' };
const never = 60_000;

/** The tool calls a request text stands for, with the arguments they take. */
const calls: Record<string, [string, unknown]> = {
  configure: [
    'system.configure',
    {
      summary: 'Use second',
      changes: [{ path: ['agents', 'test', 'model'], value: 'second' }],
    },
  ],
  edit: [
    'workspace.edit',
    {
      summary: 'Private summary',
      changes: [{ path: 'SOUL.md', text: 'Private text\n' }],
    },
  ],
  rule: ['rules.write', { path: 'rules/tone.md', text: 'Be brief.\n' }],
  scoped: ['scoped_tool', { id: 'one' }],
  write: ['workspace.write', { path: 'notes.md', text: 'Note\n' }],
};

/** A gateway whose agent makes the call its message names, then says so. */
async function setUp(t: TestContext, options: Options = {}, hold = false) {
  const results: unknown[] = [];
  const contexts: string[] = [];
  const release = Promise.withResolvers<void>();
  const f = await fixture(
    t,
    async function* (request) {
      contexts.push(JSON.stringify(request.context));
      const text = request.context.at(-1)!.content;
      const call =
        text === 'schedule'
          ? ([
              'schedule.create',
              {
                action: { kind: 'message', text: 'Reminder' },
                trigger: { kind: 'once', at: Date.now() + 60_000 },
                needsApproval: true,
              },
            ] as const)
          : text === 'history'
            ? (['history.read', { seq: 1, throughSeq: 1_000 }] as const)
            : calls[text];
      if (!call) return;
      const tool = request.tools.find(({ name }) => name === call[0]);
      assert.ok(tool, call[0]);
      results.push(
        await tool
          .run(call[1])
          .catch((error: Error) => error.message as ToolResult),
      );
      if (hold && text !== 'history') await release.promise;
      yield { type: 'text.final', text: 'Agent reply' };
    },
    true,
    { approvalWaitMs: never, ...options },
  );
  await f.platform.emit(inbound('owner-dm', 'Hello', { chatId: 'owner' }));
  await f.platform.emit(inbound('allow', '/allowlist add', group));
  await f.gateway.idle();
  return { ...f, contexts, release: () => release.resolve(), results };
}

/** Waits for the linked approval card and returns it. */
async function card(t: TestContext, f: Pick<Fixture, 'platform' | 'store'>) {
  await until(t, () =>
    f.store.listApprovals().some(({ promptMessageId }) => promptMessageId),
  );
  const approval = f.store.listApprovals()[0]!;
  const sent = f.platform.sent.find(
    ({ messageId }) => messageId === approval.promptMessageId,
  )!;
  return { approval, sent };
}

const reply = (
  f: Pick<Fixture, 'platform'>,
  { chatId, messageId }: OutboundMessage & { messageId: string },
  text: 'deny' | 'yes',
  userId = 'owner',
) =>
  f.platform.emit(
    inbound('decision', text, {
      chatId,
      ...(chatId === chat.chatId && { chatKind: 'group' as const }),
      replyTo: { id: messageId },
      userId,
    }),
  );

/** What the bot sent apart from cards and the agent's own reply. */
const notices = (f: Pick<Fixture, 'platform'>) =>
  f.platform.sent
    .filter(({ approval, text }) => !approval && text !== 'Agent reply')
    .map(({ text }) => text)
    .slice(1); // The answer to /allowlist.

test('an owner who declines their own waiting system.configure card gets no notice', async (t) => {
  const f = await setUp(t);
  await f.platform.emit(inbound('ask', 'configure', group));
  const { sent } = await card(t, f);
  await reply(f, sent, 'deny');
  await f.gateway.idle();
  assert.match(
    String(f.results[0]),
    /^Not approved: the approval card for system\.configure was declined/,
  );
  assert.deepEqual(notices(f), []);
  assert.equal(f.platform.feedback.at(-1)?.decision, 'deny');
  assert.equal(f.platform.feedback.at(-1)?.replyTo, undefined);
});

for (const from of ['the owner DM', 'a group'] as const)
  test(`an owner who declines their own workspace.edit card from ${from} gets no notice, and later turns read the denial`, async (t) => {
    const f = await setUp(t);
    const target = from === 'a group' ? group : { chatId: 'owner' };
    await f.platform.emit(inbound('ask', 'edit', target));
    const { approval, sent } = await card(t, f);
    await f.gateway.idle();
    assert.equal(sent.chatId, 'owner');
    const before = f.platform.sent.length;
    const turns = f.contexts.length;
    await reply(f, sent, 'deny');
    await f.gateway.idle();
    assert.equal(f.platform.sent.length, before);
    assert.equal(f.contexts.length, turns, 'no turn starts');
    // Nothing else shows it, so the feedback may answer the typed denial.
    assert.equal(f.platform.feedback.at(-1)?.replyTo, 'decision');
    const owner = { adapterId: chat.adapterId, chatId: 'owner' };
    const stored = f.store.getMessage(owner, sent.messageId, '')!.text;
    assert.match(stored, /Private summary[\s\S]*\n❌ Denied · owner · /u);
    assert.equal(f.store.getApproval(approval.id)?.status, 'denied');

    await f.platform.emit(inbound('look', 'history', target));
    await f.gateway.idle();
    const history = JSON.stringify(f.results.at(-1));
    if (from === 'a group') {
      assert.match(history, /"text":"workspace\.edit ❌ Denied"/u);
      assert.doesNotMatch(history, /Private/u);
      // A fresh session sees the same line.
      await f.platform.emit(inbound('new', '/new', group));
      await f.platform.emit(inbound('hello', 'What happened?', group));
      await f.gateway.idle();
      assert.match(f.contexts.at(-1)!, /workspace\.edit ❌ Denied/u);
      assert.doesNotMatch(f.contexts.at(-1)!, /Private/u);
    } else {
      assert.match(history, /❌ Denied · owner/u);
      assert.doesNotMatch(history, /workspace\.edit ❌ Denied/u);
    }
  });

test('a member is told of a denial only when the agent no longer waits', async (t) => {
  await t.test('waiting', async (t) => {
    const f = await setUp(t);
    await f.platform.emit(inbound('ask', 'scoped', member));
    await reply(f, (await card(t, f)).sent, 'deny');
    await f.gateway.idle();
    assert.match(String(f.results[0]), /^Not approved: /);
    assert.deepEqual(notices(f), []);
  });
  await t.test('task ended', async (t) => {
    const f = await setUp(t, { approvalWaitMs: 1 });
    await f.platform.emit(inbound('ask', 'scoped', member));
    const { sent } = await card(t, f);
    await f.gateway.idle();
    await reply(f, sent, 'deny');
    await f.gateway.idle();
    assert.deepEqual(notices(f), [deniedNotice]);
    assert.equal(f.platform.sent.at(-1)?.replyTo, 'ask');
    // The notice answers the typed denial where replies are scarce.
    assert.equal(f.platform.feedback.at(-1)?.replyTo, undefined);
  });
  await t.test('pending rules.write in a running task', async (t) => {
    const f = await setUp(t, {}, true);
    await f.platform.emit(inbound('ask', 'rule', member));
    const { sent } = await card(t, f);
    await until(t, () => f.results.length === 1);
    assert.equal((f.results[0] as { pending?: true }).pending, true);
    await reply(f, sent, 'deny');
    await until(t, () => notices(f).length > 0);
    assert.deepEqual(notices(f), [deniedNotice]);
    f.release();
    await f.gateway.idle();
    assert.deepEqual(notices(f), [deniedNotice]);
  });
});

for (const waiting of [true, false])
  for (const [name, request, notice] of [
    ['an approval', 'write', /^Applied.*notes\.md/],
    ['a failure after approval', 'write', /^The action could not be completed/],
    ['a generic approval', 'scoped', /^The action is complete\.$/],
  ] as const)
    test(`${name} ${waiting ? 'goes only to the waiting agent' : 'is announced when no agent waits'}`, async (t) => {
      const f = await setUp(t, waiting ? {} : { approvalWaitMs: 1 });
      await f.platform.emit(inbound('ask', request, member));
      const { sent } = await card(t, f);
      if (!waiting) await f.gateway.idle();
      if (name.startsWith('a failure')) {
        const rename = fs.renameSync;
        t.mock.method(
          fs,
          'renameSync',
          (...args: Parameters<typeof fs.renameSync>) => {
            if (String(args[1]).endsWith('/notes.md'))
              throw new Error('Simulated rename failure');
            return rename(...args);
          },
        );
      }
      await reply(f, sent, 'yes');
      if (waiting) {
        await f.gateway.idle();
        assert.equal(f.results.length, 1);
        assert.deepEqual(notices(f), []);
      } else {
        await until(t, () => notices(f).length > 0);
        assert.equal(notices(f).length, 1);
        assert.match(notices(f)[0]!, notice);
      }
    });

for (const waiting of [true, false])
  test(`an expired schedule card ${waiting ? 'goes only to the waiting agent' : 'is announced when no agent waits'}`, async (t) => {
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    t.mock.timers.enable({ apis: ['setInterval'] });
    const f = await setUp(t, waiting ? {} : { approvalWaitMs: 1 });
    await f.platform.emit(inbound('ask', 'schedule', group));
    const { approval } = await card(t, f);
    if (!waiting) await f.gateway.idle();
    now += 61_000;
    t.mock.timers.tick(1_000);
    await until(
      t,
      () => f.store.getApproval(approval.id)?.status === 'expired',
    );
    if (waiting) {
      await f.gateway.idle();
      assert.match(String(f.results[0]), /No confirmation came for schedule/);
      assert.deepEqual(notices(f), []);
    } else {
      await until(t, () => notices(f).length > 0);
      assert.match(notices(f)[0]!, /^No confirmation came for schedule/);
    }
  });

test('a platform without approval feedback edits a declined card only when no agent waits', async (t) => {
  for (const waiting of [true, false]) {
    const f = await setUp(t, {
      locale: 'zh-TW',
      ...(!waiting && { approvalWaitMs: 1 }),
    });
    const { platform } = f.platform;
    const edits: ChoiceUpdate[] = [];
    delete platform.respondToApproval;
    platform.capabilities = { ...platform.capabilities, inlineButtons: false };
    platform.updateChoices = async (update) => {
      edits.push(update);
    };
    await f.platform.emit(inbound('ask', 'scoped', group));
    const { sent } = await card(t, f);
    if (!waiting) await f.gateway.idle();
    const before = f.platform.sent.length;
    await reply(f, sent, 'deny');
    await f.gateway.idle();
    if (waiting) {
      assert.deepEqual(edits, []);
      assert.equal(f.platform.sent.at(-1)?.text, 'Agent reply');
      continue;
    }
    assert.equal(f.platform.sent.length, before);
    assert.equal(edits.length, 1);
    assert.equal(edits[0]!.messageId, sent.messageId);
    assert.equal(edits[0]!.text, `${sent.text}\n\n❌ 已拒絕`);
    assert.deepEqual(edits[0]!.buttons, []);
    assert.match(
      f.store.getMessage(chat, sent.messageId, '')!.text,
      /❌ 已拒絕 · owner/u,
    );
  }
});
