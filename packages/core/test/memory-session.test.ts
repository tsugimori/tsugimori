import type { AgentRequest } from '@tsugimori/plugin-sdk';

import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { adapterId, chat, fixture, inbound } from './fixtures/gateway.ts';

const at = Date.UTC(2026, 11, 2);

/** The memory notes blocks a request carries. */
const notes = (request: AgentRequest) =>
  request.context
    .filter(({ source }) => source === 'external')
    .map(({ content }) => content)
    .filter(
      (content) =>
        content.startsWith('Global notes ') ||
        content.startsWith('Chat memory '),
    );

test('an added memory keeps the session and a continued turn sends only changed memory', async (t) => {
  const requests: AgentRequest[] = [];
  let sessions = 0;
  const f = await fixture(t, async function* (request) {
    requests.push(request);
    if (!request.resumeSessionId)
      yield { type: 'sessionId', sessionId: `native-${++sessions}` };
    const { message } =
      request.context.findLast(({ message }) => message !== undefined) ?? {};
    const call = (name: string, args: unknown) =>
      request.tools
        .find((tool) => tool.name === `memory.${name}`)!
        .run(args, {
          chat,
          principal: { adapterId, userId: 'owner' },
          taskId: 'mock',
          signal: t.signal,
        });
    if (message?.id === 'save')
      await call('save', { scope: 'person', text: 'Likes tea' });
    if (message?.id === 'save-chat')
      await call('save', { scope: 'chat', text: 'Meets on Fridays' });
    if (message?.id === 'compact')
      yield {
        type: 'compaction',
        trigger: 'native',
        status: 'ok',
        tokensBefore: 10,
        tokensAfter: 5,
        durationMs: 1,
      };
    yield { type: 'text.final', text: 'reply' };
  });
  const say = async (id: string) => {
    await f.platform.emit(inbound(id, id, { at }));
    await f.gateway.idle();
    return requests.at(-1)!;
  };

  assert.deepEqual(notes(await say('first')), []);
  assert.equal((await say('save')).resumeSessionId, 'native-1');
  const stored = f.store.getSession(chat, 'test');
  assert.equal(stored?.sessionId, 'native-1');

  // The new version arrives in the same session.
  const afterSave = await say('after-save');
  assert.equal(afterSave.resumeSessionId, 'native-1');
  assert.equal(notes(afterSave).length, 1);
  assert.match(notes(afterSave)[0]!, /Likes tea/u);
  assert.ok(f.store.getSession(chat, 'test')?.memoryHashes?.['person:owner']);

  // Unchanged memory stays out of a continued turn.
  const quiet = await say('quiet');
  assert.equal(quiet.resumeSessionId, 'native-1');
  assert.deepEqual(notes(quiet), []);
  assert.deepEqual(
    f.trace.recent.findLast(({ name }) => name === 'memory.context')?.attrs
      .sent,
    [],
  );

  // A change in one scope sends only that scope.
  await say('save-chat');
  const afterChat = await say('after-chat');
  assert.equal(afterChat.resumeSessionId, 'native-1');
  assert.equal(notes(afterChat).length, 1);
  assert.match(notes(afterChat)[0]!, /Meets on Fridays/u);

  // A compaction can drop earlier memory, so the next turn sends it all.
  await say('compact');
  const afterCompact = await say('after-compact');
  assert.equal(afterCompact.resumeSessionId, 'native-1');
  assert.equal(notes(afterCompact).length, 2);

  // The stable guidance explains how the blocks relate.
  assert.ok(
    afterCompact.context.some(
      ({ scope, content }) =>
        scope === 'stable' &&
        content.includes('latest block of a scope replaces'),
    ),
  );
});

