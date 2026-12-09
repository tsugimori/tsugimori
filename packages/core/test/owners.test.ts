import type { AgentRequest } from '@tsugimori/plugin-sdk';

import { renderContextLine } from '@tsugimori/plugin-sdk';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import { chat, fixture, inbound, until } from './fixtures/gateway.ts';

const group = { chatKind: 'group' as const };

/** The trust and sender of each message block the agent received. */
function senders(request: AgentRequest | undefined) {
  return (request?.context ?? [])
    .filter((block) => block.source === 'message')
    .map((block) => {
      const line = JSON.parse(renderContextLine(block)) as {
        from: [string, string?] | null;
        trust: string;
      };
      return [line.from?.[0], line.trust];
    });
}

async function ownersFixture(t: TestContext, owner: string | string[]) {
  const requests: AgentRequest[] = [];
  const calls: string[] = [];
  const f = await fixture(
    t,
    async function* (request) {
      requests.push(request);
      if (request.context.at(-1)?.content === 'Use the scoped tool')
        await request.tools
          .find(({ name }) => name === 'scoped_tool')!
          .run({ id: 'owners' });
      yield { type: 'text.final', text: 'Done' };
    },
    true,
    { owner, onScopedTool: (_, userId) => calls.push(userId) },
  );
  return { ...f, calls, requests };
}

async function requestCard(
  context: TestContext,
  f: Awaited<ReturnType<typeof ownersFixture>>,
) {
  await f.platform.emit(
    inbound('use-tool', 'Use the scoped tool', {
      ...group,
      mentionsBot: true,
      userId: 'member',
    }),
  );
  await until(context, () =>
    f.store.listApprovals().some(({ promptMessageId }) => promptMessageId),
  );
  const card = f.platform.sent.find(({ approval }) => approval);
  assert.ok(card?.buttons);
  return card;
}

async function press(
  f: Awaited<ReturnType<typeof ownersFixture>>,
  card: Awaited<ReturnType<typeof requestCard>>,
  userId: string,
) {
  await f.platform.emit({
    type: 'callback',
    callbackId: card.buttons![0]!.id,
    chatId: card.chatId,
    messageId: card.messageId,
    userId,
  });
}

for (const config of [['owner', 'second'], 'owner'] as const) {
  const list = Array.isArray(config);
  test(`${list ? 'an owner list' : 'a single owner ID'}: every configured ID is an owner and nobody else is`, async (context) => {
    const f = await ownersFixture(context, [...[config].flat()]);

    // Owner-only command: a stranger cannot allowlist a group, a listed owner can.
    await f.platform.emit(
      inbound('stranger-allow', '/allowlist add', {
        ...group,
        userId: 'stranger',
      }),
    );
    assert.notEqual(f.store.getChat(chat)?.allowlisted, true);
    await f.platform.emit(
      inbound('owner-allow', '/allowlist add', {
        ...group,
        userId: list ? 'second' : 'owner',
      }),
    );
    assert.equal(f.store.getChat(chat)?.allowlisted, true);

    // Message trust: only configured IDs are marked as the owner.
    for (const userId of ['owner', 'second', 'stranger']) {
      await f.platform.emit(
        inbound(`ask-${userId}`, `Hello from ${userId}`, {
          ...group,
          mentionsBot: true,
          userId,
        }),
      );
      await f.gateway.idle();
      assert.deepEqual(senders(f.requests.at(-1)).at(-1), [
        userId,
        userId === 'owner' || (list && userId === 'second')
          ? 'owner'
          : 'member',
      ]);
    }

    // Approval card in the group: a stranger's press does nothing, a listed owner's counts.
    const card = await requestCard(context, f);
    assert.equal(card.chatId, chat.chatId);
    await press(f, card, 'stranger');
    assert.deepEqual(f.calls, []);
    if (list) {
      await press(f, card, 'second');
      await until(context, () => f.calls.length > 0);
      assert.deepEqual(f.calls, ['member']);
      assert.equal(f.store.listApprovals()[0]?.decidedBy, 'second');
    } else {
      await press(f, card, 'second');
      assert.deepEqual(f.calls, []);
      await press(f, card, 'owner');
      await until(context, () => f.calls.length > 0);
      assert.deepEqual(f.calls, ['member']);
    }
    await f.gateway.idle();
  });
}

test('an owner list sends private approval cards only to the first owner’s DM', async (context) => {
  const results: unknown[] = [];
  const f = await fixture(
    context,
    async function* (request) {
      if (request.context.at(-1)?.content === 'Edit the guide')
        results.push(
          await request.tools
            .find(({ name }) => name === 'workspace.edit')!
            .run({
              summary: 'Edit the guide',
              changes: [{ path: 'AGENTS.md', text: 'Guide\n' }],
            })
            .catch((error: unknown) => error),
        );
      yield { type: 'text.final', text: 'Done' };
    },
    true,
    { owner: ['owner', 'second'] },
  );
  const dm = (userId: string) => ({ chatId: `${userId}-dm`, userId });
  await f.platform.emit(inbound('owner-dm', 'Hi', dm('owner')));
  await f.platform.emit(inbound('second-dm', 'Hi', dm('second')));
  await f.gateway.idle();
  await f.platform.emit(inbound('allow', '/allowlist add', group));
  await f.platform.emit(
    inbound('edit', 'Edit the guide', {
      ...group,
      mentionsBot: true,
      userId: 'second',
    }),
  );
  await until(context, () =>
    f.store.listApprovals().some(({ promptMessageId }) => promptMessageId),
  );
  const cards = f.platform.sent.filter(({ approval }) => approval);
  assert.deepEqual(
    cards.map(({ chatId }) => chatId),
    ['owner-dm'],
  );
  await f.gateway.idle();
});
