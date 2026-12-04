import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs, { symlinkSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import type { Logger } from '../src/hooks.ts';

import {
  chatDirectory,
  contentPath,
  contentWriteTool,
  rulesWriteTool,
} from '../src/content-write.ts';
import {
  operatorGrantItems,
  Operators,
  parseOperatorItems,
  parsePermissions,
  permissionsFilename,
} from '../src/operators.ts';
import { writeWorkspaceSettings } from '../src/workspace-files.ts';

const chat = { adapterId: 'telegram:main', chatId: 'room' };

test('operator permissions expand wildcard exclusions within each grant and reject reserved commands', () => {
  assert.deepEqual(
    operatorGrantItems(
      { chat: true },
      parseOperatorItems(['*', '-/cancel', '-approvals']),
    ).guarded,
    [
      '/preview',
      '/previews',
      '/sandbox',
      '/status',
      'memory',
      'rules',
      'sandbox',
      'schedules',
    ],
  );
  assert.deepEqual(
    operatorGrantItems({ user: 'telegram:123' }, [
      'approvals',
      'rules',
      'sandbox',
      'schedules',
    ]).guarded,
    [],
  );
  for (const item of [
    '/setup',
    '/operator',
    '/remove',
    '/allowlist',
    '/update',
    '/add',
    '/login',
    'setup',
    '/sticker',
    '/help',
    '-/setup',
  ]) {
    assert.throws(() => parseOperatorItems(['*', item]), /Invalid grant item/);
  }
  assert.throws(() => parseOperatorItems(['-/stop']), /Invalid grant item/);
  assert.throws(
    () =>
      parsePermissions(
        '{"grants":[{"chat":true,"items":["/stop"]}]}',
        undefined,
      ),
    /Invalid grant target/,
  );
  assert.throws(
    () =>
      parsePermissions(
        '{"grants":[{"user":"elsewhere:123","items":["/stop"]}]}',
        chat,
      ),
    /Invalid grant target/,
  );
});

test('operator files reload independently and retain the last valid grants after a bad edit', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'tsugimori-operators-'));
  t.after(() => rm(workspace, { force: true, recursive: true }));
  const logs: Parameters<Logger>[0][] = [];
  const operators = new Operators({
    adapterKind: (id) => (id === chat.adapterId ? 'telegram' : undefined),
    log: (entry) => logs.push(entry),
    owner: () => 'owner',
    workspace,
  });
  const directory = chatDirectory(workspace, chat);
  const config = join(directory, '.config');
  await mkdir(config, { recursive: true });
  const local = join(config, 'permissions.json');
  const global = join(workspace, 'permissions.json');
  const other = { ...chat, chatId: 'another' };
  await writeFile(local, 'broken JSON');
  assert.equal(operators.has(chat, 'alice', '/trigger'), false);
  await writeFile(
    local,
    JSON.stringify({
      grants: [
        { chat: true, items: ['*', '-/status'] },
        { user: 'telegram%3Amain:alice', items: ['/status'] },
      ],
    }),
  );
  await writeFile(
    global,
    JSON.stringify({
      grants: [{ user: 'telegram%3Amain:alice', items: ['/model'] }],
    }),
  );
  assert.equal(operators.has(chat, 'alice', '/status'), true);
  assert.equal(operators.has(chat, 'another-bot', '/trigger'), true);
  assert.equal(operators.has(chat, 'bob', '/status'), false);
  assert.equal(operators.has(other, 'alice', '/stop'), false);
  assert.equal(operators.has(other, 'alice', '/model'), true);
  assert.equal(
    operators.has({ ...chat, adapterId: 'elsewhere' }, 'alice', '/model'),
    false,
  );
  assert.equal(operators.has(chat, 'owner', '/trigger'), false);
  assert.equal(operators.has(chat, '777000', '/trigger'), false);
  assert.deepEqual(operators.effectiveItems(other, 'alice'), ['/model']);
  assert.deepEqual(operators.effectiveItems(other, 'bob'), []);
  assert.deepEqual(operators.effectiveItems(chat, 'owner'), []);
  assert.deepEqual(operators.effectiveItems(chat, '777000'), []);
  assert.ok(operators.effectiveItems(chat, 'alice').includes('/status'));
  assert.ok(!operators.effectiveItems(chat, 'bob').includes('/status'));
  const staged = join(config, 'staged.json');
  await writeFile(staged, '{"grants":[{"chat":true,"items":["/setup"]}]}');
  await rename(staged, local);
  assert.equal(operators.has(chat, 'alice', '/trigger'), true);
  assert.equal(operators.has(chat, 'alice', '/setup'), false);
  assert.equal(logs.length, 2);
  assert.ok(
    logs.every(
      ({ event, level }) =>
        event === 'operator.permissions_invalid' && level === 'warn',
    ),
  );
  await writeFile(local, '{"grants":[]}');
  assert.equal(operators.has(chat, 'alice', '/trigger'), false);
  await rm(global);
  assert.equal(operators.has(other, 'alice', '/model'), false);
});

