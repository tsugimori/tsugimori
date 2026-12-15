import type { AgentRequest } from '@tsugimori/plugin-sdk';
import type { TestContext } from 'node:test';

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { chat, fixture, inbound } from './fixtures/gateway.ts';

const parentMemoryFailure =
  'That bullet is in the parent chat’s memory, which this thread reads but cannot change. Tell the user to change it from the parent chat.';

const parentGroup = { chatKind: 'group', chatTitle: 'Group' } as const;
const thread = { ...parentGroup, threadId: '8' } as const;
const topic = { ...chat, chatId: `${chat.chatId}_${thread.threadId}` };

async function threadFixture(
  t: TestContext,
  followsParent: boolean,
  onRequest?: (request: AgentRequest) => Promise<void>,
) {
  const requests: AgentRequest[] = [];
  const f = await fixture(
    t,
    async function* (request) {
      requests.push(request);
      await onRequest?.(request);
      yield { type: 'text.final', text: 'Done' };
    },
    true,
    { listModels: () => ['parent-model', 'thread-model'] },
  );
  if (followsParent)
    f.platform.platform.capabilities.threadsFollowParent = true;
  // The parent chat is allowlisted and uses its own model.
  await f.platform.emit(inbound('allow', '/allowlist add', parentGroup));
  f.store.setChatRoute(chat, { model: 'parent-model' });
  await f.gateway.idle();
  return { ...f, requests };
}

function triggers(
  f: Awaited<ReturnType<typeof threadFixture>>,
  ref: typeof chat,
  messageIds: readonly string[],
) {
  const seqs = messageIds.map(
    (id) => f.store.getMessage(ref, id, '')?.seq ?? -1,
  );
  const decisions = f.store.triggersForMessages(seqs);
  return messageIds.map((id, i) => [id, decisions.get(seqs[i]!)?.reason]);
}

test('a thread of a platform whose threads follow the parent uses the parent allowlist and settings, keeps its own overrides and memory', async (t) => {
  const f = await threadFixture(t, true);
  await f.platform.emit(
    inbound('parent-turn', 'In the parent', {
      ...parentGroup,
      mentionsBot: true,
      userId: 'member',
    }),
  );
  await f.gateway.idle();
  await f.platform.emit(
    inbound('thread-turn', 'In the thread', {
      ...thread,
      mentionsBot: true,
      userId: 'member',
    }),
  );
  await f.gateway.idle();
  assert.deepEqual(triggers(f, topic, ['thread-turn']), [
    ['thread-turn', 'mention'],
  ]);
  // The thread needs no /allowlist of its own and reads the parent's model.
  assert.equal(f.store.getChat(topic)?.allowlisted, false);
  assert.deepEqual(
    f.requests.map(({ model }) => model),
    ['parent-model', 'parent-model'],
  );
  // History and memory stay per conversation: each has its own chat workspace.
  const [parentRequest, threadRequest] = f.requests;
  assert.ok(parentRequest && threadRequest);
  assert.notEqual(parentRequest.workdir, threadRequest.workdir);
  assert.ok(
    !threadRequest.context.some(({ content }) =>
      content.includes('In the parent'),
    ),
  );

  // The parent's trigger mode applies to the thread too.
  await f.platform.emit(inbound('always', '/trigger always', parentGroup));
  await f.platform.emit(
    inbound('unaddressed', 'No mention here', { ...thread, userId: 'member' }),
  );
  await f.gateway.idle();
  assert.equal(f.store.getChat(topic)?.triggerMode, null);
  assert.equal(f.requests.length, 3);

  // A setting command in the thread overrides only the thread.
  await f.platform.emit(
    inbound('thread-model', '/model test thread-model', thread),
  );
  await f.platform.emit(inbound('thread-mention', '/trigger mention', thread));
  await f.gateway.idle();
  assert.equal(f.store.getChat(topic)?.model, 'thread-model');
  assert.equal(f.store.getChat(chat)?.model, 'parent-model');
  assert.equal(f.store.getChat(chat)?.triggerMode, 'always');
  await f.platform.emit(
    inbound('quiet', 'Still no mention', { ...thread, userId: 'member' }),
  );
  await f.platform.emit(
    inbound('override-turn', 'Mentioned again', {
      ...thread,
      mentionsBot: true,
      userId: 'member',
    }),
  );
  await f.gateway.idle();
  assert.deepEqual(
    f.requests.map(({ model }) => model),
    ['parent-model', 'parent-model', 'parent-model', 'thread-model'],
  );
  assert.deepEqual(triggers(f, topic, ['quiet', 'override-turn']), [
    ['quiet', 'not-addressed'],
    ['override-turn', 'mention'],
  ]);
});

