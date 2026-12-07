import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

import type { Logger } from '../src/index.ts';

import { migrateChatSettingsFiles } from '../src/chat-settings-migration.ts';

const run = promisify(execFile);

test('chat agent defaults move to settings.json once and the move is committed', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'tsugimori-settings-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const room = join(workspace, 'chats', 'telegram-main', 'room');
  const broken = join(workspace, 'chats', 'telegram-main', 'broken');
  for (const chat of [room, broken])
    await mkdir(join(chat, '.config'), { recursive: true });
  await writeFile(
    join(room, '.config', 'agents.json'),
    JSON.stringify({ agentId: 'codex', model: 'gpt', fast: true }),
  );
  await writeFile(join(broken, '.config', 'agents.json'), 'not json');
  const git = (...args: string[]) =>
    run('git', ['-C', room, ...args], { encoding: 'utf8' });
  await git('init', '--quiet');
  await git('add', '.');
  await git(
    '-c',
    'user.name=test',
    '-c',
    'user.email=test@example.invalid',
    'commit',
    '--quiet',
    '-m',
    'Earlier',
  );
  const logs: Parameters<Logger>[0][] = [];

  await migrateChatSettingsFiles(workspace, (entry) => logs.push(entry));

  assert.deepEqual(
    JSON.parse(await readFile(join(room, '.config', 'settings.json'), 'utf8')),
    { agent: { id: 'codex', model: 'gpt', fast: true } },
  );
  await assert.rejects(readFile(join(room, '.config', 'agents.json')));
  assert.equal(
    (await git('ls-files', '.config')).stdout.trim(),
    '.config/settings.json',
  );
  assert.equal((await git('status', '--porcelain')).stdout, '');
  // A file that is not JSON moves unchanged and is logged.
  assert.equal(
    await readFile(join(broken, '.config', 'settings.json'), 'utf8'),
    'not json',
  );
  assert.deepEqual(
    logs.map(({ event }) => event),
    ['workspace.chat_settings_unreadable'],
  );

  // A second run finds nothing left to move.
  await migrateChatSettingsFiles(workspace, (entry) => logs.push(entry));
  assert.equal(logs.length, 1);
});