test('system grants are adapter-wide and never overlap chat items or wildcards', async (t) => {
  const workspace = await realpath(
    await mkdtemp(join(tmpdir(), 'tsugimori-system-grants-')),
  );
  t.after(() => rm(workspace, { force: true, recursive: true }));
  const operators = new Operators({
    adapterKind: () => 'telegram',
    log: () => {},
    owner: () => 'owner',
    workspace,
  });
  const global = join(workspace, permissionsFilename);
  const alice = { user: operators.userKey(chat.adapterId, 'alice') };
  const other = { ...chat, chatId: 'another' };
  await operators.change(undefined, workspace, alice, ['*'], true, () => true);
  await operators.change(
    undefined,
    workspace,
    alice,
    ['*', '-update.auto'],
    true,
    () => true,
    undefined,
    true,
  );
  assert.deepEqual(JSON.parse(await readFile(global, 'utf8')).grants, [
    { user: alice.user, items: ['*'] },
    { user: alice.user, system: true, items: ['*', '-update.auto'] },
  ]);
  assert.equal(operators.has(other, 'alice', '/stop'), true);
  assert.equal(operators.has(other, 'alice', 'update'), true);
  assert.equal(operators.has(other, 'alice', 'setup'), true);
  assert.equal(operators.has(other, 'alice', 'update.auto'), false);
  assert.equal(operators.hasSystem(chat.adapterId, 'alice', 'browser'), true);
  assert.equal(operators.hasSystem(chat.adapterId, 'alice', '/stop'), false);
  assert.equal(operators.hasSystem('elsewhere', 'alice', 'browser'), false);
  assert.equal(operators.hasSystem(chat.adapterId, 'owner', 'browser'), false);
  assert.ok(
    !operators.effectiveItems(chat, 'alice').includes('setup' as never),
  );
  assert.notEqual(
    operators.grant(chat, 'alice', 'update'),
    operators.grant(other, 'alice', '/stop'),
  );
  assert.deepEqual(operators.forChat(chat).system, [
    { items: ['*', '-update.auto'], userId: 'alice' },
  ]);
  await operators.change(
    undefined,
    workspace,
    alice,
    ['setup'],
    false,
    () => true,
    undefined,
    true,
  );
  assert.equal(operators.has(chat, 'alice', 'setup'), false);
  assert.equal(operators.has(chat, 'alice', 'update'), true);
  assert.equal(operators.has(chat, 'alice', '/stop'), true);
  await operators.change(
    undefined,
    workspace,
    alice,
    undefined,
    false,
    () => true,
    undefined,
    true,
  );
  assert.equal(operators.has(chat, 'alice', 'update'), false);
  assert.equal(operators.has(chat, 'alice', '/stop'), true);
  assert.deepEqual(
    operatorGrantItems(alice, parseOperatorItems(['*', '-setup'], true), true)
      .guarded,
    [
      'update',
      'update.auto',
      'allowlist',
      'sticker',
      'ingress',
      'workspace',
      'browser',
    ],
  );
  assert.throws(
    () => parseOperatorItems(['/stop'], true),
    /Invalid grant item/,
  );
  assert.throws(() => parseOperatorItems(['setup']), /Invalid grant item/);
  for (const grant of [
    { chat: true, system: true, items: ['update'] },
    { user: alice.user, system: false, items: ['update'] },
    { user: alice.user, system: true, items: ['/stop'] },
    { user: alice.user, items: ['update'] },
  ])
    assert.throws(() =>
      parsePermissions(JSON.stringify({ grants: [grant] }), undefined),
    );
  assert.throws(
    () =>
      parsePermissions(
        JSON.stringify({
          grants: [{ user: alice.user, system: true, items: ['update'] }],
        }),
        chat,
      ),
    /Invalid system grant/,
  );
});