test('a thread of a platform whose threads do not follow the parent keeps its own allowlist and settings', async (t) => {
  const f = await threadFixture(t, false);
  await f.platform.emit(
    inbound('thread-turn', 'In the thread', {
      ...thread,
      mentionsBot: true,
      userId: 'member',
    }),
  );
  await f.gateway.idle();
  assert.equal(f.requests.length, 0);
  assert.deepEqual(triggers(f, topic, ['thread-turn']), [
    ['thread-turn', 'not-allowlisted'],
  ]);

  // Allowlisted on its own, it still uses its own settings, not the parent's.
  await f.platform.emit(inbound('allow-thread', '/allowlist add', thread));
  await f.platform.emit(
    inbound('thread-again', 'Again', {
      ...thread,
      mentionsBot: true,
      userId: 'member',
    }),
  );
  await f.gateway.idle();
  assert.equal(f.requests.length, 1);
  assert.notEqual(f.requests[0]?.model, 'parent-model');
});

test('a thread that follows its parent can deny itself with /allowlist remove, follow the parent again with /allowlist reset, and go quiet with /trigger off', async (t) => {
  const f = await threadFixture(t, true);
  const member = { ...thread, mentionsBot: true, userId: 'member' } as const;
  await f.platform.emit(inbound('remove-thread', '/allowlist remove', thread));
  await f.platform.emit(inbound('after-remove', 'Still there?', member));
  await f.gateway.idle();
  assert.equal(f.requests.length, 0);

  await f.platform.emit(inbound('reset-thread', '/allowlist reset', thread));
  await f.platform.emit(inbound('after-reset', 'Back?', member));
  await f.gateway.idle();
  assert.equal(f.requests.length, 1);
  assert.equal(
    f.platform.sent.find(({ text }) => text.includes('follows its parent'))
      ?.text,
    "This thread follows its parent chat's allowlist again, so it is allowlisted.",
  );

  await f.platform.emit(inbound('off', '/trigger off', thread));
  await f.platform.emit(inbound('after-off', 'Hello?', member));
  await f.gateway.idle();
  assert.equal(f.requests.length, 1);
  assert.deepEqual(
    triggers(f, topic, ['after-remove', 'after-reset', 'after-off']),
    [
      ['after-remove', 'not-allowlisted'],
      ['after-reset', 'mention'],
      ['after-off', 'off'],
    ],
  );
  // The parent chat keeps its own allowlist and trigger mode.
  assert.equal(f.store.getChat(chat)?.allowlisted, true);
  assert.equal(f.store.getChat(chat)?.triggerMode, null);

  // Outside a thread, reset has nothing to return to.
  await f.platform.emit(
    inbound('reset-parent', '/allowlist reset', parentGroup),
  );
  assert.match(f.platform.sent.at(-1)?.text ?? '', /works only in a thread/u);
});

test('a thread reads its parent chat memory read-only and writes only its own', async (t) => {
  const tool = (request: AgentRequest, name: string, args: unknown) =>
    request.tools.find((candidate) => candidate.name === name)!.run(args);
  const contexts = new Map<string, string>();
  const outcomes = new Map<string, unknown>();
  const f = await threadFixture(t, true, async (request) => {
    const message = request.context.findLast(
      ({ source }) => source === 'message',
    )?.content;
    if (!message) return;
    contexts.set(message, JSON.stringify(request.context));
    const run = (name: string, args: unknown) =>
      tool(request, name, args).then(
        (result) => result,
        (error: unknown) => (error as Error).message,
      );
    if (message.includes('remember parent'))
      outcomes.set(
        message,
        await run('memory.save', { scope: 'chat', text: 'Parent fact' }),
      );
    if (message.includes('remember thread'))
      outcomes.set(
        message,
        await run('memory.save', { scope: 'chat', text: 'Thread fact' }),
      );
    if (message.includes('edit parent'))
      outcomes.set(
        message,
        await run('memory.edit', {
          scope: 'chat',
          match: 'Parent fact',
          text: 'Changed',
        }),
      );
    if (message.includes('delete parent'))
      outcomes.set(
        message,
        await run('memory.delete', { scope: 'chat', match: 'Parent fact' }),
      );
  });
  const say = async (id: string, text: string, where: object) => {
    await f.platform.emit(inbound(id, text, { ...where, mentionsBot: true }));
    await f.gateway.idle();
  };
  await say('p1', 'remember parent', parentGroup);
  await say('t1', 'remember thread', thread);
  await say('t2', 'edit parent', thread);
  await say('t3', 'delete parent', thread);
  await say('p2', 'what do you know', parentGroup);

  const threadContext = contexts.get('edit parent') ?? '';
  assert.match(
    threadContext,
    /\\"scope\\":\\"parent-chat\\",\\"content\\":\\"[^"]*Parent fact/u,
  );
  assert.match(threadContext, /\\"scope\\":\\"chat\\".*Thread fact/u);
  assert.equal(outcomes.get('edit parent'), parentMemoryFailure);
  assert.equal(outcomes.get('delete parent'), parentMemoryFailure);
  const parentContext = contexts.get('what do you know') ?? '';
  assert.match(parentContext, /Parent fact/u);
  assert.doesNotMatch(parentContext, /Thread fact|Changed/u);
  assert.doesNotMatch(parentContext, /\\"scope\\":\\"parent-chat/u);
});
