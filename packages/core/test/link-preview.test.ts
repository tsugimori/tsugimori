import type { ScheduleAction, ScheduleRecord } from '@tsugimori/storage';

import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import { chat, fixture, inbound, until } from './fixtures/gateway.ts';

function schedule(id: string, action: ScheduleAction): ScheduleRecord {
  const at = Date.now() + 10;
  return {
    ...chat,
    id,
    action,
    address: { chatId: chat.chatId },
    target: { chatId: chat.chatId },
    trigger: { kind: 'once', at },
    nextDueAt: at,
    status: 'active',
    timezone: 'UTC',
    missed: 'latest',
    createdBy: 'owner',
    deliveryApprovedBy: 'owner',
    mentions: [],
  };
}

/** A gateway whose agent sends one send.message and then a final reply, both with a link. */
async function linkFixture(t: TestContext, linkPreview?: boolean) {
  const f = await fixture(t, async function* (request) {
    await request.tools
      .find(({ name }) => name === 'send.message')!
      .run({
        text: 'First https://example.com/a',
        ...(linkPreview !== undefined && { linkPreview }),
      });
    yield { type: 'text.final', text: 'Final https://example.com/b' };
  });
  // Schedules run only in a known, allowed chat.
  await f.platform.emit(
    inbound('allow', '/allowlist add', { chatKind: 'group' }),
  );
  await f.gateway.idle();
  f.platform.sent.length = 0;
  return f;
}

const sentWith = (f: Awaited<ReturnType<typeof linkFixture>>, prefix: string) =>
  f.platform.sent.find(({ text }) => text.startsWith(prefix));

test('send.message passes linkPreview false to the adapter and leaves it out when omitted', async (t) => {
  const off = await linkFixture(t, false);
  await off.platform.emit(
    inbound('off', 'Go', { chatKind: 'group', mentionsBot: true }),
  );
  await off.gateway.idle();
  assert.equal(sentWith(off, 'First')?.linkPreview, false);
  // The turn's own reply keeps the default.
  assert.equal('linkPreview' in sentWith(off, 'Final')!, false);

  const plain = await linkFixture(t);
  await plain.platform.emit(
    inbound('plain', 'Go', { chatKind: 'group', mentionsBot: true }),
  );
  await plain.gateway.idle();
  assert.equal('linkPreview' in sentWith(plain, 'First')!, false);
  assert.equal('linkPreview' in sentWith(plain, 'Final')!, false);
});

test('a message schedule with linkPreview false sends without previews', async (t) => {
  const f = await linkFixture(t);
  assert.ok(
    f.store.createSchedule(
      schedule('message-off', {
        kind: 'message',
        text: 'Rate https://example.com/rate',
        linkPreview: false,
      }),
      Infinity,
    ),
  );
  await until(t, () => f.platform.sent.length === 1);
  assert.equal(f.platform.sent[0]?.linkPreview, false);
  assert.equal(f.platform.sent[0]?.text, 'Rate https://example.com/rate');
});

test('an agent schedule applies linkPreview false to its final reply and send.message', async (t) => {
  const f = await linkFixture(t);
  assert.ok(
    f.store.createSchedule(
      schedule('agent-off', {
        kind: 'agent',
        prompt: 'Report the rate',
        linkPreview: false,
      }),
      Infinity,
    ),
  );
  await until(t, () => f.platform.sent.length === 2);
  assert.equal(sentWith(f, 'First')?.linkPreview, false);
  assert.equal(sentWith(f, 'Final')?.linkPreview, false);
});

test('schedules without linkPreview send exactly as before', async (t) => {
  const f = await linkFixture(t);
  assert.ok(
    f.store.createSchedule(
      schedule('message-plain', {
        kind: 'message',
        text: 'Rate https://example.com/rate',
      }),
      Infinity,
    ),
  );
  assert.ok(
    f.store.createSchedule(
      schedule('agent-plain', { kind: 'agent', prompt: 'Report the rate' }),
      Infinity,
    ),
  );
  await until(t, () => f.platform.sent.length === 3);
  for (const message of f.platform.sent)
    assert.equal('linkPreview' in message, false, message.text);
});