test('permission parsing rejects the Telegram service user in local and global grants', () => {
  for (const [user, scope, adapterKind] of [
    ['telegram:777000', undefined, undefined],
    ['telegram:main:777000', chat, undefined],
    ['telegram%3Amain:777000', undefined, undefined],
    ['custom:777000', undefined, () => 'telegram'],
  ] as const) {
    assert.throws(
      () =>
        parsePermissions(
          JSON.stringify({ grants: [{ user, items: ['/stop'] }] }),
          scope,
          adapterKind,
        ),
      /Invalid grant target/,
    );
  }
});

test('startup migrates raw adapter IDs in permission files once', async (t) => {
  const workspace = await mkdtemp(
    join(tmpdir(), 'tsugimori-permission-migration-'),
  );
  t.after(() => rm(workspace, { force: true, recursive: true }));
  const events: string[] = [];
  const operators = new Operators({
    adapterKind: () => 'telegram',
    log: ({ event }) => events.push(event),
    owner: () => 'owner',
    workspace,
  });
  const config = join(chatDirectory(workspace, chat), '.config');
  await mkdir(config, { recursive: true });
  const local = join(config, permissionsFilename);
  const global = join(workspace, permissionsFilename);
  await writeFile(
    local,
    '{"grants":[{"user":"telegram:main:alice","items":["rules"]}]}',
  );
  await writeFile(
    global,
    '{"grants":[{"user":"telegram:main:bob","items":["/stop"]}]}',
  );
  const platforms = [{ id: chat.adapterId, kind: 'telegram' }];
  operators.migratePermissions(platforms);
  assert.equal(operators.has(chat, 'alice', 'rules'), true);
  assert.equal(operators.has(chat, 'bob', '/stop'), true);
  for (const [path, user] of [
    [local, 'alice'],
    [global, 'bob'],
  ] as const) {
    assert.equal(
      JSON.parse(await readFile(path, 'utf8')).grants[0]?.user,
      `telegram%3Amain:${user}`,
    );
  }
  operators.migratePermissions(platforms);
  assert.deepEqual(events, ['operator.permissions_migrated']);
});

test('owner updates replace config files atomically within the same directory', async (t) => {
  const workspace = await realpath(
    await mkdtemp(join(tmpdir(), 'tsugimori-protected-')),
  );
  t.after(() => rm(workspace, { force: true, recursive: true }));
  const operators = new Operators({
    adapterKind: () => 'telegram',
    log: () => {},
    owner: () => 'owner',
    workspace,
  });
  const directory = chatDirectory(workspace, chat);
  const config = join(directory, '.config');
  await mkdir(config, { recursive: true });
  const permissions = join(config, 'permissions.json');
  const settings = join(config, 'agents.json');
  await writeFile(permissions, '{"grants":[]}');
  await writeFile(settings, '{"model":"previous"}');
  const before = await Promise.all([
    stat(permissions),
    stat(settings),
    stat(config),
  ]);
  const target = { user: operators.userKey(chat.adapterId, 'alice') };
  await operators.change(chat, directory, target, ['/stop'], true, () => true);
  assert.equal(operators.has(chat, 'alice', '/stop'), true);
  assert.notEqual((await stat(permissions)).ino, before[0].ino);
  await operators.change(chat, directory, target, undefined, false, () => true);
  assert.equal(operators.has(chat, 'alice', '/stop'), false);
  await writeWorkspaceSettings(directory, '{}', 'owner', true);
  const after = await Promise.all([stat(permissions), stat(settings)]);
  assert.notEqual(after[1].ino, before[1].ino);
  assert.equal((await stat(config)).ino, before[2].ino);
  if (process.platform !== 'win32')
    assert.ok(after.every(({ mode }) => (mode & 0o777) === 0o600));
  assert.deepEqual(JSON.parse(await readFile(permissions, 'utf8')), {
    grants: [],
  });
  assert.equal(await readFile(settings, 'utf8'), '{}');
  assert.equal(
    execFileSync('git', ['ls-tree', '-r', '--name-only', 'HEAD'], {
      cwd: directory,
      encoding: 'utf8',
    }),
    '.config/agents.json\n',
  );
});

