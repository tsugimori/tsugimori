import type { AgentRequest, InboundMessage } from '@tsugimori/plugin-sdk';

import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import { systemMessages } from '../src/system-messages.ts';
import { adapterId, fixture, inbound, until } from './fixtures/gateway.ts';

const devTeam = { adapterId, chatId: 'dev', kind: 'group', title: 'Dev Team' };
const opsRoom = { adapterId, chatId: 'ops', kind: 'group', title: 'Ops Room' };
const aliceDm = { adapterId, chatId: 'alice', kind: 'dm', title: null };
const group = { adapterId, chatId: 'members' };

type Result = Record<string, unknown> & { error?: string };

async function crossChatFixture(t: TestContext) {
  const turns: AgentRequest[] = [];
  const results: Result[] = [];
  const f = await fixture(t, async function* (request) {
    turns.push(request);
    const prompt =
      request.context.findLast(({ source }) => source === 'message')?.content ??
      '';
    const call = /call (\S+) (\{[\s\S]*\})$/u.exec(prompt);
    if (call) {
      const tool = request.tools.find(({ name }) => name === call[1]);
      assert.ok(tool, `tool ${call[1]}`);
      try {
        results.push((await tool.run(JSON.parse(call[2]!))) as Result);
      } catch (error) {
        results.push({ error: (error as Error).message });
      }
    }
    yield { type: 'text.final', text: 'Done' };
  });
  const record = (
    chat: typeof devTeam | typeof aliceDm,
    user: { display: string; userId: string; username?: string },
    messageId: string,
    text: string,
  ) => {
    const recorded = f.store.recordInbound(
      chat as Parameters<typeof f.store.recordInbound>[0],
      { adapterId, ...user },
      {
        adapterId,
        chatId: chat.chatId,
        messageId,
        direction: 'inbound',
        userId: user.userId,
        text,
        threadId: null,
        replyTo: null,
        raw: null,
      },
    );
    assert.ok(recorded);
    return recorded;
  };
  const call = async (
    id: string,
    tool: string,
    args: unknown,
    overrides: Partial<InboundMessage> = {},
  ) => {
    const before = results.length;
    await f.platform.emit(
      inbound(id, `call ${tool} ${JSON.stringify(args)}`, overrides),
    );
    await until(t, () => results.length > before);
    return results.at(-1)!;
  };
  return { ...f, call, record, turns };
}

function seed(f: Awaited<ReturnType<typeof crossChatFixture>>) {
  const bob = { userId: 'bob', display: 'Bob' };
  const alice = { userId: 'alice', display: 'Alice Chen', username: 'alicec' };
  f.record(devTeam, bob, 'd1', 'The deploy failed on staging');
  f.record(devTeam, bob, 'd2', 'Unrelated lunch plans');
  f.record(opsRoom as typeof devTeam, bob, 'o1', 'Rollback finished');
  const early = f.record(aliceDm, alice, 'a1', 'Morning note about deploy');
  // Later DM messages fall in a time window that excludes the first one.
  while (Date.now() <= early.recordedAt!) {
    /* wait for the next millisecond */
  }
  const later = f.record(aliceDm, alice, 'a2', 'Afternoon rollback question');
  f.record(aliceDm, alice, 'a3', 'Evening follow-up');
  return { early, later };
}

