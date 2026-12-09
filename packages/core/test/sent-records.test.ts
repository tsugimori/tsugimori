import type {
  ChoiceUpdate,
  EditedText,
  MarkdownEntity,
  OutboundMessage,
  PlatformAdapter,
  SendReceipt,
  SentText,
  TextEntity,
} from '@tsugimori/plugin-sdk';
import type { TraceSpan } from '@tsugimori/storage';

import { renderMarkdown } from '@tsugimori/plugin-sdk';
import { SqliteStore } from '@tsugimori/storage-sqlite';
import { Tracer } from '@tsugimori/trace';
import assert from 'node:assert/strict';
import { type AddressInfo, createServer } from 'node:net';
import { test, type TestContext } from 'node:test';
import { WebSocket } from 'ws';

import type { HookRunner, Logger } from '../src/hooks.ts';

import { redactSent } from '../src/outbound-record.ts';
import { Outbound } from '../src/outbound.ts';
import { runnerProtocol } from '../src/runner-protocol.ts';
import { hashRunnerSecret } from '../src/runners.ts';
import { chat, fixture, inbound, until } from './fixtures/gateway.ts';

/** What an adapter that reports its formatting would send for a message. */
function rendered(
  message: Pick<OutboundMessage, 'entities' | 'format' | 'text'>,
): { entities: (MarkdownEntity | TextEntity)[]; text: string } {
  return message.format === 'markdown'
    ? renderMarkdown(message.text, new Map(), false)
    : { text: message.text, entities: [...(message.entities ?? [])] };
}

/** Makes the fixture platform report the text and formatting it sent. */
function reportFormatting(platform: PlatformAdapter) {
  const send = platform.send.bind(platform);
  platform.send = async (message, options) => {
    const receipt = await send(message, options);
    return {
      ...receipt,
      parts: [{ messageId: receipt.messageId, ...rendered(message) }],
    };
  };
}

function spans(trace: Tracer, name: string) {
  return trace.recent.filter((span) => span.name === name);
}

interface RecordedPart {
  entities: unknown;
  messageId: string;
  text: string;
}

/** The recorded parts, with their runs in text order. */
function parts(span: TraceSpan | undefined) {
  assert.ok(span, 'span recorded');
  return (span.attrs.parts as unknown as RecordedPart[]).map((part) => ({
    ...part,
    entities: Array.isArray(part.entities)
      ? sorted(part.entities as { offset: number }[])
      : part.entities,
  }));
}

function sorted<T extends { offset: number }>(entities: readonly T[]) {
  return [...entities].sort((a, b) => a.offset - b.offset);
}

function unitOutbound(
  t: TestContext,
  {
    redact = (text: string) => text,
    send,
  }: {
    redact?: (text: string) => string;
    send?: PlatformAdapter['send'];
  } = {},
) {
  const store = new SqliteStore(':memory:');
  const trace = new Tracer(store, { ringSize: 50 });
  t.after(async () => {
    await trace.flush();
    store.close();
  });
  const logs: Parameters<Logger>[0][] = [];
  const outbound = new Outbound({
    hooks: { emit: async () => {} } as unknown as HookRunner,
    log: (entry) => logs.push(entry),
    redact,
    store,
    trace,
  });
  const received: OutboundMessage[] = [];
  const edits: EditedText[] = [];
  const adapter: PlatformAdapter = {
    id: 'fake-main',
    kind: 'fake',
    capabilities: { outboundRate: { minIntervalMs: 0 } },
    start: async () => {},
    stop: async () => {},
    send:
      send ??
      (async (message) => {
        received.push(message);
        return {
          messageId: `bot-${received.length}`,
          parts: [
            { messageId: `bot-${received.length}`, ...rendered(message) },
          ],
        };
      }),
    async editMessage(_target, message): Promise<SentText> {
      edits.push(message);
      return rendered(message);
    },
  };
  return { adapter, edits, logs, outbound, received, store, trace };
}

const reply: OutboundMessage = {
  chatId: 'room',
  format: 'markdown',
  text: '**Runner** `box` is ready',
  buttons: [
    { id: 'choice:show', label: 'Show' },
    { id: 'choice:remove', label: 'Remove' },
  ],
};