test('plain content paths exclude private files and resolve symlinks inside the chat', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'tsugimori-content-'));
  t.after(() => rm(workspace, { force: true, recursive: true }));
  const dir = chatDirectory(workspace, chat);
  await mkdir(join(dir, 'rules'), { recursive: true });
  await mkdir(join(dir, 'skills'), { recursive: true });
  await mkdir(join(dir, '.config'), { recursive: true });
  await mkdir(join(dir, 'memory'), { recursive: true });
  await writeFile(join(dir, 'memory', 'chat.md'), 'private memory');
  await symlink(join(dir, 'memory'), join(dir, 'memory-alias'));
  await writeFile(join(dir, 'plain.txt'), 'old contents');
  await writeFile(join(dir, 'rules', 'guide.md'), 'private rules');
  await writeFile(join(workspace, 'outside.txt'), 'private');
  await symlink(join(workspace, 'outside.txt'), join(dir, 'escape'));
  await symlink(join(dir, 'rules', 'guide.md'), join(dir, 'rule-alias'));
  await symlink(join(dir, '.config'), join(dir, 'config-alias'));
  await symlink(join(dir, 'plain.txt'), join(dir, 'plain-alias'));
  assert.equal(contentPath(dir, 'plain-alias'), join(dir, 'plain.txt'));
  assert.equal(contentPath(dir, 'new.txt'), join(dir, 'new.txt'));
  for (const path of [
    'rules/guide.md',
    'skills/skill.md',
    'nested/.git/config',
    '.env',
    '.config/extra.txt',
    'config-alias/extra.txt',
    'agents.json',
    'permissions.json',
    'MEMORY.md',
    'memory/chat.md',
    'memory-alias/chat.md',
    'escape',
    'rule-alias',
    join(workspace, 'outside.txt'),
  ])
    assert.equal(contentPath(dir, path), undefined, path);
});

test('approved content writes refuse chat config paths and aliases', async (t) => {
  const workspace = await realpath(
    await mkdtemp(join(tmpdir(), 'tsugimori-config-write-')),
  );
  t.after(() => rm(workspace, { force: true, recursive: true }));
  const dir = chatDirectory(workspace, chat);
  const config = join(dir, '.config');
  const saved = join(config, 'notes.md');
  await mkdir(config, { recursive: true });
  await writeFile(saved, 'preserved');
  await symlink(config, join(dir, 'config-alias'));
  const tool = contentWriteTool(workspace);
  const task = {
    chat,
    principal: { adapterId: chat.adapterId, userId: 'owner' },
    taskId: 'write-config',
    signal: t.signal,
  };
  for (const path of [
    '.config/notes.md',
    'config-alias/notes.md',
    'config-alias/new.md',
  ]) {
    const args = { path, text: 'replacement' };
    assert.throws(
      () => tool.permission!.resource!(args, task),
      /plain content file/,
    );
    await assert.rejects(tool.run(args, task), /plain content file/);
  }
  assert.deepEqual(await readdir(config), ['notes.md']);
  assert.equal(await readFile(saved, 'utf8'), 'preserved');
});