test('the owner searches several chats, including a DM, in one call', async (t) => {
  const f = await crossChatFixture(t);
  seed(f);
  const found = (await f.call('s1', 'history.search_chats', {
    chats: ['Dev', 'ops room', 'alicec', 'nowhere'],
    query: ['deploy', 'rollback'],
  })) as {
    results: {
      chat: { id: string; kind: string; title: string };
      messages: { matched: string[]; text: string }[];
    }[];
    trust: string;
    unmatched: string[];
  };
  assert.equal(found.trust, 'untrusted');
  assert.deepEqual(found.unmatched, ['nowhere']);
  assert.deepEqual(
    found.results.map(({ chat, messages }) => [
      chat.id,
      chat.title,
      messages.map(({ text }) => text),
    ]),
    [
      [`${adapterId}:dev`, 'Dev Team', ['The deploy failed on staging']],
      [`${adapterId}:ops`, 'Ops Room', ['Rollback finished']],
      [
        `${adapterId}:alice`,
        'Alice Chen',
        ['Afternoon rollback question', 'Morning note about deploy'],
      ],
    ],
  );
  // The trace records the call, and its tool call detail keeps the input and result.
  const span = f.trace.recent.find(
    ({ name, attrs }) =>
      name === 'tool.run' && attrs.name === 'history.search_chats',
  );
  assert.ok(span);
  assert.equal(span.status, 'ok');
  const detail = f.gateway.admin.toolCall(
    String(span.attrs.taskId),
    Number(span.attrs.toolCallSeq),
  );
  assert.match(detail?.args ?? '', /ops room/);
  assert.match(detail?.result ?? '', /The deploy failed on staging/);
});

test('the owner searches every chat without listing them, and an oversized match is noted', async (t) => {
  const f = await crossChatFixture(t);
  seed(f);
  const bob = { userId: 'bob', display: 'Bob' };
  // A match whose replied-to text alone is larger than the whole result size.
  f.store.recordInbound(
    opsRoom as Parameters<typeof f.store.recordInbound>[0],
    { adapterId, ...bob },
    {
      adapterId,
      chatId: opsRoom.chatId,
      messageId: 'o2',
      direction: 'inbound',
      userId: bob.userId,
      text: 'rollback again',
      threadId: null,
      replyTo: 'o1',
      raw: null,
      metadata: { replyTo: { id: 'o1', text: 'x'.repeat(60_000) } },
    },
  );
  type Found = {
    moreChats?: string[];
    results: {
      chat: { id: string };
      messages: { text: string }[];
      next?: Record<string, unknown>;
      oversized?: number[];
    }[];
  };
  const found = (await f.call('s1', 'history.search_chats', {
    query: ['deploy', 'rollback'],
    limit: 1,
  })) as Found;
  assert.equal(found.moreChats, undefined);
  const byChat = new Map(
    found.results.map((result) => [result.chat.id, result]),
  );
  // The owner's own chat matches too: the call names the terms.
  assert.deepEqual(
    [...byChat.keys()].filter((id) => id !== `${adapterId}:room`).sort(),
    [`${adapterId}:alice`, `${adapterId}:dev`, `${adapterId}:ops`],
  );
  // Chats with newer matches come first.
  const order = found.results.map(({ chat }) => chat.id);
  assert.ok(
    order.indexOf(`${adapterId}:ops`) < order.indexOf(`${adapterId}:dev`),
  );
  const ops = byChat.get(`${adapterId}:ops`)!;
  // It is left out with a note instead of failing the call.
  assert.deepEqual(ops.messages, []);
  assert.deepEqual(ops.oversized, [f.store.getMessage(opsRoom, 'o2')!.seq]);
  assert.ok(JSON.stringify(found).length < 41_000);
  // Each chat's next continues that chat.
  const older = (await f.call('s2', 'history.search_chats', {
    query: ['deploy', 'rollback'],
    limit: 1,
    ...ops.next,
  })) as Found;
  assert.deepEqual(
    older.results.map(({ messages }) => messages.map(({ text }) => text)),
    [['Rollback finished']],
  );
  // beforeSeq alone cannot pick a chat.
  assert.match(
    (
      await f.call('s3', 'history.search_chats', {
        query: 'deploy',
        beforeSeq: 5,
      })
    ).error!,
    /beforeSeq needs chats that match one chat/u,
  );
});

