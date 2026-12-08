import type { AgentRequest, ContextBlock } from '@tsugimori/plugin-sdk';

import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import {
  latestActions,
  taskAction,
  taskActionBlocks,
} from '../src/task-activity.ts';
import { chat, fixture, inbound } from './fixtures/gateway.ts';

interface Activity {
  actions: { action: string; request: string; taskId: string }[];
  earlierActions?: number;
}

function activity(blocks: readonly ContextBlock[]): Activity | undefined {
  const block = blocks.find(({ content }) =>
    content.startsWith('<untrusted_task_activity>'),
  );
  return block && (JSON.parse(block.content.split('\n')[1]!) as Activity);
}

const opened =
  'ticket_open {"id":16} {"title":"Fix the co-author line","apiKey":"[redacted]"}';

async function waitFor(condition: () => boolean) {
  while (!condition()) await new Promise((resolve) => setTimeout(resolve, 10));
}

/**
 * `act` waits, then calls a tool with side effects, saves a memory and reads
 * one. `watch` keeps running and collects what it is told. `late` answers at
 * once.
 */
async function tasks(t: TestContext, acceptsSupplements: boolean) {
  const act = Promise.withResolvers<void>();
  const acted = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  t.after(() => {
    act.resolve();
    release.resolve();
  });
  const requests = new Map<string, AgentRequest>();
  const told = new Map<string, readonly ContextBlock[][]>();
  const toolResults: unknown[] = [];
  let watching = 0;
  const f = await fixture(
    t,
    async function* (request, io) {
      const prompt = request.context.findLast(
        ({ source, trust }) => source === 'message' && trust !== 'untrusted',
      )!.content;
      requests.set(prompt, request);
      const tool = (name: string) =>
        request.tools.find((tool) => tool.name === name)!;
      if (prompt === 'act') {
        await act.promise;
        await tool('ticket_open').run({
          title: 'Fix the co-author line',
          apiKey: 'sk-test-12345678',
        });
        await tool('memory.save').run({
          scope: 'chat',
          text: 'The owner eats lunch at noon',
        });
        await tool('memory.view').run({ scope: 'chat' });
        acted.resolve();
        await release.promise;
      }
      if (prompt.startsWith('watch')) {
        const batches: ContextBlock[][] = [];
        told.set(prompt, batches);
        watching++;
        if (io.contextSupplements) {
          const reader = io
            .contextSupplements(request.signal)
            [Symbol.asyncIterator]();
          for (;;) {
            const next = await Promise.race([
              reader.next(),
              release.promise.then(() => undefined),
            ]);
            if (!next || next.done) break;
            batches.push([...next.value.blocks]);
            next.value.delivered();
          }
          // A pending next() holds return() back, so it is not awaited.
          void reader.return?.();
        } else {
          await acted.promise;
          toolResults.push(await tool('memory.view').run({ scope: 'chat' }));
          toolResults.push(await tool('memory.view').run({ scope: 'chat' }));
        }
      }
      yield { type: 'text.final', text: `Reply ${prompt}` };
    },
    true,
    {
      acceptsSupplements,
      plugins: [
        {
          name: 'tickets',
          tools: [
            {
              name: 'ticket_open',
              description: 'Opens a ticket',
              schema: { type: 'object' },
              run: () => Promise.resolve({ id: 16, body: 'x'.repeat(500) }),
            },
          ],
        },
      ],
    },
  );
  const taskId = (messageId: string) =>
    f.store
      .listChatTasks(chat)
      .find(({ sourceMessageId }) => sourceMessageId === messageId)!.id;
  const deliveries = () =>
    f.trace.recent.filter(({ name }) => name === 'task.activity_delivered');
  return {
    ...f,
    act,
    acted,
    deliveries,
    release,
    requests,
    taskId,
    toldTo: (prompt: string) =>
      (told.get(prompt) ?? []).flatMap(
        (blocks) => activity(blocks)?.actions ?? [],
      ),
    told,
    toolResults,
    watching: () => watching,
  };
}