test('a command reply records its text, each run’s place and kind, and the button labels', async (t) => {
  const { adapter, outbound, received, trace } = unitOutbound(t);
  const receipt = await outbound.send(adapter, reply);
  // The platform gets the message as it was asked to send it.
  assert.deepEqual(received, [reply]);
  const [span] = spans(trace, 'outbound.send');
  assert.equal(span?.status, 'ok');
  assert.equal(span?.attrs.adapterId, 'fake-main');
  assert.equal(span?.attrs.chatId, 'room');
  assert.equal(span?.attrs.messageId, receipt.messageId);
  assert.deepEqual(span?.attrs.buttons, ['Show', 'Remove']);
  assert.deepEqual(parts(span), [
    {
      messageId: 'bot-1',
      text: 'Runner box is ready',
      entities: [
        { type: 'bold', offset: 0, length: 6 },
        { type: 'code', offset: 7, length: 3 },
      ],
    },
  ]);
});

test('an adapter that does not report formatting is recorded as not reported', async (t) => {
  const { adapter, outbound, trace } = unitOutbound(t, {
    send: async () => ({ messageId: 'bot-1' }),
  });
  await outbound.send(adapter, { chatId: 'room', text: 'plain reply' });
  assert.deepEqual(parts(spans(trace, 'outbound.send')[0]), [
    { messageId: 'bot-1', text: 'plain reply', entities: 'not reported' },
  ]);
});

test('a table reply sent as a rich message records its formatting as not reported', async (t) => {
  // Like Telegram's native tables: the part names its message and text but
  // not the formatting of its blocks.
  const { adapter, outbound, trace } = unitOutbound(t, {
    send: async () => ({
      messageId: 'bot-1',
      parts: [{ messageId: 'bot-1', text: 'Item  Cost\nPlan  $400' }],
    }),
  });
  await outbound.send(adapter, {
    chatId: 'room',
    format: 'markdown',
    text: '| Item | Cost |\n| --- | --- |\n| **Plan** | $400 |',
  });
  const [span] = spans(trace, 'outbound.send');
  assert.equal(span?.attrs.messageId, 'bot-1');
  assert.deepEqual(parts(span), [
    {
      messageId: 'bot-1',
      text: 'Item  Cost\nPlan  $400',
      entities: 'not reported',
    },
  ]);
});

test('a gateway edit records the edited text and formatting, and progress edits stay out of it', async (t) => {
  const { adapter, edits, outbound, trace } = unitOutbound(t);
  const target = { chatId: 'room', messageId: 'bot-7' };
  await outbound.edit(
    adapter,
    target,
    'Now **done**',
    AbortSignal.timeout(1_000),
  );
  const [span] = spans(trace, 'outbound.edit');
  assert.equal(span?.attrs.messageId, 'bot-7');
  // A plain text edit is sent as plain text, as before.
  assert.deepEqual(edits, [{ text: 'Now **done**' }]);
  assert.deepEqual(parts(span), [
    { messageId: 'bot-7', text: 'Now **done**', entities: [] },
  ]);
  // A progress message records its own steps.
  await outbound.edit(
    adapter,
    target,
    'Thinking…',
    AbortSignal.timeout(1_000),
    {
      record: false,
    },
  );
  assert.equal(spans(trace, 'outbound.edit').length, 1);
  assert.equal(edits.length, 2);
});