test('the owner resolves chats by name and platform and reads a DM time window', async (t) => {
  const f = await crossChatFixture(t);
  const { later } = seed(f);
  const listed = (await f.call('l1', 'history.chats', {
    query: ['alice', 'TEAM'],
    platform: adapterId,
  })) as { chats: { id: string; kind: string; username?: string }[] };
  assert.deepEqual(listed.chats, [
    {
      id: `${adapterId}:alice`,
      platform: adapterId,
      kind: 'dm',
      title: 'Alice Chen',
      username: 'alicec',
    },
    {
      id: `${adapterId}:dev`,
      platform: adapterId,
      kind: 'group',
      title: 'Dev Team',
    },
  ]);
  const dms = (await f.call('l2', 'history.chats', { kind: 'dm' })) as {
    chats: { id: string }[];
  };
  assert.ok(dms.chats.every(({ id }) => id !== `${adapterId}:dev`));
  assert.equal(
    (
      (await f.call('l3', 'history.chats', { platform: 'other-main' })) as {
        chats: unknown[];
      }
    ).chats.length,
    0,
  );

  const window = (await f.call('r1', 'history.read_chat', {
    chat: 'Alice',
    fromTime: later.recordedAt,
    limit: 1,
  })) as {
    chat: { id: string };
    messages: { text: string }[];
    next: Record<string, unknown>;
  };
  assert.equal(window.chat.id, `${adapterId}:alice`);
  assert.deepEqual(
    window.messages.map(({ text }) => text),
    ['Afternoon rollback question'],
  );
  assert.equal(window.next.chat, `${adapterId}:alice`);
  assert.equal(window.next.fromTime, later.recordedAt);
  const rest = (await f.call('r2', 'history.read_chat', window.next)) as {
    messages: { text: string }[];
    next?: unknown;
  };
  assert.deepEqual(
    rest.messages.map(({ text }) => text),
    ['Evening follow-up'],
  );
  assert.equal(rest.next, undefined);

  const range = (await f.call('r3', 'history.read_chat', {
    chat: `${adapterId}:dev`,
    seq: f.store.getMessage(devTeam, 'd1')!.seq,
    throughSeq: f.store.getMessage(devTeam, 'd2')!.seq,
  })) as { messages: { text: string }[] };
  assert.deepEqual(
    range.messages.map(({ text }) => text),
    ['The deploy failed on staging', 'Unrelated lunch plans'],
  );

  // A fragment that matches several chats needs an exact ID.
  assert.match(
    (await f.call('r4', 'history.read_chat', { chat: 'e', seq: 1 })).error!,
    /^e matches 2 chats\. Use one ID: fake-main:alice, fake-main:dev$/u,
  );
  assert.match(
    (await f.call('r5', 'history.read_chat', { chat: 'nowhere', seq: 1 }))
      .error!,
    /No stored chat matches nowhere/,
  );
});

test('members get the same tools but cannot read other chats', async (t) => {
  const f = await crossChatFixture(t);
  seed(f);
  const member = {
    chatId: group.chatId,
    chatKind: 'group' as const,
    userId: 'member',
    mentionsBot: true,
  };
  // The first message stores the group so the owner can allowlist it.
  await f.platform.emit(
    inbound('m0', 'hello', { ...member, mentionsBot: false }),
  );
  f.store.setAllowlisted(group, true);
  for (const [tool, args] of [
    ['history.chats', {}],
    ['history.search_chats', { chats: ['Dev'], query: 'deploy' }],
    ['history.read_chat', { chat: 'alice', seq: 1 }],
  ] as const) {
    const result = await f.call(`m-${tool}`, tool, args, member);
    assert.equal(result.error, systemMessages('en').otherChatsOwnerOnly);
    assert.doesNotMatch(JSON.stringify(result), /deploy failed|Alice Chen/);
  }
  const names = (request: AgentRequest) =>
    request.tools.map(({ name, deferred }) => [name, deferred?.summary]);
  // The owner's turn offers the same tool list, with the same deferred tools,
  // keeping the prompt prefix stable.
  await f.call('o1', 'history.chats', { kind: 'group' });
  assert.deepEqual(names(f.turns.at(-1)!), names(f.turns.at(-2)!));
});
