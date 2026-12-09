import type { AgentRequest } from '@tsugimori/plugin-sdk';

import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { systemMessages } from '../src/system-messages.ts';
import {
  adapterId,
  chat,
  fixture,
  inbound,
  until,
} from './fixtures/gateway.ts';

const group = { chatKind: 'group' } as const;

test('runner.exec refuses members and operators, with the same tool list as the owner', async (t) => {
  const turns: AgentRequest[] = [];
  const results: { error?: string }[] = [];
  const f = await fixture(t, async function* (request) {
    turns.push(request);
    const tool = request.tools.find(({ name }) => name === 'runner.exec');
    assert.ok(tool, 'runner.exec is offered');
    try {
      results.push(
        (await tool.run({
          host: 'openclaw@10.0.0.3',
          command: 'uptime',
        })) as { error?: string },
      );
    } catch (error) {
      results.push({ error: (error as Error).message });
    }
    yield { type: 'text.final', text: 'Done' };
  });
  await f.platform.emit(inbound('allow', '/allowlist add', group));
  // An operator holds grants in this chat, but none reaches runner.exec.
  const config = join(
    dirname(f.path),
    'chats',
    adapterId,
    chat.chatId,
    '.config',
  );
  await mkdir(config, { recursive: true });
  await writeFile(
    join(config, 'permissions.json'),
    JSON.stringify({
      grants: [
        {
          user: `${adapterId}:operator`,
          items: ['/stop', 'forgot', 'schedules'],
        },
      ],
    }),
  );
  const call = async (id: string, userId: string) => {
    const before = results.length;
    await f.platform.emit(
      inbound(id, 'run uptime there', {
        ...group,
        userId,
        mentionsBot: true,
      }),
    );
    await until(t, () => results.length > before);
    return results.at(-1)!;
  };
  const m = systemMessages('en').jobs;
  assert.equal((await call('m1', 'member')).error, m.execOwnerOnly);
  assert.equal((await call('o1', 'operator')).error, m.execOwnerOnly);
  // The owner passes the owner check; this gateway has no runner.
  assert.match((await call('w1', 'owner')).error ?? '', /No runner/u);
  const names = (request: AgentRequest) =>
    request.tools.map(({ name }) => name);
  assert.equal(turns.length, 3);
  assert.deepEqual(names(turns[0]!), names(turns[2]!));
  assert.deepEqual(names(turns[1]!), names(turns[2]!));
});
