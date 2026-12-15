import type { AgentRequest, ContextBlock } from '@tsugimori/plugin-sdk';

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { reviewGuidance } from '../src/review.ts';
import { ruleWriteChecks } from '../src/rule-checks.ts';
import {
  adapterId,
  chat,
  fixture,
  inbound,
  until,
} from './fixtures/gateway.ts';

function reviewRecord(request: AgentRequest) {
  const block = request.context.find(({ content }) =>
    content.startsWith('Reviewed task record '),
  );
  return block && { block, text: block.content };
}

function isReview(request: AgentRequest) {
  return reviewRecord(request) !== undefined;
}

type Run = (request: AgentRequest) => Promise<string>;

/** A fake agent that answers ordinary turns and reviews through the given handlers. */
async function reviewFixture(
  t: Parameters<typeof fixture>[0],
  turn: Run,
  review: Run,
) {
  const requests: AgentRequest[] = [];
  const f = await fixture(t, async function* (request) {
    requests.push(request);
    const text = await (isReview(request) ? review : turn)(request);
    yield { type: 'text.final', text };
  });
  /** The agent's reply to a source message. */
  const replyTo = (sourceId: string) => {
    const reply = f.platform.sent.find(
      ({ replyTo, approval }) => replyTo === sourceId && !approval,
    );
    assert.ok(reply, `reply to ${sourceId}`);
    return reply.messageId;
  };
  return { ...f, requests, replyTo };
}

test('/review needs a reply to one of the agent’s replies in this chat', async (t) => {
  const f = await reviewFixture(
    t,
    async () => 'Original reply',
    async () => 'Review',
  );
  await f.platform.emit(inbound('bare', '/review'));
  await f.gateway.idle();
  assert.match(f.platform.sent.at(-1)?.text ?? '', /one of my replies/);

  await f.platform.emit(inbound('question', 'Original question'));
  await f.gateway.idle();
  await f.platform.emit(
    inbound('own-message', '/review why', { replyTo: { id: 'question' } }),
  );
  await f.gateway.idle();
  assert.match(f.platform.sent.at(-1)?.text ?? '', /No task record found/);
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests.filter(isReview).length, 0);
});

test('/review reads the record of the reviewed task without rerunning it and records its own task', async (t) => {
  const f = await reviewFixture(
    t,
    async (request) => {
      await request.tools
        .find(({ name }) => name === 'memory.view')!
        .run({ scope: 'chat' });
      return 'Original reply';
    },
    async () => 'Cause: missing rule',
  );
  const workdir = join(dirname(f.path), 'chats', adapterId, chat.chatId);
  await mkdir(join(workdir, 'rules'), { recursive: true });
  await writeFile(join(workdir, 'rules', 'tone.md'), 'Answer in one line.\n');
  // The record references committed rules by their Git blob.
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', dirname(f.path), ...args]);
  git('init', '-q');
  git('add', 'chats');
  git(
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.test',
    'commit',
    '-qm',
    'Rules',
  );
  await f.platform.emit(inbound('question', 'Original question'));
  await f.gateway.idle();
  const turns = f.requests.length;
  await f.platform.emit(
    inbound('review', '/review it ignored the tone rule', {
      replyTo: { id: f.replyTo('question') },
    }),
  );
  await f.gateway.idle();
  assert.equal(f.requests.length, turns + 1);
  const request = f.requests.at(-1)!;
  assert.equal(request.ephemeral, true);
  assert.equal(request.resumeSessionId, undefined);
  assert.deepEqual(
    request.context.find(({ content }) => content === reviewGuidance),
    {
      scope: 'turn',
      source: 'system',
      trust: 'trusted',
      content: reviewGuidance,
    } satisfies ContextBlock,
  );
  assert.match(reviewGuidance, /rule not applied/);
  const record = reviewRecord(request)!;
  assert.equal(record.block.trust, 'untrusted');
  const parsed = JSON.parse(
    record.text.slice('Reviewed task record '.length),
  ) as {
    context: { text?: string; title: string }[];
    events: { kind: string; tool?: { args: string; name: string } }[];
    reply: string;
    trace: { name: string }[];
  };
  assert.equal(parsed.reply, 'Original reply');
  assert.ok(
    parsed.context.some(({ text }) => text?.includes('Original question')),
  );
  assert.ok(
    parsed.context.some(({ text }) => text?.includes('Answer in one line.')),
  );
  assert.ok(
    parsed.events.some(
      ({ tool }) => tool?.name === 'memory.view' && /chat/.test(tool.args),
    ),
  );
  assert.ok(parsed.trace.some(({ name }) => name === 'agent.run'));
  // The review turn does not replay the original request as a new message.
  assert.deepEqual(
    request.context
      .filter(({ source }) => source === 'message')
      .map(({ content }) => content),
    ['it ignored the tone rule'],
  );
  assert.equal(f.platform.sent.at(-1)?.text, 'Cause: missing rule');
  assert.equal(f.platform.sent.at(-1)?.replyTo, 'review');
  const task = f.store
    .listChatTasks(chat)
    .find(({ sourceMessageId }) => sourceMessageId === 'review');
  assert.ok(task);
  assert.equal(task.status, 'sent');
  const execution = await f.gateway.admin.task(task.id);
  assert.ok(
    execution?.context.some(({ text }) =>
      text?.startsWith('Reviewed task record '),
    ),
  );
});