test('rewriting or forgetting memory starts a new session without the old content', async (t) => {
  const requests: AgentRequest[] = [];
  let sessions = 0;
  const f = await fixture(t, async function* (request) {
    requests.push(request);
    if (!request.resumeSessionId)
      yield { type: 'sessionId', sessionId: `native-${++sessions}` };
    const { message } =
      request.context.findLast(({ message }) => message !== undefined) ?? {};
    const call = (name: string, args: unknown) =>
      request.tools
        .find((tool) => tool.name === `memory.${name}`)!
        .run(args, {
          chat,
          principal: { adapterId, userId: 'owner' },
          taskId: 'mock',
          signal: t.signal,
        });
    if (message?.id === 'edit')
      await call('edit', {
        scope: 'person',
        match: 'Likes tea',
        text: 'Likes coffee',
      });
    if (message?.id === 'merge')
      await call('save', {
        scope: 'person',
        text: 'Likes coffee and juice',
        drop: ['Likes coffee'],
      });
    if (message?.id === 'forget')
      await call('delete', {
        scope: 'person',
        match: 'Likes coffee and juice',
      });
    yield { type: 'text.final', text: 'reply' };
  });
  const memory = join(
    dirname(f.path),
    'chats',
    adapterId,
    chat.chatId,
    'memory',
    'people',
  );
  await mkdir(memory, { recursive: true });
  await writeFile(
    join(memory, 'owner.md'),
    '## Preferences and agreements\n- Likes tea (2026-12-01, msg tea)\n',
  );
  const say = async (id: string) => {
    await f.platform.emit(inbound(id, id, { at }));
    await f.gateway.idle();
    return requests.at(-1)!;
  };

  assert.match(notes(await say('first')).join('\n'), /Likes tea/u);
  assert.equal((await say('edit')).resumeSessionId, 'native-1');
  assert.equal(f.store.getSession(chat, 'test'), undefined);
  const afterEdit = await say('after-edit');
  assert.equal(afterEdit.resumeSessionId, undefined);
  assert.doesNotMatch(JSON.stringify(afterEdit.context), /Likes tea/u);
  assert.match(notes(afterEdit).join('\n'), /Likes coffee/u);

  // A save that drops an earlier bullet merges it, which also starts anew.
  assert.equal((await say('merge')).resumeSessionId, 'native-2');
  assert.equal(f.store.getSession(chat, 'test'), undefined);
  const afterMerge = await say('after-merge');
  assert.equal(afterMerge.resumeSessionId, undefined);
  assert.match(notes(afterMerge).join('\n'), /coffee and juice/u);

  assert.equal((await say('forget')).resumeSessionId, 'native-3');
  assert.equal(f.store.getSession(chat, 'test'), undefined);
  const afterForget = await say('after-forget');
  assert.equal(afterForget.resumeSessionId, undefined);
  assert.doesNotMatch(JSON.stringify(afterForget.context), /coffee/u);
});

test('a background memory pass that only adds keeps the session and the next turn sees it', async (t) => {
  const requests: AgentRequest[] = [];
  let sessions = 0;
  const f = await fixture(t, async function* (request) {
    if (request.purpose === 'memory') {
      const source = request.context
        .filter(({ source }) => source === 'message')
        .map(
          ({ content }) =>
            JSON.parse(content) as { messageId: string; seq: number },
        )
        .find(({ messageId }) => messageId === 'tea')!;
      await request.tools
        .find((tool) => tool.name === 'memory.rewrite')!
        .run({
          files: [
            {
              file: 'people/alice.md',
              sections: {
                preferences: [{ sourceSeq: source.seq, text: 'Likes tea' }],
              },
            },
          ],
        });
      yield { type: 'text.final', text: 'NO_REPLY: quiet' };
      return;
    }
    requests.push(request);
    if (!request.resumeSessionId)
      yield { type: 'sessionId', sessionId: `native-${++sessions}` };
    yield { type: 'text.final', text: 'reply' };
  });
  const group = { chatKind: 'group', at } as const;
  await f.platform.emit(inbound('allow', '/allowlist add', group));
  await f.platform.emit(
    inbound('first', 'Hello', { ...group, mentionsBot: true }),
  );
  await f.platform.emit(inbound('off', '/trigger off', group));
  await f.gateway.idle();
  assert.equal(f.store.getSession(chat, 'test')?.sessionId, 'native-1');
  f.store.setMemoryCursor(
    chat,
    f.store.recentMessages(chat, {
      limit: 1,
      throughSeq: Number.MAX_SAFE_INTEGER,
    })[0]!.seq,
  );
  await f.platform.emit(
    inbound('tea', 'I like tea', { ...group, userId: 'alice' }),
  );
  for (let i = 0; i < 49; i++)
    await f.platform.emit(
      inbound(`chatter-${i}`, 'Chatter', { ...group, userId: 'alice' }),
    );
  await f.gateway.idle();
  assert.equal(
    f.store
      .listChatTasks(chat)
      .filter(({ purpose }) => purpose === 'memory')
      .map(({ status }) => status)
      .join(),
    'completed',
  );
  assert.equal(f.store.getSession(chat, 'test')?.sessionId, 'native-1');

  await f.platform.emit(inbound('on', '/trigger mention', group));
  await f.platform.emit(
    inbound('ask', 'What do I like?', {
      ...group,
      mentionsBot: true,
      userId: 'alice',
    }),
  );
  await f.gateway.idle();
  const ask = requests.at(-1)!;
  assert.equal(ask.resumeSessionId, 'native-1');
  assert.match(notes(ask).join('\n'), /Likes tea/u);
});
