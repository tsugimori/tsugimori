import { chatMemoryDirectory, pathId } from '@tsugimori/plugin-sdk';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { adapterId, chat, fixture, inbound } from './fixtures/gateway.ts';

test('chat details read standing grants, members and memory scoped to the chat', async (t) => {
  const f = await fixture(t, async function* () {
    yield { type: 'text.final', text: 'ok' };
  });
  const workspace = dirname(f.path);
  await f.platform.emit(inbound('1', 'hello', { userDisplay: 'Owner' }));
  await f.platform.emit(
    inbound('2', 'hi', { userId: 'member', userDisplay: 'Member' }),
  );
  await f.gateway.idle();

  await writeFile(
    join(workspace, 'sandbox-egress.json'),
    JSON.stringify({
      global: ['api.example.com'],
      chats: [
        { ...chat, domains: ['chat.example.com'] },
        { adapterId, chatId: 'other', domains: ['other.example.com'] },
      ],
    }),
  );
  await writeFile(
    join(workspace, 'permissions.json'),
    JSON.stringify({
      grants: [{ user: `${adapterId}:member`, items: ['schedules'] }],
    }),
  );
  f.store.recordStandingGrant({
    kind: 'egress',
    scope: chat,
    subject: 'chat.example.com',
    grantedBy: { adapterId, userId: 'owner' },
    grantedAt: 42,
  });
  const memory = join(
    workspace,
    'chats',
    pathId(adapterId),
    pathId(chat.chatId),
    chatMemoryDirectory,
  );
  await mkdir(join(memory, 'people'), { recursive: true });
  await writeFile(
    join(memory, 'chat.md'),
    '## Ongoing\n- Dinner is at seven (2026-12-01, msg 1)\n',
  );
  await writeFile(
    join(memory, 'people', 'member.md'),
    '## To sort\n- Likes tea (2026-12-01, msg 2)\n',
  );

  const details = await f.gateway.admin.chatDetails(chat);
  assert.ok(details);
  // Global grants come first; the built-in base packages are global grants.
  assert.deepEqual(
    details.grants
      .filter(({ kind }) => kind !== 'package')
      .map(({ kind, scope, name }) => [kind, scope, name]),
    [
      ['egress', 'global', 'api.example.com'],
      ['operator', 'global', 'member'],
      ['egress', 'chat', 'chat.example.com'],
    ],
  );
  assert.ok(
    details.grants.some(
      ({ kind, scope, name }) =>
        kind === 'package' && scope === 'global' && name === 'ffmpeg',
    ),
  );
  const local = details.grants.find(({ name }) => name === 'chat.example.com');
  assert.deepEqual(local?.granted, {
    at: 42,
    by: { adapterId, userId: 'owner', display: 'Owner', owner: true },
  });
  assert.equal(
    details.grants.find(({ name }) => name === 'api.example.com')?.granted,
    null,
  );
  assert.deepEqual(
    details.grants.find(({ kind }) => kind === 'operator')?.items,
    ['schedules'],
  );
  assert.deepEqual(details.memory.chat, ['Dinner is at seven']);
  assert.deepEqual(
    details.members.map(({ userId, owner, memory }) => [userId, owner, memory]),
    [
      ['member', false, ['Likes tea']],
      ['owner', true, []],
    ],
  );
  assert.equal(details.allowlisted, f.store.getChat(chat)?.allowlisted);
  assert.deepEqual(details.unreadable, []);
  assert.equal(
    await f.gateway.admin.chatDetails({ adapterId, chatId: 'missing' }),
    undefined,
  );

  await writeFile(join(workspace, 'permissions.json'), '{');
  assert.deepEqual(
    (await f.gateway.admin.chatDetails(chat))?.unreadable,
    [],
    'an invalid permission file keeps its last good grants',
  );
});