test('/review proposes chat rule fixes through rules.write and global fixes only through a workspace.edit card', async (t) => {
  const results: unknown[] = [];
  const f = await reviewFixture(
    t,
    async () => 'Original reply',
    async (request) => {
      const note = request.context
        .filter(({ source }) => source === 'message')
        .at(-1)?.content;
      if (note === 'fix globally') {
        const edit = request.tools.find(
          ({ name }) => name === 'workspace.edit',
        )!;
        try {
          results.push(
            await edit.run({
              summary: 'Clarify replies',
              changes: [{ path: 'AGENTS.md', text: 'Answer briefly.\n' }],
            }),
          );
        } catch (error) {
          results.push(error);
        }
      } else
        results.push(
          await request.tools
            .find(({ name }) => name === 'rules.write')!
            .run({ path: 'rules/brief.md', text: 'Answer briefly.\n' }),
        );
      return 'Cause: missing rule';
    },
  );
  const group = { chatKind: 'group' as const };
  const member = { ...group, userId: 'alice' };
  const root = dirname(f.path);
  const rule = join(root, 'chats', adapterId, chat.chatId, 'rules', 'brief.md');
  const cards = () => f.platform.sent.filter(({ approval }) => approval);
  await f.platform.emit(inbound('allow', '/allowlist add', group));
  await f.platform.emit(
    inbound('question', 'Question', { ...group, mentionsBot: true }),
  );
  await f.gateway.idle();
  const reply = f.replyTo('question');

  // A member's proposal follows the rules.write approval flow.
  await f.platform.emit(
    inbound('member-review', '/review', { ...member, replyTo: { id: reply } }),
  );
  await until(t, () => cards().length === 1);
  await f.gateway.idle();
  assert.equal((results.at(-1) as { pending?: boolean }).pending, true);
  assert.match(cards()[0]!.text, /rules\/brief\.md/);
  await assert.rejects(readFile(rule), { code: 'ENOENT' });

  // A member cannot ask for a global change.
  await f.platform.emit(
    inbound('member-global', '/review fix globally', {
      ...member,
      replyTo: { id: reply },
    }),
  );
  await f.gateway.idle();
  assert.match(String(results.at(-1)), /Only the owner/);
  assert.equal(cards().length, 1);

  // The owner's explicit global request opens a workspace.edit card.
  await f.platform.emit(
    inbound('owner-global', '/review fix globally', {
      ...group,
      replyTo: { id: reply },
    }),
  );
  await until(t, () => cards().length === 2);
  await f.gateway.idle();
  assert.equal((results.at(-1) as { pending?: boolean }).pending, true);
  assert.match(cards()[1]!.text, /Clarify replies/);
  await assert.rejects(readFile(join(root, 'AGENTS.md')), { code: 'ENOENT' });

  // The owner's chat rule fix applies directly under the usual rules.
  await f.platform.emit(
    inbound('owner-review', '/review', { ...group, replyTo: { id: reply } }),
  );
  await f.gateway.idle();
  assert.equal(await readFile(rule, 'utf8'), 'Answer briefly.\n');
  assert.equal(cards().length, 2);
});