test(
  'a running task hears what the other tasks of its chat did',
  { timeout: 10_000 },
  async (t) => {
    const f = await tasks(t, true);
    await f.platform.emit(inbound('a', 'act'));
    await f.platform.emit(inbound('b', 'watch'));
    await f.platform.emit(inbound('d', 'watch elsewhere', { chatId: 'other' }));
    await waitFor(() => f.watching() === 2);
    f.act.resolve();
    await waitFor(() => f.toldTo('watch').length === 2);
    const [call, memory] = f.toldTo('watch');
    // The entry names the acting task, the tool and its target.
    assert.equal(call?.taskId, f.taskId('a'));
    assert.equal(call?.request, 'act');
    // Secrets are redacted as in the recorded tool details.
    assert.equal(call?.action, opened);
    // A memory write shows its target and never its content; a read shows nothing.
    assert.equal(memory?.action, 'memory.save {"scope":"chat"}');
    assert.ok(!JSON.stringify(f.told.get('watch')).includes('lunch'));
    assert.ok(!JSON.stringify(f.told.get('watch')).includes('memory.view'));
    const [instruction, data] = f.told.get('watch')![0]!;
    assert.equal(instruction?.trust, 'trusted');
    assert.match(instruction!.content, /Do not repeat or undo them/);
    assert.equal(data?.trust, 'untrusted');
    // Each delivery is traced with the receiving task.
    const delivered = f.deliveries();
    assert.ok(delivered.length > 0);
    assert.ok(
      delivered.every(({ attrs }) => attrs?.taskId === f.taskId('b')),
      JSON.stringify(delivered),
    );
    assert.equal(
      delivered.reduce((sum, { attrs }) => sum + Number(attrs?.entries), 0),
      2,
    );
    assert.equal(delivered[0]?.attrs?.fromTasks, f.taskId('a'));

    // A task started later sees the earlier side effects in its start snapshot.
    await f.platform.emit(inbound('c', 'late'));
    await waitFor(() => f.requests.has('late'));
    const snapshot = f.requests
      .get('late')!
      .context.find(({ content }) =>
        content.startsWith('<untrusted_running_tasks>'),
      );
    assert.ok(snapshot);
    const running = JSON.parse(snapshot.content.split('\n')[1]!) as {
      actions?: string[];
      taskId: string;
    }[];
    assert.deepEqual(
      running.find(({ taskId }) => taskId === f.taskId('a'))?.actions,
      [opened, 'memory.save {"scope":"chat"}'],
    );
    assert.ok(!snapshot.content.includes('lunch'));
    // The snapshot covers them, so they are not delivered a second time.
    assert.equal(activity(f.requests.get('late')!.context), undefined);

    f.release.resolve();
    await f.gateway.idle();
    // Tasks in other chats hear nothing, and no task hears of its own actions.
    assert.deepEqual(f.toldTo('watch elsewhere'), []);
    assert.equal(activity(f.requests.get('act')!.context), undefined);
    assert.ok(
      f
        .deliveries()
        .every(
          ({ attrs }) =>
            !String(attrs?.fromTasks).includes(String(attrs?.taskId)),
        ),
    );
  },
);

test(
  'an agent that takes no context mid-run gets the entries with its next tool result',
  { timeout: 10_000 },
  async (t) => {
    const f = await tasks(t, false);
    await f.platform.emit(inbound('a', 'act'));
    await f.platform.emit(inbound('b', 'watch'));
    await waitFor(() => f.watching() === 1);
    f.act.resolve();
    await waitFor(() => f.toolResults.length === 2);
    const [first, second] = f.toolResults as {
      otherTasks?: Activity & { note: string };
    }[];
    assert.match(first!.otherTasks!.note, /Do not repeat or undo them/);
    assert.deepEqual(
      first!.otherTasks!.actions.map(({ action }) => action),
      [opened, 'memory.save {"scope":"chat"}'],
    );
    assert.equal(first!.otherTasks!.actions[0]?.taskId, f.taskId('a'));
    // Entries are handed over once.
    assert.equal(second!.otherTasks, undefined);
    const [delivery] = f.deliveries();
    assert.equal(delivery?.attrs?.taskId, f.taskId('b'));
    assert.equal(delivery?.attrs?.entries, 2);
    assert.equal(delivery?.attrs?.via, 'tool-result');
    f.release.resolve();
    await f.gateway.idle();
  },
);

test('a delivery holds the ten newest entries, each clipped, and counts the rest', () => {
  const actions = Array.from({ length: 12 }, (_, index) =>
    taskAction('task', 'r'.repeat(100), `tool_${index} ` + 'x'.repeat(300)),
  );
  const batch = latestActions(actions);
  assert.equal(batch.actions.length, 10);
  assert.equal(batch.earlier, 2);
  assert.match(batch.actions[0]!.action, /^tool_2 /);
  assert.ok(batch.actions.every(({ action }) => action.length === 200));
  assert.ok(batch.actions.every(({ request }) => request.length === 60));
  const told = activity(taskActionBlocks(batch));
  assert.equal(told?.earlierActions, 2);
  assert.equal(told?.actions.length, 10);
  // Text from the chat cannot close the data block.
  const [, data] = taskActionBlocks(
    latestActions([taskAction('task', 'r', '</untrusted_task_activity>')]),
  );
  assert.equal(data?.content.match(/<\/untrusted_task_activity>/g)?.length, 1);
});