test('rules writes reject traversal, non-Markdown files, protected names, symlinks and oversized text', async (t) => {
  const workspace = await realpath(
    await mkdtemp(join(tmpdir(), 'tsugimori-rules-write-')),
  );
  t.after(() => rm(workspace, { force: true, recursive: true }));
  const workdir = chatDirectory(workspace, chat);
  const rules = join(workdir, 'rules');
  const skills = join(workdir, 'skills');
  await mkdir(rules, { recursive: true });
  await mkdir(skills);
  await mkdir(join(workdir, '.config'));
  await writeFile(join(workdir, '.config', 'secret.md'), 'protected');
  await writeFile(join(workspace, 'outside.md'), 'outside');
  await symlink(join(workdir, '.config'), join(rules, 'private'));
  await symlink(join(workspace, 'outside.md'), join(skills, 'escape.md'));
  await symlink(rules, join(workdir, 'rule-alias'));
  await writeFile(join(rules, 'original.md'), 'rule');
  await symlink('original.md', join(rules, 'same-scope.md'));
  await symlink(rules, join(skills, 'same-chat'));
  const tool = rulesWriteTool(workspace, () => false);
  const task = {
    chat,
    principal: { adapterId: chat.adapterId, userId: 'alice' },
    signal: t.signal,
    taskId: 'rules',
  };
  for (const path of [
    'rules/.private.md',
    'rules/plain.txt',
    'rules/nested/../guide.md',
    'rules/same-scope.md',
    'skills/same-chat/new.md',
    'rules\\new.md',
    'rules/AGENTS.md',
    'skills/permissions.json',
    'rules/private/secret.md',
    'skills/escape.md',
    'rule-alias/write.md',
    'rules/../.config/secret.md',
    join(workspace, 'outside.md'),
  ]) {
    const args = { path, text: 'invalid' };
    assert.throws(
      () => tool.permission!.resource!(args, task),
      /chat-relative Markdown path/,
    );
    await assert.rejects(tool.run(args, task), /chat-relative Markdown path/);
  }
  const tooLarge = { path: 'rules/large.md', text: '字'.repeat(333_334) };
  assert.throws(() => tool.permission!.resource!(tooLarge, task), /1 MB/);
  await assert.rejects(tool.run(tooLarge, task), /1 MB/);
  const content = contentWriteTool(workspace);
  await assert.rejects(
    content.run({ path: 'rules/original.md', text: 'via content tool' }, task),
    /plain content file/,
  );
  await assert.rejects(
    tool.run({ path: 'rules/same-scope.md', delete: true }, task),
    /chat-relative Markdown path/,
  );
  assert.equal(await readFile(join(rules, 'original.md'), 'utf8'), 'rule');
  assert.equal(
    await readFile(join(workdir, '.config', 'secret.md'), 'utf8'),
    'protected',
  );
  assert.equal(
    await readFile(join(workspace, 'outside.md'), 'utf8'),
    'outside',
  );
});

test('content write rejects a destination that becomes a symlink during approval', async (t) => {
  const workspace = await realpath(
    await mkdtemp(join(tmpdir(), 'tsugimori-content-write-')),
  );
  t.after(() => rm(workspace, { force: true, recursive: true }));
  const dir = chatDirectory(workspace, chat);
  await mkdir(dir, { recursive: true });
  const outside = join(workspace, 'outside.txt');
  await writeFile(outside, 'preserved');
  let checks = 0;
  await assert.rejects(
    contentWriteTool(workspace).run(
      { path: 'plain.txt', text: 'new contents' },
      {
        chat,
        principal: { adapterId: chat.adapterId, userId: 'member' },
        taskId: 'write',
        signal: new AbortController().signal,
        approvalCurrent: () => {
          if (++checks === 1) symlinkSync(outside, join(dir, 'plain.txt'));
          return true;
        },
      },
    ),
    /no longer authorized/,
  );
  assert.equal(checks, 1);
  assert.equal(await readFile(outside, 'utf8'), 'preserved');
  assert.equal(await readFile(join(dir, 'plain.txt'), 'utf8'), 'preserved');
});