test('/review keeps another person’s memory out of a review of their task', async (t) => {
  const views: unknown[] = [];
  const records: string[] = [];
  const f = await reviewFixture(
    t,
    async (request) => {
      const text = request.context
        .filter(({ source }) => source === 'message')
        .at(-1)?.content;
      if (text === 'Remember my tea')
        await request.tools
          .find(({ name }) => name === 'memory.save')!
          .run({ scope: 'person', text: 'Bob drinks secret tea' });
      if (text === 'Check my notes')
        await request.tools.find(({ name }) => name === 'memory.view')!.run({});
      return 'Done';
    },
    async (request) => {
      records.push(reviewRecord(request)!.text);
      const view = request.tools.find(({ name }) => name === 'memory.view')!;
      for (const args of [
        { scope: 'person', userId: 'bob' },
        { scope: 'person', list: true },
        { scope: 'chat' },
      ])
        try {
          views.push(await view.run(args));
        } catch (error) {
          views.push(error);
        }
      return 'Review';
    },
  );
  const group = { chatKind: 'group' as const };
  const bob = { ...group, userId: 'bob', mentionsBot: true };
  await f.platform.emit(inbound('allow', '/allowlist add', group));
  await f.platform.emit(inbound('remember', 'Remember my tea', bob));
  await f.gateway.idle();
  await f.platform.emit(inbound('check', 'Check my notes', bob));
  await f.gateway.idle();
  assert.ok(
    f.requests
      .at(-1)
      ?.context.some(({ content }) =>
        content.includes('Bob drinks secret tea'),
      ),
  );
  const reply = f.replyTo('check');

  await f.platform.emit(
    inbound('alice-review', '/review', {
      ...group,
      userId: 'alice',
      replyTo: { id: reply },
    }),
  );
  await f.gateway.idle();
  assert.equal(records.length, 1);
  assert.doesNotMatch(records[0]!, /secret tea/);
  assert.match(records[0]!, /withheld/);
  const [bobView, list, chatView] = views;
  assert.match(String(bobView), /not other people’s memory/);
  assert.match(String(list), /not other people’s memory/);
  assert.deepEqual(chatView, { sections: {} });

  // Bob reviewing his own task reads what that task had.
  await f.platform.emit(
    inbound('bob-review', '/review', { ...bob, replyTo: { id: reply } }),
  );
  await f.gateway.idle();
  assert.equal(records.length, 2);
  assert.match(records[1]!, /secret tea/);
});

test('the review guidance and rule-writing tools share one set of checks, written once in rules.write', async (t) => {
  assert.ok(reviewGuidance.includes(ruleWriteChecks));
  const descriptions = new Map<string, string>();
  const f = await fixture(t, async function* (request) {
    for (const { name, description } of request.tools)
      descriptions.set(name, description);
    yield { type: 'text.final', text: 'Done.' };
  });
  await f.platform.emit(inbound('tools', 'hello'));
  await f.gateway.idle();
  // The checks are written once, in rules.write.
  assert.ok(descriptions.get('rules.write')?.includes(ruleWriteChecks));
  assert.match(
    descriptions.get('workspace.edit') ?? '',
    /Check each rule or skill first as rules\.write describes\./u,
  );
  assert.ok(!descriptions.get('workspace.edit')?.includes(ruleWriteChecks));
});