test('secrets are redacted from the recorded text, links and buttons, and the runs move with the text', async (t) => {
  const secret = 'sk-live-0123456789';
  const redact = (text: string) => text.replaceAll(secret, '[redacted]');
  const { adapter, outbound, received, trace } = unitOutbound(t, { redact });
  const message: OutboundMessage = {
    chatId: 'room',
    format: 'markdown',
    text: `Key ${secret} is **set** for \`box\``,
    buttons: [{ id: 'choice:copy', label: `Copy ${secret}` }],
  };
  await outbound.send(adapter, message);
  // The chat still gets the text as written.
  assert.equal(received[0]?.text, message.text);
  const [span] = spans(trace, 'outbound.send');
  assert.equal(JSON.stringify(span?.attrs).includes(secret), false);
  assert.deepEqual(span?.attrs.buttons, ['Copy [redacted]']);
  const [part] = parts(span);
  assert.equal(part?.text, 'Key [redacted] is set for box');
  assert.deepEqual(part?.entities, [
    { type: 'bold', offset: 18, length: 3 },
    { type: 'code', offset: 26, length: 3 },
  ]);
  const text = part!.text;
  assert.equal(text.slice(18, 21), 'set');
  assert.equal(text.slice(26, 29), 'box');

  // A secret across the edge of a run keeps only the redacted text.
  assert.deepEqual(
    redactSent(`ab${secret}`, [{ type: 'bold', offset: 0, length: 5 }], redact),
    { text: 'ab[redacted]', entities: 'redacted' },
  );
  assert.deepEqual(
    redactSent(
      'see docs',
      [
        {
          type: 'text_link',
          offset: 4,
          length: 4,
          url: `https://example.com/?key=${secret}`,
        },
      ],
      redact,
    ),
    {
      text: 'see docs',
      entities: [
        {
          type: 'text_link',
          offset: 4,
          length: 4,
          url: 'https://example.com/?key=[redacted]',
        },
      ],
    },
  );

  // A refused send records the redacted error.
  const failing = unitOutbound(t, {
    redact,
    send: async () => {
      throw new Error(`rejected ${secret}`);
    },
  });
  await assert.rejects(failing.outbound.send(failing.adapter, message));
  const [failed] = spans(failing.trace, 'outbound.send');
  assert.equal(failed?.status, 'error');
  assert.ok(failed?.attrs.error);
  assert.equal(JSON.stringify(failed?.attrs).includes(secret), false);
});

test('a record that cannot be made does not change or stop the send or the edit', async (t) => {
  const { adapter, edits, logs, outbound, received, trace } = unitOutbound(t, {
    redact: () => {
      throw new Error('redactor broke');
    },
  });
  const receipt = await outbound.send(adapter, reply);
  assert.equal(receipt.messageId, 'bot-1');
  assert.deepEqual(received, [reply]);
  await outbound.edit(
    adapter,
    { chatId: 'room', messageId: 'bot-1' },
    'edited',
    AbortSignal.timeout(1_000),
  );
  assert.deepEqual(edits, [{ text: 'edited' }]);
  const [sent] = spans(trace, 'outbound.send');
  assert.equal(sent?.status, 'ok');
  assert.equal(sent?.attrs.parts, undefined);
  assert.equal(spans(trace, 'outbound.edit')[0]?.status, 'ok');
  assert.deepEqual(
    logs.map(({ event }) => event),
    ['outbound.send_record_failed', 'outbound.edit_record_failed'],
  );
});

test('a secret sent privately stays out of the recorded sends', async (t) => {
  const { adapter, outbound, trace } = unitOutbound(t);
  await outbound.sendSecret(adapter, {
    chatId: 'room',
    text: 'Pairing code `123456`',
  });
  assert.deepEqual(spans(trace, 'outbound.send'), []);
  const [secret] = spans(trace, 'outbound.secret');
  assert.deepEqual(secret?.attrs, { adapterId: 'fake-main', chatId: 'room' });
});

test('a menu reply and the edit its button makes are recorded, without changing chat history', async (t) => {
  const f = await fixture(t, async function* () {}, true, {
    listModels: () => ['model-1', 'model-2'],
  });
  reportFormatting(f.platform.platform);
  const updates: ChoiceUpdate[] = [];
  f.platform.platform.updateChoices = async (update) => {
    updates.push(update);
    return rendered(update);
  };
  await f.platform.emit(inbound('model', '/model'));
  const menu = f.platform.sent[0]!;
  const [sent] = spans(f.trace, 'outbound.send');
  assert.deepEqual(sent?.attrs.buttons, ['test', 'default']);
  assert.equal(sent?.attrs.messageId, menu.messageId);
  assert.equal(parts(sent)[0]?.text, rendered(menu).text);
  assert.deepEqual(parts(sent)[0]?.entities, sorted(rendered(menu).entities));

  const button = menu.buttons?.find(({ label }) => label === 'test');
  assert.ok(button);
  await f.platform.emit({
    type: 'callback',
    callbackId: button.id,
    chatId: menu.chatId,
    messageId: menu.messageId,
    queryId: 'query-1',
    userId: 'owner',
  });
  const update = updates[0];
  assert.ok(update);
  const [edit] = spans(f.trace, 'outbound.edit');
  assert.equal(edit?.status, 'ok');
  assert.equal(edit?.attrs.messageId, menu.messageId);
  assert.deepEqual(
    edit?.attrs.buttons,
    update.buttons.map(({ label }) => label),
  );
  const edited = rendered(update);
  assert.deepEqual(parts(edit), [
    {
      messageId: menu.messageId,
      text: edited.text,
      entities: sorted(edited.entities),
    },
  ]);

  // The chat history keeps the sent text only, and the edit is not a message edit.
  const stored = f.store.getMessage(chat, menu.messageId, '');
  assert.equal(stored?.text, rendered(menu).text);
  assert.equal(stored?.revision ?? 0, 0);
  assert.equal(
    JSON.stringify(stored).includes('"entities"'),
    false,
    'formatting stays out of the stored message',
  );
});

