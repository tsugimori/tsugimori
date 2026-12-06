import assert from 'node:assert/strict';
import test from 'node:test';

import { fixture, inbound, until } from './fixtures/gateway.ts';

const secret = 'plain-configured-value-4711';
const failure = () =>
  new Error('request failed', {
    cause: new Error(`upstream rejected key ${secret}`),
  });

function assertFullRedacted(error: string | undefined) {
  assert.ok(error);
  assert.match(error, /^Error: request failed\n\s+at /u);
  assert.match(
    error,
    /\nCaused by: Error: upstream rejected key \[redacted\]/u,
  );
  assert.equal(error.includes(secret), false);
}

test('a failed presence update logs the full error with its cause and configured secrets redacted', async (t) => {
  const f = await fixture(t, async function* () {}, true, {
    credentials: { API_KEY: secret },
    presence: {
      capability: { states: ['online', 'offline'], text: false },
      set: async ({ state }) => {
        if (state === 'online') throw failure();
      },
    },
  });
  await until(t, () =>
    f.logs.some(({ event }) => event === 'platform.presence_failed'),
  );
  assertFullRedacted(
    f.logs.find(({ event }) => event === 'platform.presence_failed')?.error,
  );
});

test('a model list failure is logged in full with configured secrets redacted', async (t) => {
  const f = await fixture(t, async function* () {}, true, {
    credentials: { API_KEY: secret },
    listModels: () => Promise.reject(failure()),
  });
  await f.platform.emit(inbound('model', '/model'));
  const pick = f.platform.sent
    .at(-1)
    ?.buttons?.find(({ label }) => label === 'test');
  assert.ok(pick);
  await f.platform.emit({
    type: 'callback',
    callbackId: pick.id,
    chatId: 'room',
    messageId: f.platform.sent.at(-1)!.messageId,
    queryId: 'query-1',
    userId: 'owner',
  });
  await until(t, () =>
    f.logs.some(({ event }) => event === 'choice.models_unavailable'),
  );
  assertFullRedacted(
    f.logs.find(({ event }) => event === 'choice.models_unavailable')?.error,
  );
});

test('a failed plugin hook logs the full error with configured secrets redacted', async (t) => {
  const f = await fixture(t, async function* () {}, true, {
    credentials: { API_KEY: secret },
    pluginOptions: { failing: {} },
    plugins: [
      {
        name: 'failing',
        hooks: {
          'inbound.received': {
            mode: 'async',
            run: () => Promise.reject(failure()),
          },
        },
      },
    ],
  });
  await f.platform.emit(inbound('hello', '/help'));
  await until(t, () => f.logs.some(({ event }) => event === 'hook.failed'));
  const entry = f.logs.find(({ event }) => event === 'hook.failed');
  assert.equal(entry?.kind, 'failing');
  assertFullRedacted(entry?.error);
});

test('a failed command menu update records the full error with configured secrets redacted', async (t) => {
  const f = await fixture(t, async function* () {}, true, {
    credentials: { API_KEY: secret },
  });
  f.platform.platform.setCommands = () => Promise.reject(failure());
  await f.configure(true, { model: 'second' });
  await until(t, () =>
    f.logs.some(({ event }) => event === 'platform.commands_failed'),
  );
  assertFullRedacted(
    f.logs.find(({ event }) => event === 'platform.commands_failed')?.error,
  );
});

test('a failed setup test turn logs its cause while the chat keeps the short message', async (t) => {
  const f = await fixture(t, async function* () {}, true, {
    plugins: [
      {
        name: 'failing-turn',
        agents: {
          broken: ({ id }) => ({
            id,
            kind: 'broken',
            loop: 'external',
            async *run() {
              throw failure();
            },
          }),
        },
        setupSteps: [
          {
            id: 'verify',
            title: 'Verify the connector',
            run: (ctx) => ctx.testTurn(),
          },
        ],
      },
    ],
  });
  await f.platform.emit(
    inbound('setup', '/setup add agent broken --id demo-broken'),
  );
  await until(t, () => f.logs.some(({ event }) => event === 'setup.failed'));
  const entry = f.logs.find(({ event }) => event === 'setup.failed');
  assert.equal(entry?.level, 'warn');
  assert.equal(entry?.step, 'verify');
  assert.match(entry?.error ?? '', /^Error: The test turn failed\./u);
  assert.match(
    entry?.error ?? '',
    /\nCaused by: Error: request failed\n[\s\S]*\nCaused by: Error: upstream rejected key /u,
  );
  await until(t, () =>
    f.platform.sent.some(({ text }) => text.includes('The test turn failed.')),
  );
  assert.equal(
    f.platform.sent.some(({ text }) => text.includes('Caused by')),
    false,
  );
});