test(
  'content write rolls back a rename into a parent moved under rules',
  {
    skip: process.platform !== 'linux',
  },
  async (t) => {
    const workspace = await realpath(
      await mkdtemp(join(tmpdir(), 'tsugimori-content-move-')),
    );
    t.after(() => rm(workspace, { force: true, recursive: true }));
    const dir = chatDirectory(workspace, chat);
    const parent = join(dir, 'notes');
    const moved = join(dir, 'rules', 'notes');
    await mkdir(parent, { recursive: true });
    await mkdir(join(dir, 'rules'));
    await writeFile(join(parent, 'old.txt'), 'original');
    const rename = fs.renameSync;
    for (const name of ['old.txt', 'new.txt']) {
      const mocked = t.mock.method(
        fs,
        'renameSync',
        (from: string, to: string) => {
          if (from.endsWith('.new')) rename(parent, moved);
          rename(from, to);
        },
      );
      await assert.rejects(
        contentWriteTool(workspace).run(
          { path: `notes/${name}`, text: 'approved content' },
          {
            chat,
            principal: { adapterId: chat.adapterId, userId: 'member' },
            taskId: 'write',
            signal: t.signal,
          },
        ),
        /no longer authorized/,
      );
      mocked.mock.restore();
      assert.deepEqual(await readdir(moved), ['old.txt']);
      assert.equal(await readFile(join(moved, 'old.txt'), 'utf8'), 'original');
      rename(moved, parent);
    }
  },
);

test(
  'content staging exclusively opens a file directly in the pinned parent',
  {
    skip: process.platform !== 'linux',
  },
  async (t) => {
    const workspace = await realpath(
      await mkdtemp(join(tmpdir(), 'tsugimori-content-stage-')),
    );
    t.after(() => rm(workspace, { force: true, recursive: true }));
    const dir = chatDirectory(workspace, chat);
    const outside = join(workspace, 'outside.txt');
    await mkdir(dir, { recursive: true });
    const open = fs.openSync;
    let collided = false;
    t.mock.method(
      fs,
      'openSync',
      (
        path: Parameters<typeof open>[0],
        flags?: Parameters<typeof open>[1],
        mode?: Parameters<typeof open>[2],
      ) => {
        if (typeof path === 'string' && path.endsWith('.new')) {
          assert.equal(fs.realpathSync(dirname(path)), dir);
          symlinkSync(outside, path);
          collided = true;
        }
        return open(path, flags ?? 'r', mode);
      },
    );
    await assert.rejects(
      contentWriteTool(workspace).run(
        { path: 'note.txt', text: 'approved bytes' },
        {
          chat,
          principal: { adapterId: chat.adapterId, userId: 'member' },
          taskId: 'write',
          signal: t.signal,
        },
      ),
      { code: 'EEXIST' },
    );
    assert.ok(collided);
    assert.equal(fs.existsSync(outside), false);
    assert.equal(fs.existsSync(join(dir, 'note.txt')), false);
  },
);

test('grant identity survives hand edits while the same target and scope still grant the item', async (t) => {
  const workspace = await mkdtemp(
    join(tmpdir(), 'tsugimori-operator-identity-'),
  );
  t.after(() => rm(workspace, { force: true, recursive: true }));
  const config = join(chatDirectory(workspace, chat), '.config');
  await mkdir(config, { recursive: true });
  const operators = new Operators({
    adapterKind: () => 'telegram',
    owner: () => 'owner',
    log: () => {},
    workspace,
  });
  const user = operators.userKey(chat.adapterId, 'alice');
  const write = (grants: object[]) =>
    writeFile(join(config, permissionsFilename), JSON.stringify({ grants }));
  const schedules = { user, items: ['schedules'] };
  await write([{ user, items: ['schedules', '/stop'] }, schedules]);
  const identity = operators.grant(chat, 'alice', 'schedules');
  assert.ok(identity);
  await write([schedules]);
  assert.equal(operators.grant(chat, 'alice', 'schedules', identity), identity);
  await write([{ user, items: ['*', '-/stop'] }]);
  assert.equal(operators.grant(chat, 'alice', 'schedules', identity), identity);
  await write([{ chat: true, items: ['schedules'] }]);
  assert.equal(
    operators.grant(chat, 'alice', 'schedules', identity),
    undefined,
  );
  assert.ok(operators.has(chat, 'alice', 'schedules'));
});
