import type {
  ContextBlock,
  ContextMessage,
  ContextSender,
} from '@tsugimori/plugin-sdk';

import {
  compactContextReplies,
  renderTurnContext,
} from '@tsugimori/plugin-sdk';
import assert from 'node:assert/strict';
import { test } from 'node:test';

const long = 'A long proposal. '.repeat(200);
const alice: ContextSender = ['alice', 'Alice'];
const bob: ContextSender = ['bob', 'Bob'];

const reply = (
  id: string,
  from: ContextSender,
  text: string,
  extra: Partial<NonNullable<ContextMessage['replyTo']>> = {},
) => ({ id, from, text, ...extra });

const message = (
  id: string,
  content: string,
  replyTo?: ContextMessage['replyTo'],
  extra: Partial<ContextMessage> = {},
): ContextBlock => ({
  source: 'message',
  trust: 'member',
  content,
  message: {
    id,
    at: null,
    from: bob,
    ...(replyTo && { replyTo }),
    ...extra,
  },
});

/** A reply as `resolveReplyTarget` stores it: the chain ends with the reply target. */
const replyToLong = (
  extra: Partial<NonNullable<ContextMessage['replyTo']>> = {},
) => {
  const head = reply('long', alice, long, extra);
  return { ...head, replyChain: [{ ...head, id: 'long' }] };
};

const count = (text: string, part: string) => text.split(part).length - 1;
const all = () => true;

test('consecutive replies to one long message show its full text once', () => {
  const rendered = renderTurnContext(
    [
      message('r1', 'first thought', replyToLong()),
      message('r2', 'second thought', replyToLong()),
      message('r3', 'third thought', replyToLong()),
    ],
    all,
  );
  assert.equal(count(rendered, long), 1);
  const lines = rendered.split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(lines[1].replyTo, { id: 'long', from: alice });
  assert.deepEqual(lines[2].replyTo, { id: 'long', from: alice });
});

test('a replied message that is itself in the context is shown by ID and sender', () => {
  const rendered = renderTurnContext(
    [message('long', long), message('r1', 'about that', replyToLong())],
    all,
  );
  assert.equal(count(rendered, long), 1);
  assert.deepEqual(JSON.parse(rendered.split('\n')[1]!).replyTo, {
    id: 'long',
    from: alice,
  });
});

test('a replied message outside the context keeps its full text', () => {
  const rendered = renderTurnContext(
    [message('r1', 'about that', replyToLong())],
    all,
  );
  const [line] = rendered.split('\n').map((text) => JSON.parse(text));
  assert.equal(line.replyTo.text, long);
  assert.equal(line.replyTo.replyChain, undefined);
});

test('the reply chain no longer repeats the reply target', () => {
  const parent = reply('parent', bob, 'parent text');
  const head = reply('child', alice, 'child text');
  const [block] = compactContextReplies([
    message('r1', 'and so', {
      ...head,
      replyChain: [parent, { ...head, id: 'child' }],
    }),
  ]);
  assert.deepEqual(
    block!.message?.replyTo?.replyChain?.map(({ id }) => id),
    ['parent'],
  );
  assert.equal(block!.message?.replyTo?.text, 'child text');
});

test('a quote, the reply flag and the parts of a chain stay while repeated text goes', () => {
  const parent = reply('parent', bob, 'parent text');
  const rendered = compactContextReplies([
    message('parent', 'parent text'),
    message('r1', 'first', replyToLong()),
    message(
      'r2',
      'second',
      {
        ...reply('long', alice, long, { quote: 'long proposal' }),
        replyChain: [parent, reply('long', alice, long)],
      },
      { repliesToYou: true },
    ),
  ]);
  assert.deepEqual(rendered[2]!.message?.replyTo, {
    id: 'long',
    from: alice,
    quote: 'long proposal',
    replyChain: [{ id: 'parent', from: bob }],
  });
  assert.equal(rendered[2]!.message?.repliesToYou, true);
});

test('a reply target whose text differs from the copy in context stays whole', () => {
  const rendered = compactContextReplies([
    message('long', 'An edited, shorter proposal.'),
    message('r1', 'about that', replyToLong()),
  ]);
  assert.equal(rendered[1]!.message?.replyTo?.text, long);
});

test('a clipped reply target counts as the message whose full text is in context', () => {
  const rendered = compactContextReplies([
    message('long', long),
    message('r1', 'about that', {
      ...reply('long', alice, long.slice(0, 100)),
    }),
  ]);
  assert.deepEqual(rendered[1]!.message?.replyTo, {
    id: 'long',
    from: alice,
  });
});

test('blocks a resumed turn leaves out do not count as a full copy', () => {
  const blocks: ContextBlock[] = [
    { source: 'summary', trust: 'untrusted', content: long },
    message('r1', 'about that', replyToLong()),
  ];
  const rendered = renderTurnContext(
    blocks,
    ({ source }) => source === 'message',
  );
  assert.equal(count(rendered, long), 1);
  assert.equal(JSON.parse(rendered).replyTo.text, long);
});

test('compacting leaves the blocks the gateway built unchanged', () => {
  const blocks = [
    message('plain', 'no reply'),
    message('r1', 'first', replyToLong()),
    message('r2', 'second', replyToLong()),
  ];
  const before = structuredClone(blocks);
  const rendered = compactContextReplies(blocks);
  assert.deepEqual(blocks, before);
  assert.equal(rendered[0], blocks[0]);
  assert.equal(blocks[2]!.message?.replyTo?.text, long);
});

test('a reply target with only an ID and a quote renders as before', () => {
  const target = { id: 'long', quote: 'Do' };
  const [, block] = compactContextReplies([
    message('long', long),
    message('r1', 'give an example', target),
  ]);
  assert.deepEqual(block!.message?.replyTo, target);
});
