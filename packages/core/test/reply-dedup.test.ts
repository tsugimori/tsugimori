import type { AgentRequest, ContextBlock } from '@tsugimori/plugin-sdk';

import {
  compactContextReplies,
  isStableInstruction,
  renderTurnContext,
} from '@tsugimori/plugin-sdk';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { chat, fixture, inbound, until } from './fixtures/gateway.ts';

const group = { chatKind: 'group' } as const;
const long = 'The whole proposal, line by line. '.repeat(120);

/** The input the Claude and Codex adapters render for a request. */
const rendered = (request: AgentRequest) =>
  renderTurnContext(
    request.context,
    request.resumeSessionId
      ? ({ source }) => source === 'message'
      : (block) => !isStableInstruction(block),
  );
const count = (text: string, part: string) => text.split(part).length - 1;
const replyToLong = (id: string, text: string) =>
  inbound(id, text, {
    ...group,
    mentionsBot: true,
    replyTo: { id: 'long' },
  });

async function chatAgent(
  t: Parameters<typeof fixture>[0],
  options: { recentMessages?: number; resume?: boolean } = {},
) {
  const requests: AgentRequest[] = [];
  const f = await fixture(
    t,
    async function* (request) {
      if (request.purpose) return;
      requests.push(request);
      if (options.resume) yield { type: 'sessionId', sessionId: 'native' };
      yield { type: 'text.final', text: 'noted' };
    },
    true,
    {
      context: {
        recentMessages: options.recentMessages ?? 30,
        summary: { enabled: false },
      },
    },
  );
  return { f, requests };
}

test('consecutive replies to one long message carry its full text once per turn', async (t) => {
  const { f, requests } = await chatAgent(t);
  await f.platform.emit(inbound('long', long, group));
  for (const id of ['r1', 'r2', 'r3']) {
    await f.platform.emit(replyToLong(id, `thought ${id}`));
    await f.gateway.idle();
  }
  const last = requests.at(-1)!;
  assert.equal(last.resumeSessionId, undefined);
  assert.equal(count(rendered(last), long), 1);
  // The gateway's own blocks keep the whole reply target for images and records.
  const trigger = last.context.find(({ message }) => message?.id === 'r3');
  assert.equal(trigger?.message?.replyTo?.text, long);
  assert.equal(trigger?.message?.replyTo?.from?.[0], 'owner');
});

test('a replied message outside the history keeps its full text', async (t) => {
  const { f, requests } = await chatAgent(t, { recentMessages: 2 });
  await f.platform.emit(inbound('long', long, group));
  for (const id of ['other-1', 'other-2', 'other-3'])
    await f.platform.emit(inbound(id, `other ${id}`, group));
  await f.platform.emit(replyToLong('r1', 'about the old proposal'));
  await f.gateway.idle();
  const last = requests.at(-1)!;
  assert.ok(last.context.every(({ message }) => message?.id !== 'long'));
  assert.equal(count(rendered(last), long), 1);
  assert.equal(
    JSON.parse(rendered(last).split('\n').at(-1)!).replyTo.text,
    long,
  );
});

test('a resumed session gets the full text of a message an earlier turn sent', async (t) => {
  // The gateway cannot tell whether the session compacted an earlier turn,
  // so a message from an earlier turn counts as not in context.
  const { f, requests } = await chatAgent(t, { resume: true });
  await f.platform.emit(inbound('long', long, { ...group, mentionsBot: true }));
  await f.gateway.idle();
  await f.platform.emit(replyToLong('r1', 'first thought'));
  await f.gateway.idle();
  await f.platform.emit(inbound('note', 'plain note', group));
  await f.platform.emit(replyToLong('r2', 'second thought'));
  await f.gateway.idle();
  assert.deepEqual(
    requests.map(({ resumeSessionId }) => resumeSessionId),
    [undefined, 'native', 'native'],
  );
  for (const request of requests.slice(1))
    assert.equal(count(rendered(request), long), 1);
});

test('historyChars counts the reply JSON the agent receives', async (t) => {
  const { f, requests } = await chatAgent(t);
  await f.platform.emit(inbound('long', long, group));
  await f.platform.emit(replyToLong('r1', 'first'));
  await f.gateway.idle();
  await f.platform.emit(replyToLong('r2', 'second'));
  await f.gateway.idle();
  const last = requests.at(-1)!;
  const shown = compactContextReplies(last.context);
  let expected = 0;
  for (const [index, block] of last.context.entries())
    if (block.source === 'message' && block.message?.id !== 'r2') {
      const replyTo = shown[index]?.message?.replyTo;
      expected +=
        block.content.length + (replyTo ? JSON.stringify(replyTo).length : 0);
    }
  const r1 = shown.find(({ message }) => message?.id === 'r1');
  assert.deepEqual(Object.keys(r1?.message?.replyTo ?? {}), ['id', 'from']);
  await f.trace.flush();
  const task = f.store
    .listChatTasks(chat)
    .find(({ sourceMessageId }) => sourceMessageId === 'r2');
  const record = await f.gateway.admin.task(task!.id);
  assert.equal(record?.task.agentRuns?.at(-1)?.prompt?.historyChars, expected);
  assert.ok(expected > long.length);
});

