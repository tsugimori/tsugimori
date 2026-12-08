import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import {
  adapterId,
  chat,
  fixture,
  inbound,
  until,
} from './fixtures/gateway.ts';

test(
  'workspace.configure keeps the session when only the progress setting changes',
  { timeout: 5_000 },
  async (t) => {
    const resumed: (string | undefined)[] = [];
    const f = await fixture(t, async function* (request) {
      resumed.push(request.resumeSessionId);
      const prompt = request.context.at(-1)!.content;
      if (prompt.startsWith('{'))
        await request.tools
          .find(({ name }) => name === 'workspace.configure')!
          .run(JSON.parse(prompt));
      yield { type: 'sessionId', sessionId: 'session' };
      yield { type: 'text.final', text: 'Done' };
    });
    const configure = async (id: string, settings: object) => {
      const cards = f.platform.sent.filter(({ approval }) => approval).length;
      await f.platform.emit(inbound(id, JSON.stringify(settings)));
      await until(
        t,
        () => f.platform.sent.filter(({ approval }) => approval).length > cards,
      );
      const card = f.platform.sent.filter(({ approval }) => approval).at(-1)!;
      await f.platform.emit({
        type: 'callback',
        chatId: card.chatId,
        messageId: card.messageId,
        callbackId: card.buttons![0]!.id,
        userId: 'owner',
      });
      await f.gateway.idle();
    };
    const file = join(
      dirname(f.path),
      'chats',
      adapterId,
      chat.chatId,
      '.config',
      'settings.json',
    );
    const progress = {
      agent: { model: 'second' },
      tasks: { progress: { keep: 'keep' } },
    };
    const session = () => f.store.getSession(chat, 'test')?.sessionId;
    const seed = async (id: string) => {
      await f.platform.emit(inbound(id, id));
      await f.gateway.idle();
      assert.equal(session(), 'session');
    };
    // Changing the model from the agent's `first` starts a fresh session.
    await configure('agent', { agent: { model: 'second' } });
    assert.equal(session(), undefined);
    await seed('seed');
    // A partial update keeps the fields it omits.
    await configure('progress', { tasks: { progress: { keep: 'keep' } } });
    assert.deepEqual(f.store.getWorkspaceSettings(chat), progress);
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), progress);
    assert.equal(session(), 'session');
    await seed('next');
    assert.equal(resumed.at(-1), 'session');
    // Naming the agent the chat already uses keeps the session.
    await configure('same', { agent: { id: 'test', model: 'second' } });
    assert.equal(session(), 'session');
    // null clears a field.
    await configure('clear', {
      agent: { id: null },
      tasks: { progress: { keep: null } },
    });
    assert.deepEqual(f.store.getWorkspaceSettings(chat), {
      agent: { model: 'second' },
    });
    assert.equal(session(), 'session');
    // Back to the agent's own model: a fresh session again.
    await configure('model', { agent: { model: null } });
    assert.deepEqual(f.store.getWorkspaceSettings(chat), {});
    assert.equal(session(), undefined);
  },
);

test(
  'kept progress appends lines, skips repeats, continues in a new message and stays',
  { timeout: 5_000 },
  async (t) => {
    const rolled = Promise.withResolvers<void>();
    const calls: [string, string | undefined][] = [];
    const f = await fixture(
      t,
      async function* (request) {
        const progress = request.tools.find(
          ({ name }) => name === 'send.progress',
        )!;
        for (const text of ['Starting', 'Starting', 'Reading', 'Finishing'])
          assert.deepEqual(await progress.run({ text }), { queued: true });
        await rolled.promise;
        yield { type: 'text.final', text: 'Answer' };
      },
      true,
      { tasks: { progress: { keep: 'keep' } } },
    );
    const { platform } = f.platform;
    platform.capabilities.maxTextLength = 20;
    platform.capabilities.outboundRate = {
      minIntervalMs: 0,
      editIntervalMs: 20,
    };
    const send = platform.send.bind(platform);
    platform.send = (message, options) => {
      calls.push(['send', message.text]);
      if (message.text === 'Finishing') rolled.resolve();
      return send(message, options);
    };
    platform.editMessage = async (_target, { text }) => {
      calls.push(['edit', text]);
    };
    platform.deleteMessage = async ({ messageId }) => {
      calls.push(['delete', messageId]);
    };
    await f.platform.emit(inbound('source', 'Question'));
    await f.gateway.idle();
    assert.deepEqual(calls, [
      ['send', 'Starting'],
      ['edit', 'Starting\nReading'],
      ['send', 'Finishing'],
      ['send', 'Answer'],
    ]);
    const task = f.store.listChatTasks(chat)[0]!;
    const record = await f.gateway.admin.task(task.id);
    assert.deepEqual(
      record?.events
        .filter(({ kind }) => kind === 'progress')
        .map(({ data }) => data),
      [
        { messageId: 'bot-1', text: 'Starting' },
        { messageId: 'bot-1', text: 'Reading' },
        { messageId: 'bot-2', text: 'Finishing' },
      ],
    );
  },
);

test(
  'a chat setting overrides the global progress mode',
  { timeout: 5_000 },
  async (t) => {
    const calls: string[] = [];
    const f = await fixture(
      t,
      async function* (request) {
        await request.tools
          .find(({ name }) => name === 'send.progress')!
          .run({ text: 'Working' });
        await new Promise((resolve) => setTimeout(resolve, 20));
        yield { type: 'text.final', text: 'Answer' };
      },
      true,
      {
        beforeStart: (store) =>
          store.setWorkspaceSettings(chat, {
            tasks: { progress: { keep: 'delete' } },
          }),
        tasks: { progress: { keep: 'keep' } },
      },
    );
    const { platform } = f.platform;
    platform.editMessage = async () => {};
    platform.deleteMessage = async ({ messageId }) => {
      calls.push(messageId);
    };
    await f.platform.emit(inbound('source', 'Question'));
    await f.gateway.idle();
    assert.deepEqual(calls, ['bot-1']);
  },
);
