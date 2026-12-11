import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import { TelegramAdapter } from '../src/index.ts';

const me = { id: 42, username: 'ExampleBot', first_name: 'Example Bot' };

function ok(result: unknown) {
  return Response.json({ ok: true, result });
}

function longPoll(init?: RequestInit): Promise<Response> {
  const signal = init?.signal;
  return new Promise((_, reject) => {
    if (signal?.aborted) reject(signal.reason);
    else
      signal?.addEventListener('abort', () => reject(signal.reason), {
        once: true,
      });
  });
}

/** A Telegram adapter whose Bot API calls the test answers. */
async function telegram(
  t: TestContext,
  answer: (method: string, body: Record<string, unknown>) => Response,
) {
  const calls: { body: Record<string, unknown>; method: string }[] = [];
  const adapter = new TelegramAdapter(
    {
      async fetch(input, init) {
        const method = String(input).split('/').at(-1)!;
        if (method === 'getMe') return ok(me);
        if (method === 'getUpdates') return longPoll(init);
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        calls.push({ method, body });
        return answer(method, body);
      },
    },
    'tg',
    '1:fake',
  );
  t.after(() => adapter.stop());
  await adapter.start({ emit: () => Promise.resolve() });
  return { adapter, calls };
}

const rejectedEntities = () =>
  Response.json(
    {
      ok: false,
      error_code: 400,
      description: "Bad Request: can't parse entities",
    },
    { status: 400 },
  );

test('a sent part reports the text and entities Telegram received, and the request is unchanged', async (t) => {
  const { adapter, calls } = await telegram(t, () => ok({ message_id: 70 }));
  const receipt = await adapter.send({
    chatId: '-1001',
    format: 'markdown',
    text: '**Runner** `box` is [ready](https://example.com/r)',
    buttons: [{ id: 'choice:show', label: 'Show' }],
  });
  assert.deepEqual(calls, [
    {
      method: 'sendMessage',
      body: {
        chat_id: '-1001',
        text: 'Runner box is ready',
        entities: [
          { type: 'bold', offset: 0, length: 6 },
          { type: 'code', offset: 7, length: 3 },
          {
            type: 'text_link',
            offset: 14,
            length: 5,
            url: 'https://example.com/r',
          },
        ],
        reply_markup: {
          inline_keyboard: [[{ text: 'Show', callback_data: 'choice:show' }]],
        },
      },
    },
  ]);
  assert.deepEqual(receipt.parts?.[0]?.text, calls[0]?.body.text);
  assert.deepEqual(receipt.parts?.[0]?.entities, calls[0]?.body.entities);
});

test('a send that Telegram took without its entities reports no formatting', async (t) => {
  const { adapter, calls } = await telegram(t, (_method, body) =>
    body.entities ? rejectedEntities() : ok({ message_id: 71 }),
  );
  const receipt = await adapter.send({
    chatId: '-1001',
    format: 'markdown',
    text: '**Runner** ready',
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[1]?.body.entities, undefined);
  assert.equal(receipt.parts?.[0]?.text, 'Runner ready');
  assert.deepEqual(receipt.parts?.[0]?.entities, []);
});

test('edits resolve to the text and entities Telegram received', async (t) => {
  let unchanged = false;
  const { adapter, calls } = await telegram(t, () =>
    unchanged
      ? Response.json(
          {
            ok: false,
            error_code: 400,
            description: 'Bad Request: message is not modified',
          },
          { status: 400 },
        )
      : ok(true),
  );
  const target = { chatId: '-1001', messageId: '50' };
  const signal = AbortSignal.timeout(1_000);
  const edited = await adapter.editMessage(
    target,
    { format: 'markdown', text: 'job `b9b707ac` · **done**' },
    signal,
  );
  assert.deepEqual(edited, {
    text: calls[0]?.body.text,
    entities: calls[0]?.body.entities,
  });
  assert.deepEqual(edited?.entities, [
    { type: 'code', offset: 4, length: 8 },
    { type: 'bold', offset: 15, length: 4 },
  ]);

  const update = {
    ...target,
    format: 'markdown' as const,
    text: '**Pick** a model for `test`',
    buttons: [{ id: 'choice:one', label: 'One' }],
  };
  const menu = await adapter.updateChoices(update);
  assert.deepEqual(menu, {
    text: calls[1]?.body.text,
    entities: calls[1]?.body.entities,
  });
  // A menu that already shows the text still reports it.
  unchanged = true;
  assert.deepEqual(await adapter.updateChoices(update), menu);

  unchanged = false;
  const decision = await adapter.respondToApproval({
    ...target,
    decisionText: 'Model set to model-2.',
    notice: '',
    prompt: 'Pick a model',
  });
  assert.equal(calls.at(-1)?.method, 'editMessageText');
  assert.deepEqual(decision, {
    shown: { text: 'Pick a model\n\nModel set to model-2.', entities: [] },
  });
  // Feedback that only answers the tap edits nothing.
  assert.equal(
    await adapter.respondToApproval({ ...target, notice: 'Saved' }),
    undefined,
  );
});