test('the summary input names a reply target already in the batch by ID', async (t) => {
  const summaries: AgentRequest[] = [];
  const f = await fixture(
    t,
    async function* (request) {
      if (request.purpose === 'summary') {
        summaries.push(request);
        yield { type: 'text.final', text: 'Summary.' };
        return;
      }
      if (request.purpose) return;
      yield { type: 'text.final', text: 'reply' };
    },
    true,
    { context: { recentMessages: 2, summary: { minMessages: 2 } } },
  );
  const short = 'A short proposal.';
  await f.platform.emit(inbound('long', short, group));
  for (const id of ['r1', 'r2'])
    await f.platform.emit(
      inbound(id, `thought ${id}`, { ...group, replyTo: { id: 'long' } }),
    );
  for (const id of ['x1', 'x2'])
    await f.platform.emit(inbound(id, `other ${id}`, group));
  await f.platform.emit(
    inbound('trigger', 'Summarize', { ...group, mentionsBot: true }),
  );
  await f.gateway.idle();
  await until(t, () => summaries.length > 0);
  const excerpts = summaries[0]!.context
    .filter(({ source }: ContextBlock) => source === 'message')
    .map(({ content }) => JSON.parse(content));
  const replies = excerpts.filter(({ replyTo }) => replyTo);
  assert.deepEqual(
    replies.map(({ id, replyTo }) => [id, replyTo]),
    [
      ['r1', { id: 'long', from: ['owner'] }],
      ['r2', { id: 'long', from: ['owner'] }],
    ],
  );
  assert.equal(excerpts.filter(({ text }) => text === short).length, 1);
});

test('a deleted reply target stays out of the turn', async (t) => {
  const { f, requests } = await chatAgent(t);
  await f.platform.emit(inbound('long', long, group));
  await f.platform.emit(replyToLong('r1', 'first'));
  await f.gateway.idle();
  await f.platform.emit({
    type: 'delete',
    chatId: chat.chatId,
    messageId: 'long',
  });
  await f.platform.emit(replyToLong('r2', 'second'));
  await f.gateway.idle();
  const last = requests.at(-1)!;
  assert.ok(last.context.some(({ message }) => message?.id === 'r2'));
  assert.equal(count(rendered(last), long), 0);
});

test('the admin record keeps the turn as the agent received it', async (t) => {
  const { f, requests } = await chatAgent(t);
  await f.platform.emit(inbound('long', long, group));
  for (const id of ['r1', 'r2', 'r3']) {
    await f.platform.emit(replyToLong(id, `thought ${id}`));
    await f.gateway.idle();
  }
  await f.trace.flush();
  const task = f.store
    .listChatTasks(chat)
    .find(({ sourceMessageId }) => sourceMessageId === 'r3');
  const record = await f.gateway.admin.task(task!.id);
  assert.ok(record);
  // The gateway's own blocks still carry the whole target, for images and attachment access.
  const sent = requests.at(-1)!;
  assert.equal(
    sent.context.find(({ message }) => message?.id === 'r3')?.message?.replyTo
      ?.text,
    long,
  );
  const messages = record.context.filter(
    ({ kind, message }) => (kind === 'history' || kind === 'new') && message,
  );
  assert.deepEqual(
    messages.map(({ message }) => message?.id),
    ['long', 'r1', 'bot-1', 'r2', 'bot-2', 'r3'],
  );
  assert.equal(count(JSON.stringify(record.context), long), 1);
  for (const { message } of messages)
    if (message?.id.startsWith('r'))
      assert.deepEqual(Object.keys(message.replyTo ?? {}), ['id', 'from']);
  // historyChars is the rendered length of the recorded history.
  const historyChars = record.context
    .filter(({ kind }) => kind === 'history')
    .reduce(
      (sum, { text, message }) =>
        sum +
        (text?.length ?? 0) +
        (message?.replyTo ? JSON.stringify(message.replyTo).length : 0),
      0,
    );
  assert.equal(
    record.task.agentRuns?.at(-1)?.prompt?.historyChars,
    historyChars,
  );
});
