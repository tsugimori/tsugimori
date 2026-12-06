import assert from 'node:assert/strict';
import { test } from 'node:test';

import { chat, fixture, inbound } from './fixtures/gateway.ts';

const secret = 'fixture-credential-value';

test('a failed task logs and traces the full redacted error with its cause', async (t) => {
  const f = await fixture(
    t,
    async function* () {
      throw new Error('Agent crashed', {
        cause: new Error(`upstream rejected ${secret}`),
      });
    },
    true,
    { credentials: { apiKey: secret } },
  );
  await f.platform.emit(inbound('fails', 'Fail please'));
  await f.gateway.idle();
  const task = f.store.listChatTasks(chat)[0]!;
  const logged = f.logs.find(({ event }) => event === 'task.failed');
  assert.equal(logged?.taskId, task.id);
  assert.match(logged.error ?? '', /^Error: Agent crashed\n\s+at /u);
  assert.match(
    logged.error ?? '',
    /Caused by: Error: upstream rejected \[redacted\]/u,
  );
  const span = f.trace.recent.find(({ name }) => name === 'task.failed');
  assert.equal(span?.attrs.detail, logged.error);
  assert.equal(span?.attrs.error, 'Error: Agent crashed');
  assert.equal(
    f.store.getTaskExecution(task.id)?.outcome.error?.detail,
    logged.error,
  );
  assert.ok(!JSON.stringify(f.logs).includes(secret));
});

test('a failed tool call records the full redacted error with its cause', async (t) => {
  const f = await fixture(
    t,
    async function* ({ tools }) {
      const failing = tools.find(({ name }) => name === 'fixture.fail')!;
      await assert.rejects(failing.run({}), /Lookup failed/u);
      yield { type: 'text.final', text: 'Done.' };
    },
    true,
    {
      credentials: { apiKey: secret },
      plugins: [
        {
          name: 'failing',
          tools: [
            {
              name: 'fixture.fail',
              description: 'Fails with a cause',
              schema: { type: 'object' },
              run: () => {
                throw new Error('Lookup failed', {
                  cause: new Error(`backend refused ${secret}`),
                });
              },
            },
          ],
        },
      ],
    },
  );
  await f.platform.emit(inbound('tool', 'Use the tool'));
  await f.gateway.idle();
  const task = f.store.listChatTasks(chat)[0]!;
  const call = f.store
    .taskToolCalls([task.id])
    .find(({ name }) => name === 'fixture.fail');
  assert.equal(call?.status, 'error');
  const result = JSON.parse(call.result!) as {
    cause: { message: string; stack: string };
    message: string;
    stack: string;
  };
  assert.equal(result.message, 'Lookup failed');
  assert.match(result.stack, /^Error: Lookup failed\n\s+at /u);
  assert.equal(result.cause.message, 'backend refused [redacted]');
  assert.match(result.cause.stack, /\n\s+at /u);
  assert.ok(!call.result!.includes(secret));
});

test('a progress message that cannot be deleted logs the full redacted error', async (t) => {
  const f = await fixture(
    t,
    async function* ({ tools }) {
      const progress = tools.find(({ name }) => name === 'send.progress')!;
      await progress.run({ text: 'Working' });
      yield { type: 'text.final', text: 'Answer' };
    },
    true,
    { credentials: { apiKey: secret } },
  );
  const { platform } = f.platform;
  platform.editMessage = async () => {};
  platform.deleteMessage = async () => {
    throw new Error('Delete rejected', {
      cause: new Error(`platform said ${secret}`),
    });
  };
  await f.platform.emit(inbound('source', 'Question'));
  await f.gateway.idle();
  const failure = f.logs.find(
    ({ event }) => event === 'outbound.progress_delete_failed',
  );
  assert.ok(failure?.taskId);
  assert.match(failure.error ?? '', /^Error: Delete rejected\n\s+at /u);
  assert.match(
    failure.error ?? '',
    /Caused by: Error: platform said \[redacted\]/u,
  );
  assert.ok(!JSON.stringify(f.logs).includes(secret));
});
