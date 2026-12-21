import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import { chat, fixture, inbound, until } from './fixtures/gateway.ts';

type Fixture = Awaited<ReturnType<typeof fixture>>;

const configure = (model: string) => ({
  summary: `Use ${model}`,
  changes: [{ path: ['agents', 'test', 'model'], value: model }],
});

/** Runs a call and returns its result, or the message it failed with. */
async function outcome(run: Promise<unknown>) {
  try {
    return await run;
  } catch (error) {
    return (error as Error).message;
  }
}

const cards = (f: Fixture) =>
  f.platform.sent.filter(({ approval }) => approval);

async function decide(
  t: TestContext,
  f: Fixture,
  count: number,
  choice: 'approve' | 'deny',
) {
  await until(t, () => cards(f).length === count);
  const card = cards(f)[count - 1]!;
  await until(
    t,
    () => f.store.findApprovalByPrompt(chat, card.messageId) !== undefined,
  );
  await f.platform.emit({
    type: 'callback',
    chatId: card.chatId,
    callbackId: card.buttons![choice === 'approve' ? 0 : 1]!.id,
    messageId: card.messageId,
    userId: 'owner',
  });
}

const blockedSpans = (f: Fixture, taskId: string) =>
  f.store.taskTrace(taskId).filter(({ name }) => name === 'approval.blocked');

test('a declined system.configure card is reported as declined and held back in the same task until the requester writes again', async (t) => {
  const results: unknown[] = [];
  const supplementReady = Promise.withResolvers<void>();
  const f = await fixture(
    t,
    async function* (request, io) {
      const tool = request.tools.find(
        ({ name }) => name === 'system.configure',
      )!;
      const text = request.context.at(-1)!.content;
      if (text === 'Configure') {
        results.push(await outcome(tool.run(configure('second'))));
        // The same request again, then with other arguments.
        results.push(await outcome(tool.run(configure('second'))));
        results.push(await outcome(tool.run(configure('third'))));
        supplementReady.resolve();
        for await (const supplement of io.supplements!) {
          assert.equal(supplement.text, 'Yes, send it again');
          break;
        }
        results.push(await outcome(tool.run(configure('second'))));
      } else if (text === 'Configure again') {
        results.push(await outcome(tool.run(configure('second'))));
      }
      yield { type: 'text.final', text: 'Done' };
    },
    true,
    { acceptsSupplements: true, approvalWaitMs: 10_000 },
  );

  await f.platform.emit(inbound('configure', 'Configure'));
  await decide(t, f, 1, 'deny');
  await supplementReady.promise;
  assert.equal(cards(f).length, 1);
  assert.match(
    String(results[0]),
    /^Not approved: the approval card for system\.configure was declined/,
  );
  assert.match(String(results[0]), /not an error or a system failure/);
  assert.match(String(results[0]), /they declined it/);
  assert.match(String(results[0]), /A question, a challenge/);
  for (const result of results.slice(1, 3))
    assert.match(
      String(result),
      /^Not sent: the approval card for system\.configure was already declined in this task/,
    );

  const [task] = f.store.listChatTasks(chat);
  assert.ok(task);
  const approval = f.store.listApprovals()[0]!;
  await until(t, () => blockedSpans(f, task.id).length === 2);
  const spans = blockedSpans(f, task.id);
  assert.equal(spans[0]!.attrs.action, 'system.configure');
  assert.equal(spans[0]!.attrs.approvalId, approval.id);
  assert.equal(spans[0]!.attrs.taskId, task.id);
  assert.match(String(spans[0]!.attrs.deniedAt), /^\d{4}-\d\d-\d\dT/);
  // The admin console's task trace shows the same entries.
  assert.equal(
    f.gateway.admin
      .trace(task.id)
      ?.spans.filter(({ name }) => name === 'approval.blocked').length,
    2,
  );

  // The requester's new message in the same task lets it ask again.
  await f.platform.emit(
    inbound('agree', 'Yes, send it again', { replyTo: { id: 'configure' } }),
  );
  await decide(t, f, 2, 'deny');
  await f.gateway.idle();
  assert.match(String(results[3]), /^Not approved: /);

  // A new task asks as usual.
  await f.platform.emit(inbound('configure-again', 'Configure again'));
  await decide(t, f, 3, 'deny');
  await f.gateway.idle();
  assert.equal(cards(f).length, 3);
  assert.match(String(results[4]), /^Not approved: /);
});

test('a declined schedule.create card is reported as declined and a second request in the task sends no card', async (t) => {
  const results: unknown[] = [];
  const f = await fixture(t, async function* (request) {
    if (request.context.at(-1)?.content !== 'Schedule') return;
    const tool = request.tools.find(({ name }) => name === 'schedule.create')!;
    for (const text of ['Reminder', 'Another reminder'])
      results.push(
        await outcome(
          tool.run({
            action: { kind: 'message', text },
            trigger: { kind: 'once', at: Date.now() + 60_000 },
            needsApproval: true,
          }),
        ),
      );
    yield { type: 'text.final', text: 'Done' };
  });
  await f.platform.emit(inbound('schedule', 'Schedule'));
  await decide(t, f, 1, 'deny');
  await f.gateway.idle();
  assert.equal(cards(f).length, 1);
  assert.match(
    String(results[0]),
    /^Not approved: the approval card for schedule\.create was declined/,
  );
  assert.match(
    String(results[1]),
    /^Not sent: the approval card for schedule\.create was already declined/,
  );
  const [task] = f.store.listChatTasks(chat);
  assert.equal(blockedSpans(f, task!.id).length, 1);
  assert.deepEqual(f.store.listSchedules(chat), []);
});

test('an approved card and calls without a card are not held back by a denial', async (t) => {
  const results: unknown[] = [];
  const f = await fixture(
    t,
    async function* (request) {
      if (request.context.at(-1)?.content !== 'Mixed') return;
      const configureTool = request.tools.find(
        ({ name }) => name === 'system.configure',
      )!;
      const scoped = request.tools.find(({ name }) => name === 'scoped_tool')!;
      results.push(await outcome(scoped.run({ id: 'first' })));
      results.push(await outcome(configureTool.run(configure('second'))));
      results.push(await outcome(scoped.run({ id: 'second' })));
      yield { type: 'text.final', text: 'Done' };
    },
    true,
    { approvalWaitMs: 10_000 },
  );
  await f.platform.emit(inbound('mixed', 'Mixed'));
  await decide(t, f, 1, 'approve');
  await decide(t, f, 2, 'deny');
  await decide(t, f, 3, 'approve');
  await f.gateway.idle();
  assert.equal(results[0], 'owner');
  assert.match(String(results[1]), /^Not approved: /);
  // Another action's card is still sent and its approval runs the tool.
  assert.equal(results[2], 'owner');
});