test('the runner’s first connection notice records the public key as code', async (t) => {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  const key = 'ssh-ed25519 AAAA tsugimori-runner-box';
  const f = await fixture(t, async function* () {}, true, {
    ingress: { webhookListen: `127.0.0.1:${port}` },
    beforeStart(store) {
      store.saveRunner({
        id: 'box',
        tokenHash: hashRunnerSecret('token-box'),
        pairingDigest: null,
        pairingExpiresAt: null,
        local: false,
        createdByAdapterId: chat.adapterId,
        createdByUserId: 'owner',
        setupChat: chat,
        createdAt: Date.now(),
        pairedAt: Date.now(),
        lastConnectedAt: null,
        lastSeenAt: null,
        sha: null,
        protocol: runnerProtocol,
        capabilities: null,
      });
    },
  });
  reportFormatting(f.platform.platform);
  let socket: WebSocket | undefined;
  t.after(() => socket?.terminate());
  // The gateway registers the runner routes shortly after it starts.
  for (let attempt = 0; !socket; attempt++) {
    const candidate = new WebSocket(`ws://127.0.0.1:${port}/runner`, {
      headers: { authorization: 'Bearer token-box' },
    });
    const opened = await new Promise<boolean>((resolve) => {
      candidate.once('open', () => resolve(true));
      candidate.once('error', () => resolve(false));
      candidate.once('unexpected-response', () => resolve(false));
    });
    if (opened) socket = candidate;
    else {
      candidate.terminate();
      assert.ok(attempt < 200, 'runner could not connect');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  socket.send(
    JSON.stringify({
      type: 'hello',
      protocol: runnerProtocol,
      sha: '4b7e28f0123456789abcdef0123456789abcdef0',
      version: '0.0.0',
      capabilities: {
        agents: [{ kind: 'claude', login: 'ok' }],
        arch: 'x64',
        backend: 'podman',
        backendErrors: [],
        git: { email: 'bot@example.com', name: 'Bot' },
        hostname: 'box',
        maxJobs: 2,
        os: 'linux',
        proxy: { https: false },
        sshPublicKey: key,
        tools: ['gh'],
        loggedInTools: ['gh'],
      },
      jobs: [],
    }),
  );
  await until(t, () =>
    spans(f.trace, 'outbound.send').some((span) =>
      parts(span).some(({ text }) => text.includes(key)),
    ),
  );
  const noticeSpan = spans(f.trace, 'outbound.send').find((span) =>
    parts(span).some(({ text }) => text.includes(key)),
  )!;
  const notice = parts(noticeSpan).find(({ text }) => text.includes(key))!;
  // The record names the platform message the chat shows.
  const shown = f.platform.sent.find(({ text }) =>
    text.includes(key.split(' ')[1]!),
  );
  assert.ok(shown);
  assert.equal(noticeSpan.attrs.messageId, shown.messageId);
  assert.equal(notice.messageId, shown.messageId);
  const entities = notice.entities as SendReceipt['approvalEntities'] & {};
  const start = notice.text.indexOf(key);
  assert.ok(
    entities.some(
      ({ length, offset, type }) =>
        type === 'code' && offset === start && length === key.length,
    ),
    'the public key is recorded as code',
  );
});
