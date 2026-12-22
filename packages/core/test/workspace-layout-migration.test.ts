import { parseConfig } from '@tsugimori/config';
import { credentialKey, platformHome } from '@tsugimori/plugin-sdk';
import { SqliteStore } from '@tsugimori/storage-sqlite';
import assert from 'node:assert/strict';
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';

import type { Logger } from '../src/index.ts';

import { checks as teamsChecks } from '../../../plugins/platform-teams-personal/src/setup.ts';
import {
  claudeCliVersionMigration,
  execKindListMigration,
  migrateClaudeCliVersion,
  migrateExecKindList,
  migrateWorkspaceLayout,
  requireCurrentWorkspaceLayout,
  SetupError,
  workspaceLayoutMigration,
} from '../src/index.ts';
import { grantIdentity, Operators } from '../src/operators.ts';
import { migratedPlatformId } from '../src/workspace-layout-migration.ts';

const telegram = { old: 'telegram:main', id: 'telegram-main' };
const line = { old: '5d1dc2', id: 'line-5d1dc2' };
const teams = { old: 'a1b2c3', id: 'teams-personal-a1b2c3' };
const agent = { old: 'claude:work', id: 'claude-work' };
const teamsChat = '19:abc@thread.v2';
const teamsUser = '8:live:ann';
const mediaToken = 'a'.repeat(32);
const lineToken = 'b'.repeat(32);
const kinds = {
  agentKinds: new Set(['claude-sdk']),
  platformKinds: new Set(['telegram', 'line', 'teams-personal']),
};

async function write(path: string, text: string, mode = 0o600) {
  await mkdir(join(path, '..'), { recursive: true, mode: 0o700 });
  await writeFile(path, text, { mode });
}

async function sqliteFile(path: string) {
  await mkdir(join(path, '..'), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('CREATE TABLE copy (id INTEGER)');
  db.close();
}

async function missing(path: string) {
  await assert.rejects(lstat(path), { code: 'ENOENT' }, path);
}

/** A workspace written by earlier releases. */
async function oldWorkspace(t: TestContext) {
  // An installation root with the workspace in ws/, like the installer's.
  const root = await mkdtemp(join(tmpdir(), 'tsugimori-layout-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'ws');
  const data = join(workspace, 'data');
  await write(
    join(workspace, 'tsugimori.json'),
    JSON.stringify({
      defaultAgent: agent.old,
      approvals: { review: { agent: agent.old } },
      replyReview: { agent: agent.old },
      owner: { [telegram.old]: '42', line: 'U1' },
      storage: { kind: 'sqlite', path: 'data/tsugimori.db' },
      platforms: [
        {
          id: telegram.old,
          kind: 'telegram',
          tokenEnv: credentialKey('TELEGRAM_BOT_TOKEN', telegram.old),
        },
        {
          id: line.old,
          kind: 'line',
          secretEnv: credentialKey('LINE_CHANNEL_SECRET', line.old),
          tokenEnv: credentialKey('LINE_CHANNEL_ACCESS_TOKEN', line.old),
        },
        {
          id: teams.old,
          kind: 'teams-personal',
          options: { accountMri: '8:live:owner' },
        },
      ],
      agents: [
        {
          id: agent.old,
          kind: 'claude-sdk',
          options: {
            tokenEnv: credentialKey('CLAUDE_TOKEN', agent.old),
            claudeHome: `agents/${agent.old}/home`,
          },
        },
      ],
    }),
  );

  // Database rows that name the old IDs.
  await mkdir(data, { recursive: true });
  const store = new SqliteStore(join(data, 'tsugimori.db'));
  const chat = { adapterId: telegram.old, chatId: '-100' };
  store.recordInbound(
    { ...chat, kind: 'group', title: 'Group' },
    { adapterId: telegram.old, userId: '7', display: 'Seven' },
    {
      ...chat,
      messageId: '1',
      direction: 'inbound',
      userId: '7',
      text: 'Ask telegram:main about it',
      raw: null,
      replyTo: null,
      threadId: null,
    },
  );
  store.setAllowlisted(chat, true);
  store.recordInbound(
    { adapterId: teams.old, chatId: teamsChat, kind: 'group', title: null },
    { adapterId: teams.old, userId: teamsUser, display: 'Ann' },
    {
      adapterId: teams.old,
      chatId: teamsChat,
      messageId: 'm1',
      direction: 'inbound',
      userId: teamsUser,
      text: 'Hello',
      raw: null,
      replyTo: null,
      threadId: null,
    },
  );
  // A ticket work chat mirrors the platform message under an encoded ID.
  store.recordInbound(
    { adapterId: '~work', chatId: '1', kind: 'group', title: null },
    { adapterId: '~work', userId: 'owner', display: null },
    {
      adapterId: '~work',
      chatId: '1',
      messageId: `${encodeURIComponent(telegram.old)}/-100/1`,
      direction: 'inbound',
      userId: 'owner',
      text: 'Mirrored',
      raw: null,
      replyTo: null,
      threadId: null,
    },
  );
  assert.ok(
    store.createSchedule(
      {
        ...chat,
        id: 'reminder',
        action: { kind: 'message', text: 'Reminder' },
        address: { chatId: chat.chatId },
        target: { chatId: chat.chatId },
        createdBy: '42',
        deliveryApprovedBy: '42',
        mentions: [],
        missed: 'skip',
        nextDueAt: Date.now() + 60_000,
        status: 'active',
        timezone: 'UTC',
        trigger: { kind: 'once', at: Date.now() + 60_000 },
      },
      20,
    ),
  );
  // An operator's schedule keeps the identity of the grant that approved it.
  assert.ok(
    store.createSchedule(
      {
        ...chat,
        id: 'operator-reminder',
        action: { kind: 'message', text: 'Operator reminder' },
        address: { chatId: chat.chatId },
        target: { chatId: chat.chatId },
        createdBy: '7',
        deliveryApprovedBy: '7',
        operatorDeliveryApproval: 'approved',
        operatorMutation: {
          deliveryGrant: grantIdentity(
            [telegram.old, chat.chatId],
            `${encodeURIComponent(telegram.old)}:7`,
            'schedules',
          ),
        },
        mentions: [],
        missed: 'skip',
        nextDueAt: Date.now() + 60_000,
        status: 'active',
        timezone: 'UTC',
        trigger: { kind: 'once', at: Date.now() + 60_000 },
      },
      20,
    ),
  );
  // A resumable agent session in a chat whose directory moves.
  store.setSession({
    adapterId: teams.old,
    chatId: teamsChat,
    agentId: 'claude',
    instructionsHash: null,
    model: 'model',
    seenAfter: [],
    sessionId: 'session',
    throughSeq: 0,
  });
  // A setup run of any category names the person who started it.
  assert.ok(
    store.claimSetupRun(
      {
        id: JSON.stringify(['add', 'agent', 'helper']),
        category: 'agent',
        mode: 'add',
        step: 1,
        lease: null,
        leaseUntil: 0,
        status: 'pending',
        draft: {
          entry: { id: 'helper', kind: 'fake' },
          startedBy: { adapterId: telegram.old, userId: '42' },
        },
      },
      Date.now(),
    ),
  );
  store.savePairingCode(telegram.old, 'digest', Date.now() + 60_000);
  assert.ok(
    store.claimPairing(
      { adapterId: telegram.old, userId: '42' },
      'digest',
      Date.now(),
    ),
  );
  assert.ok(
    store.saveStickerSet('set', 'bot', chat, [
      {
        description: 'Waving',
        emoji: null,
        fileId: 'file',
        format: 'static',
        uniqueId: 'unique',
      },
    ]),
  );
  assert.ok(
    store.claimSetupRun(
      {
        id: JSON.stringify(['add', 'agent', agent.old]),
        category: 'agent',
        mode: 'add',
        step: 1,
        lease: null,
        leaseUntil: 0,
        status: 'pending',
        draft: {
          entry: { id: agent.old, kind: 'claude-sdk' },
          startedBy: { adapterId: telegram.old, userId: '42' },
        },
      },
      Date.now(),
    ),
  );
  store.close();
  // The chat's agent, its session agent, and an agent ID in stored JSON.
  const raw = new DatabaseSync(join(data, 'tsugimori.db'));
  raw
    .prepare(
      'UPDATE chats SET agent_id = ?, session_agent_id = ? WHERE adapter_id = ?',
    )
    .run(agent.old, agent.old, telegram.old);
  raw.close();

  // An agent's home and saved credential under the ID with `:`.
  await write(
    join(workspace, 'agents', agent.old, 'home', 'credentials.json'),
    JSON.stringify({ [credentialKey('CLAUDE_TOKEN', agent.old)]: 'token' }),
  );

  // Per-instance files in their earlier places.
  await write(
    join(data, 'platforms', telegram.old, 'home', 'credentials.json'),
    JSON.stringify({
      [credentialKey('TELEGRAM_BOT_TOKEN', telegram.old)]: '1:token',
    }),
  );
  await write(
    join(data, 'platforms', line.old, 'home', 'credentials.json'),
    JSON.stringify({
      [credentialKey('LINE_CHANNEL_SECRET', line.old)]: 'secret',
      [credentialKey('LINE_CHANNEL_ACCESS_TOKEN', line.old)]: 'token',
    }),
  );
  await write(
    join(data, 'platforms', teams.old, 'home', 'refresh-token.json'),
    JSON.stringify({
      account: '8:live:owner',
      displayName: 'Owner',
      refreshToken: 'refresh',
    }),
  );
  const hosted = join(data, 'hosted-media', 'adapter-telegram%3Amain');
  await write(join(hosted, mediaToken), 'telegram media');
  await write(join(hosted, mediaToken + '.json'), '{}');
  const lineState = join(data, 'platform-line', 'adapter-' + line.old);
  await write(join(lineState, lineToken), 'line media');
  await write(join(lineState, lineToken + '.json'), '{}');
  await write(join(lineState, 'postbacks.json'), '{}');

  // Chat folders used `:` as is; permission keys encoded it.
  const telegramChat = join(workspace, 'chats', telegram.old, '-100');
  await write(join(telegramChat, 'memory', 'chat.md'), '- Group fact\n');
  await write(
    join(telegramChat, '.config', 'permissions.json'),
    JSON.stringify({
      grants: [{ user: 'telegram%3Amain:7', items: ['/status', 'schedules'] }],
    }),
  );
  await write(
    join(telegramChat, '.config', 'agents.json'),
    JSON.stringify({ agentId: agent.old, model: 'opus' }),
  );
  // A work chat note cites a mirrored message, whose ID names the platform.
  await write(
    join(workspace, 'chats', '~work', '1', 'memory', 'chat.md'),
    '- Ticket fact (2026-12-04, msg telegram%253Amain%2F-100%2F1)\n',
  );
  await write(
    join(
      workspace,
      'chats',
      teams.old,
      '19:abc%40thread.v2',
      'memory',
      'people',
      '8:live:ann.md',
    ),
    '- Likes tea\n',
  );
  await write(
    join(workspace, 'permissions.json'),
    JSON.stringify({
      grants: [{ user: 'telegram%3Amain:7', items: ['/model'] }],
    }),
  );
  await write(
    join(workspace, 'memory', 'global.md'),
    '- Agent birthday (2026-12-02, msg 42, chat telegram:main/-100)\n' +
      '- Agent likes tea (2026-12-03, msg m1, chat a1b2c3/19:abc%40thread.v2)\n',
  );
  await write(join(workspace, 'platforms', 'telegram.md'), 'Telegram rules');
  await write(join(data, '.remove', 'gateway.sock'), '');
  // Managed Codex releases in the workspace runtime; 1.0.0 is also already
  // in the installation runtime.
  const legacyCodex = join(workspace, 'runtime', 'codex');
  await write(join(legacyCodex, '1.0.0', 'bin', 'codex'), 'workspace 1.0.0');
  await write(join(legacyCodex, '1.2.3', 'bin', 'codex'), 'codex 1.2.3', 0o700);
  await mkdir(join(legacyCodex, '.1.2.4.install-x'));
  await write(join(root, 'runtime', 'codex', '1.0.0', 'bin', 'codex'), '1.0.0');

  // Deployment leftovers: a stray copy of the database and old backups.
  await sqliteFile(join(workspace, 'tsugimori.db.bak'));
  const day = 24 * 60 * 60;
  const age = async (path: string, days: number) => {
    const time = Date.now() / 1000 - days * day;
    await utimes(path, time, time);
  };
  for (let n = 0; n < 11; n++) {
    const path = join(data, 'backups', `update-${n}`, 'before.db');
    await sqliteFile(path);
    await age(path, 20 - n);
  }
  // Older than every update backup, but never pruned: a removal backup and a
  // directory that holds more than databases.
  const removal = join(data, 'backups', 'remove-platform-old-1');
  await sqliteFile(join(removal, 'tsugimori.db'));
  await age(join(removal, 'tsugimori.db'), 40);
  const bareRemoval = join(data, 'backups', 'remove-agent-old-2');
  await sqliteFile(join(bareRemoval, 'tsugimori.db'));
  await age(join(bareRemoval, 'tsugimori.db'), 40);
  const mixed = join(data, 'backups', 'manual');
  await sqliteFile(join(mixed, 'copy.db'));
  await write(join(mixed, 'README'), 'kept by hand');
  await age(join(mixed, 'copy.db'), 40);
  await write(join(data, 'backups', 'notes.txt'), 'not a database');
  return workspace;
}

function migrate(workspace: string, logs: Parameters<Logger>[0][] = []) {
  return migrateWorkspaceLayout(workspace, {
    log: (entry) => logs.push(entry),
    openStore: (path) => new SqliteStore(path),
  });
}

test('an old workspace moves to the new layout with history, schedules, owners, allowlists and stickers intact', async (t) => {
  const workspace = await oldWorkspace(t);
  const data = join(workspace, 'data');
  const logs: Parameters<Logger>[0][] = [];
  await migrate(workspace, logs);
  assert.ok(logs.some(({ event }) => event === 'workspace.layout_migrated'));

  // Configuration.
  const text = await readFile(join(workspace, 'tsugimori.json'), 'utf8');
  const config = parseConfig(text, kinds);
  assert.deepEqual(
    config.platforms.map(({ id }) => id),
    [telegram.id, line.id, teams.id],
  );
  assert.deepEqual(config.owner, { [telegram.id]: ['42'], line: ['U1'] });
  assert.equal(
    config.platforms[0]?.tokenEnv,
    credentialKey('TELEGRAM_BOT_TOKEN', telegram.id),
  );
  assert.equal(
    config.platforms[1]?.secretEnv,
    credentialKey('LINE_CHANNEL_SECRET', line.id),
  );
  assert.ok(!text.includes(telegram.old));

  // Per-instance files.
  assert.deepEqual(
    JSON.parse(
      await readFile(
        join(platformHome(workspace, telegram.id), 'credentials.json'),
        'utf8',
      ),
    ),
    { [credentialKey('TELEGRAM_BOT_TOKEN', telegram.id)]: '1:token' },
  );
  assert.deepEqual(
    Object.keys(
      JSON.parse(
        await readFile(
          join(platformHome(workspace, line.id), 'credentials.json'),
          'utf8',
        ),
      ),
    ).sort(),
    [
      credentialKey('LINE_CHANNEL_ACCESS_TOKEN', line.id),
      credentialKey('LINE_CHANNEL_SECRET', line.id),
    ],
  );
  const adapters = join(data, 'adapters');
  assert.deepEqual((await readdir(adapters)).sort(), [
    line.id,
    teams.id,
    telegram.id,
  ]);
  assert.deepEqual(
    (await readdir(join(adapters, telegram.id, 'media'))).sort(),
    [mediaToken, mediaToken + '.json'],
  );
  assert.deepEqual((await readdir(join(adapters, line.id, 'media'))).sort(), [
    lineToken,
    lineToken + '.json',
  ]);
  assert.deepEqual(await readdir(join(adapters, line.id, 'state')), [
    'postbacks.json',
  ]);
  for (const id of [telegram.id, line.id, teams.id])
    for (const path of [join(adapters, id), platformHome(workspace, id)])
      assert.equal((await lstat(path)).mode & 0o777, 0o700, path);
  // Teams keeps its login without signing in again.
  const [login] = await teamsChecks({
    entry: config.platforms[2]!,
    workspace,
  } as Parameters<typeof teamsChecks>[0]);
  assert.equal(login?.login, 'signed-in');

  // Only the new layout remains.
  assert.deepEqual((await readdir(workspace)).sort(), [
    'agents',
    'chats',
    'data',
    'memory',
    'permissions.json',
    'platform-guides',
    'tsugimori.json',
  ]);

  // Agent IDs use `-` instead of `:` in the configuration and files.
  assert.deepEqual(
    config.agents.map(({ id }) => id),
    [agent.id],
  );
  assert.equal(config.defaultAgent, agent.id);
  assert.equal(config.approvals?.review?.agent, agent.id);
  assert.equal(config.replyReview?.agent, agent.id);
  assert.equal(
    config.agents[0]?.options?.tokenEnv,
    credentialKey('CLAUDE_TOKEN', agent.id),
  );
  assert.equal(
    config.agents[0]?.options?.claudeHome,
    `agents/${agent.id}/home`,
  );
  assert.deepEqual(await readdir(join(workspace, 'agents')), [agent.id]);
  assert.deepEqual(
    JSON.parse(
      await readFile(
        join(workspace, 'agents', agent.id, 'home', 'credentials.json'),
        'utf8',
      ),
    ),
    { [credentialKey('CLAUDE_TOKEN', agent.id)]: 'token' },
  );

  // Managed Codex releases live in the installation runtime.
  const installed = join(workspace, '..', 'runtime', 'codex');
  assert.deepEqual((await readdir(installed)).sort(), ['1.0.0', '1.2.3']);
  assert.equal(
    await readFile(join(installed, '1.0.0', 'bin', 'codex'), 'utf8'),
    '1.0.0',
    'An installed version is kept; the workspace copy is deleted',
  );
  assert.equal(
    (await lstat(join(installed, '1.2.3', 'bin', 'codex'))).mode & 0o777,
    0o700,
  );
  assert.ok(
    logs.some(({ event }) => event === 'workspace.codex_runtime_moved'),
  );
  for (const path of ['platforms', 'hosted-media', 'platform-line', '.remove'])
    await missing(join(data, path));
  assert.equal(
    await readFile(join(workspace, 'platform-guides', 'telegram.md'), 'utf8'),
    'Telegram rules',
  );

  // Chat folders, person files and permission keys use one encoding.
  assert.deepEqual((await readdir(join(workspace, 'chats'))).sort(), [
    teams.id,
    telegram.id,
    '~work',
  ]);
  const teamsDir = join(workspace, 'chats', teams.id, '19%3Aabc%40thread.v2');
  assert.deepEqual(await readdir(join(teamsDir, 'memory', 'people')), [
    '8%3Alive%3Aann.md',
  ]);
  const telegramChat = join(workspace, 'chats', telegram.id, '-100');
  assert.equal(
    await readFile(join(telegramChat, 'memory', 'chat.md'), 'utf8'),
    // The memory step then puts the unsectioned bullets under To sort.
    '## To sort\n- Group fact\n',
  );
  assert.deepEqual(
    JSON.parse(
      await readFile(join(telegramChat, '.config', 'permissions.json'), 'utf8'),
    ),
    { grants: [{ user: 'telegram-main:7', items: ['/status', 'schedules'] }] },
  );
  assert.equal(
    await readFile(
      join(workspace, 'chats', '~work', '1', 'memory', 'chat.md'),
      'utf8',
    ),
    '## To sort\n- Ticket fact (2026-12-04, msg telegram-main/-100/1)\n',
  );
  // The settings file step runs after the layout step.
  assert.deepEqual(
    JSON.parse(
      await readFile(join(telegramChat, '.config', 'settings.json'), 'utf8'),
    ),
    { agent: { id: agent.id, model: 'opus' } },
  );
  await assert.rejects(readFile(join(telegramChat, '.config', 'agents.json')), {
    code: 'ENOENT',
  });
  assert.deepEqual(
    JSON.parse(await readFile(join(workspace, 'permissions.json'), 'utf8')),
    { grants: [{ user: 'telegram-main:7', items: ['/model'] }] },
  );
  assert.equal(
    await readFile(join(workspace, 'memory', 'global.md'), 'utf8'),
    '## To sort\n' +
      '- Agent birthday (2026-12-02, msg 42, chat telegram-main/-100)\n' +
      '- Agent likes tea (2026-12-03, msg m1, chat teams-personal-a1b2c3/19%3Aabc%40thread.v2)\n',
  );

  // Database rows.
  const store = new SqliteStore(join(data, 'tsugimori.db'));
  try {
    assert.ok(store.dataMigrationApplied(workspaceLayoutMigration));
    assert.ok(store.dataMigrationApplied('chat-settings-file'));
    assert.ok(store.dataMigrationApplied('memory-sections'));
    const chat = { adapterId: telegram.id, chatId: '-100' };
    assert.equal(store.getChat(chat)?.allowlisted, true);
    assert.equal(
      store.getMessage(chat, '1')?.text,
      'Ask telegram:main about it',
      'Message text stays original',
    );
    assert.equal(
      store.getMessage({ adapterId: teams.id, chatId: teamsChat }, 'm1')?.text,
      'Hello',
    );
    assert.equal(store.getSchedule('reminder')?.adapterId, telegram.id);
    assert.equal(store.getOwner(telegram.id), '42');
    assert.equal(store.getOwner(telegram.old), undefined);
    assert.ok(
      store.getMessage(
        { adapterId: '~work', chatId: '1' },
        'telegram-main/-100/1',
      ),
    );
    assert.deepEqual(
      store.getSetupRun(JSON.stringify(['add', 'agent', 'helper']))?.draft
        .startedBy,
      { adapterId: telegram.id, userId: '42' },
    );
    assert.equal(store.getChat(chat)?.agentId, agent.id);
    assert.equal(
      store.getSetupRun(JSON.stringify(['add', 'agent', agent.id]))?.draft.entry
        .id,
      agent.id,
    );

    // The operator's grant still authorizes the schedule under the new ID.
    const schedule = store.getSchedule('operator-reminder');
    assert.equal(schedule?.status, 'active');
    const operators = new Operators({
      log: () => {},
      isOwner: ({ userId }) => userId === '42',
      platformUsers: (id) => (id === telegram.id ? {} : undefined),
      workspace,
    });
    const grantId = schedule?.operatorMutation?.deliveryGrant;
    assert.ok(grantId);
    assert.equal(operators.grant(chat, '7', 'schedules', grantId), grantId);
  } finally {
    store.close();
  }
  assert.ok(
    logs.some(
      ({ event, reason }) =>
        event === 'workspace.layout_sessions_reset' &&
        reason?.includes(`${teams.id}/${teamsChat}`),
    ),
  );
  const db = new DatabaseSync(join(data, 'tsugimori.db'), { readOnly: true });
  try {
    assert.deepEqual(
      {
        ...db.prepare('SELECT source_adapter_id AS id FROM sticker_sets').get(),
      },
      { id: telegram.id },
    );
    for (const table of ['chats', 'messages', 'users', 'schedules', 'owners'])
      assert.equal(
        db
          .prepare(
            `SELECT count(*) AS n FROM ${table} WHERE adapter_id IN (?, ?, ?)`,
          )
          .get(telegram.old, line.old, teams.old)?.n,
        0,
        table,
      );
    assert.equal(
      db.prepare('SELECT count(*) AS n FROM agent_sessions').get()?.n,
      0,
      'The moved chat starts a new session',
    );
    assert.deepEqual(
      {
        ...db
          .prepare(
            'SELECT count(*) AS n FROM chats WHERE agent_id = ? OR session_agent_id = ?',
          )
          .get(agent.old, agent.old),
      },
      { n: 0 },
    );
  } finally {
    db.close();
  }

  // Backups: ten plain database backups stay. The pre-migration copy, removal
  // backups and directories with other files are never pruned.
  const backups = (await readdir(join(data, 'backups'))).sort();
  const kept = [
    'manual',
    'notes.txt',
    'remove-agent-old-2',
    'remove-platform-old-1',
    'workspace-layout',
  ];
  for (const name of kept) assert.ok(backups.includes(name), name);
  assert.equal(backups.filter((name) => !kept.includes(name)).length, 10);
  assert.deepEqual(await readdir(join(data, 'backups', 'workspace-layout')), [
    'tsugimori.db',
  ]);
  assert.ok(backups.includes('tsugimori.db.bak'));
  for (const name of ['update-0', 'update-1'])
    assert.ok(!backups.includes(name), name);
  assert.ok(backups.includes('update-2'));

  // A later start does nothing.
  const before = logs.length;
  await migrate(workspace, logs);
  assert.equal(logs.length, before);
});

test('a failed migration logs the error in full, keeps the old configuration and completes on the next start', async (t) => {
  const workspace = await oldWorkspace(t);
  // The conflict stops the run after the database, files and credentials moved.
  const conflict = join(workspace, 'platform-guides', 'telegram.md');
  await write(conflict, 'Newer rules');
  const logs: Parameters<Logger>[0][] = [];
  await assert.rejects(migrate(workspace, logs), /Both .* exist/);
  const failure = logs.find(
    ({ event }) => event === 'workspace.layout_migration_failed',
  );
  assert.equal(failure?.level, 'error');
  assert.match(failure?.error ?? '', /Both .*telegram\.md.* exist/);
  assert.match(failure?.error ?? '', /\n\s+at /, 'The stack is recorded');
  assert.match(
    await readFile(join(workspace, 'tsugimori.json'), 'utf8'),
    /telegram:main/,
  );
  // Retries reuse the one pre-migration backup and prune nothing.
  await assert.rejects(migrate(workspace, logs), /Both .* exist/);
  const backups = join(workspace, 'data', 'backups');
  assert.deepEqual(await readdir(join(backups, 'workspace-layout')), [
    'tsugimori.db',
  ]);
  for (let n = 0; n < 11; n++)
    await lstat(join(backups, `update-${n}`, 'before.db'));
  assert.ok(!logs.some(({ event }) => event === 'workspace.backups_pruned'));

  await rm(conflict);
  await migrate(workspace, logs);
  assert.ok(logs.some(({ event }) => event === 'workspace.backups_pruned'));
  assert.equal(
    await readFile(join(workspace, 'platform-guides', 'telegram.md'), 'utf8'),
    'Telegram rules',
  );
  assert.ok(logs.some(({ event }) => event === 'workspace.layout_migrated'));
  const config = parseConfig(
    await readFile(join(workspace, 'tsugimori.json'), 'utf8'),
    kinds,
  );
  assert.deepEqual(
    config.platforms.map(({ id }) => id),
    [telegram.id, line.id, teams.id],
  );
  assert.equal(
    config.platforms[0]?.tokenEnv,
    credentialKey('TELEGRAM_BOT_TOKEN', telegram.id),
  );
  assert.equal(
    config.platforms[1]?.tokenEnv,
    credentialKey('LINE_CHANNEL_ACCESS_TOKEN', line.id),
  );
  const store = new SqliteStore(join(workspace, 'data', 'tsugimori.db'));
  try {
    assert.equal(store.getOwner(telegram.id), '42');
    assert.equal(
      store.getChat({ adapterId: telegram.id, chatId: '-100' })?.allowlisted,
      true,
    );
  } finally {
    store.close();
  }
  await missing(join(workspace, 'data', 'platforms'));
});

test('a database restored from before the migration converges on the next start', async (t) => {
  const workspace = await oldWorkspace(t);
  const data = join(workspace, 'data');
  await migrate(workspace);
  assert.deepEqual(
    JSON.parse(
      await readFile(join(data, 'migrations', 'workspace-layout.json'), 'utf8'),
    ),
    {
      renames: {
        [telegram.old]: telegram.id,
        [line.old]: line.id,
        [teams.old]: teams.id,
      },
      agents: { [agent.old]: agent.id },
      databaseRenamesStarted: true,
    },
  );

  // A rollback puts back only the database; the files stay converted.
  const database = join(data, 'tsugimori.db');
  for (const suffix of ['-wal', '-shm'])
    await rm(database + suffix, { force: true });
  await copyFile(
    join(data, 'backups', 'workspace-layout', 'tsugimori.db'),
    database,
  );
  let store = new SqliteStore(database);
  try {
    assert.ok(!store.dataMigrationApplied(workspaceLayoutMigration));
    assert.equal(store.getOwner(telegram.old), '42');
  } finally {
    store.close();
  }
  // The earlier build ran on the converted layout and created directories
  // in its places under the new IDs; they merge into the new layout.
  const otherToken = 'c'.repeat(32);
  await write(
    join(data, 'hosted-media', `adapter-${line.id}`, otherToken),
    'later line media',
  );
  await write(
    join(data, 'platforms', telegram.id, 'home', 'session.json'),
    '{}',
  );

  const logs: Parameters<Logger>[0][] = [];
  await migrate(workspace, logs);
  assert.ok(logs.some(({ event }) => event === 'workspace.layout_migrated'));
  assert.deepEqual(
    (await readdir(join(data, 'adapters', line.id, 'media'))).sort(),
    [lineToken, lineToken + '.json', otherToken],
  );
  assert.deepEqual(
    (await readdir(platformHome(workspace, telegram.id))).sort(),
    ['credentials.json', 'session.json'],
  );
  for (const path of ['platforms', 'hosted-media'])
    await missing(join(data, path));
  store = new SqliteStore(database);
  try {
    assert.ok(store.dataMigrationApplied(workspaceLayoutMigration));
    assert.equal(store.getOwner(telegram.id), '42');
    assert.equal(store.getOwner(telegram.old), undefined);
    const chat = { adapterId: telegram.id, chatId: '-100' };
    assert.equal(store.getChat(chat)?.allowlisted, true);
    assert.equal(store.getChat(chat)?.agentId, agent.id);
    assert.equal(store.getSchedule('reminder')?.adapterId, telegram.id);
    assert.equal(
      store.getMessage({ adapterId: teams.id, chatId: teamsChat }, 'm1')?.text,
      'Hello',
    );
  } finally {
    store.close();
  }
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    for (const table of ['chats', 'messages', 'users', 'schedules', 'owners'])
      assert.equal(
        db
          .prepare(
            `SELECT count(*) AS n FROM ${table} WHERE adapter_id IN (?, ?, ?)`,
          )
          .get(telegram.old, line.old, teams.old)?.n,
        0,
        table,
      );
  } finally {
    db.close();
  }
  parseConfig(await readFile(join(workspace, 'tsugimori.json'), 'utf8'), kinds);
});

test('each attempt backs up the database again while its renames have not started', async (t) => {
  const workspace = await oldWorkspace(t);
  const data = join(workspace, 'data');
  const database = join(data, 'tsugimori.db');
  const backup = join(data, 'backups', 'workspace-layout', 'tsugimori.db');
  const savedMap = join(data, 'migrations', 'workspace-layout.json');
  // Rows already under the new ID make the database renames roll back.
  const inbound = (adapterId: string, chatId: string) => {
    const store = new SqliteStore(database);
    try {
      store.recordInbound(
        { adapterId, chatId, kind: 'group', title: null },
        { adapterId, userId: '7', display: null },
        {
          adapterId,
          chatId,
          messageId: '1',
          direction: 'inbound',
          userId: '7',
          text: 'Hi',
          raw: null,
          replyTo: null,
          threadId: null,
        },
      );
    } finally {
      store.close();
    }
  };
  inbound(telegram.id, '-100');
  await assert.rejects(migrate(workspace));
  assert.equal(
    JSON.parse(await readFile(savedMap, 'utf8')).databaseRenamesStarted,
    false,
    'The first rename transaction rolled back, so the marker is cleared',
  );
  await lstat(backup);

  // The earlier build keeps running and records more before the next start.
  const db = new DatabaseSync(database);
  for (const table of ['chats', 'messages', 'users'])
    db.prepare(`DELETE FROM ${table} WHERE adapter_id = ?`).run(telegram.id);
  db.close();
  inbound(telegram.old, '-200');

  await migrate(workspace);
  assert.equal(
    JSON.parse(await readFile(savedMap, 'utf8')).databaseRenamesStarted,
    true,
  );
  const copy = new DatabaseSync(backup, { readOnly: true });
  try {
    assert.deepEqual(
      {
        ...copy
          .prepare('SELECT adapter_id AS id FROM chats WHERE chat_id = ?')
          .get('-200'),
      },
      { id: telegram.old },
      'The backup is the database right before the renames',
    );
  } finally {
    copy.close();
  }
  await missing(backup + '.partial');
});

test('a failure after the first database commit keeps the pre-migration backup', async (t) => {
  const workspace = await oldWorkspace(t);
  const data = join(workspace, 'data');
  const backup = join(data, 'backups', 'workspace-layout', 'tsugimori.db');
  const savedMap = join(data, 'migrations', 'workspace-layout.json');
  const crash = new Error('Killed after the platform renames committed');
  let failing = true;
  await assert.rejects(
    migrateWorkspaceLayout(workspace, {
      log: () => {},
      openStore: (path) =>
        Object.assign(new SqliteStore(path), {
          renameAgents() {
            if (failing) throw crash;
            return {};
          },
        }),
    }),
    crash,
  );
  assert.equal(
    JSON.parse(await readFile(savedMap, 'utf8')).databaseRenamesStarted,
    true,
  );
  const oldOwner = (path: string) => {
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      return db
        .prepare('SELECT count(*) AS n FROM owners WHERE adapter_id = ?')
        .get(telegram.old)?.n;
    } finally {
      db.close();
    }
  };
  assert.equal(
    oldOwner(join(data, 'tsugimori.db')),
    0,
    'The platform renames committed',
  );
  assert.equal(oldOwner(backup), 1);

  failing = false;
  const logs: Parameters<Logger>[0][] = [];
  await migrate(workspace, logs);
  assert.ok(logs.some(({ event }) => event === 'workspace.layout_migrated'));
  assert.ok(
    !logs.some(({ event }) => event === 'workspace.layout_backup'),
    'The backup is not taken again',
  );
  assert.equal(oldOwner(backup), 1, 'The backup is still pre-migration');
});

test('the migration keeps Codex releases in the workspace when the installation runtime is not writable', async (t) => {
  const workspace = await oldWorkspace(t);
  const root = join(workspace, '..');
  // A file where the installation's runtime/ directory would be.
  await rm(join(root, 'runtime'), { recursive: true, force: true });
  await writeFile(join(root, 'runtime'), '');
  const logs: Parameters<Logger>[0][] = [];
  await migrate(workspace, logs);
  assert.ok(logs.some(({ event }) => event === 'workspace.layout_migrated'));
  const legacy = join(workspace, 'runtime', 'codex');
  assert.deepEqual((await readdir(legacy)).sort(), ['1.0.0', '1.2.3']);
  const kept = logs.filter(
    ({ event }) => event === 'workspace.codex_runtime_kept',
  );
  assert.deepEqual(kept.map(({ target }) => target).sort(), [
    join(legacy, '1.0.0'),
    join(legacy, '1.2.3'),
  ]);
  for (const { error, level } of kept) {
    assert.equal(level, 'warn');
    assert.match(error ?? '', /ENOTDIR|EEXIST/);
    assert.match(error ?? '', /\n\s+at /, 'The full error has its stack');
  }
});

test('agent path options into agents/<old>/ follow the move in their own form', async (t) => {
  const workspace = await oldWorkspace(t);
  const path = join(workspace, 'tsugimori.json');
  const config = JSON.parse(await readFile(path, 'utf8'));
  const absolute = join(workspace, 'agents', agent.old, 'cache');
  Object.assign(config.agents[0].options, {
    claudeHome: `./agents/${agent.old}/home`,
    codexHome: absolute,
    otherHome: `agents/${agent.old}`,
    outside: '/srv/agents/' + agent.old,
  });
  await writeFile(path, JSON.stringify(config));
  await migrate(workspace);
  const options = JSON.parse(await readFile(path, 'utf8')).agents[0].options;
  assert.equal(options.claudeHome, `./agents/${agent.id}/home`);
  assert.equal(options.codexHome, join(workspace, 'agents', agent.id, 'cache'));
  assert.equal(options.otherHome, `agents/${agent.id}`);
  assert.equal(options.outside, '/srv/agents/' + agent.old);
});

test('platform IDs from earlier releases become <kind>-<name>', () => {
  for (const [id, kind, expected] of [
    ['telegram:main', 'telegram', 'telegram-main'],
    ['5d1dc2', 'line', 'line-5d1dc2'],
    ['LINE-6cfb83', 'line', 'line-6cfb83'],
    ['Line:shop', 'line', 'line-shop'],
    ['e05404109:52', 'teams-personal', 'teams-personal-e05404109-52'],
    ['line-5d1dc2', 'line', 'line-5d1dc2'],
  ] as const)
    assert.equal(migratedPlatformId(id, kind), expected, id);
});

test('an earlier LINE ID that starts with its kind in capitals keeps only its name', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'tsugimori-layout-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  await write(
    join(workspace, 'tsugimori.json'),
    JSON.stringify({
      owner: {},
      storage: { kind: 'sqlite', path: 'data/tsugimori.db' },
      platforms: [
        { id: 'LINE-6cfb83', kind: 'line' },
        { id: 'line-6cfb83', kind: 'line' },
      ],
      agents: [],
    }),
  );
  await assert.rejects(
    migrate(workspace),
    /"line-6cfb83" and "LINE-6cfb83" both become "line-6cfb83"|"LINE-6cfb83" and "line-6cfb83" both become "line-6cfb83"/,
  );
});

test('commands other than start ask to start the gateway once on an earlier layout', async (t) => {
  const workspace = await oldWorkspace(t);
  await assert.rejects(
    requireCurrentWorkspaceLayout(workspace),
    (error) =>
      error instanceof SetupError && /tsugimori start/.test(error.message),
  );
  const config = join(workspace, 'tsugimori.json');
  const value = JSON.parse(await readFile(config, 'utf8'));
  await writeFile(config, JSON.stringify({ ...value, locale: 'zh-TW' }));
  await assert.rejects(requireCurrentWorkspaceLayout(workspace), /轉換工作區/);
  await migrate(workspace);
  await requireCurrentWorkspaceLayout(workspace);
});

test('the migration refuses to run while a gateway of an earlier release answers', async (t) => {
  const workspace = await oldWorkspace(t);
  const socket = join(workspace, 'data', '.remove', 'gateway.sock');
  await rm(socket);
  const server = createServer((connection) => connection.end());
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const logs: Parameters<Logger>[0][] = [];
  await assert.rejects(
    migrate(workspace, logs),
    (error) =>
      error instanceof SetupError && /earlier release/.test(error.message),
  );
  assert.ok(
    logs.some(({ event }) => event === 'workspace.layout_migration_failed'),
  );
  assert.match(
    await readFile(join(workspace, 'tsugimori.json'), 'utf8'),
    /telegram:main/,
  );
  await lstat(join(workspace, 'data', 'platforms'));
  await missing(join(workspace, 'data', 'backups', 'workspace-layout'));
});

test('the live database stays in place when its path reaches data/ another way', async (t) => {
  const workspace = await oldWorkspace(t);
  const alias = await mkdtemp(join(tmpdir(), 'tsugimori-alias-'));
  t.after(() => rm(alias, { recursive: true, force: true }));
  await symlink(workspace, join(alias, 'workspace'));
  const config = join(workspace, 'tsugimori.json');
  const value = JSON.parse(await readFile(config, 'utf8'));
  value.storage.path = join(alias, 'workspace', 'data', 'tsugimori.db');
  await writeFile(config, JSON.stringify(value));
  // A copy that another process may have open, with its write-ahead log.
  const open = join(workspace, 'data', 'other.db');
  await sqliteFile(open);
  await writeFile(open + '-wal', '');

  await migrate(workspace);
  const store = new SqliteStore(join(workspace, 'data', 'tsugimori.db'));
  try {
    assert.ok(store.dataMigrationApplied(workspaceLayoutMigration));
    assert.equal(store.getOwner(telegram.id), '42');
  } finally {
    store.close();
  }
  await lstat(open);
  await missing(join(workspace, 'data', 'backups', 'other.db'));
});

test('a single exec.kind becomes a one-item list once, keeping exactly that backend', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'tsugimori-exec-kind-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const config = join(workspace, 'tsugimori.json');
  await writeFile(
    config,
    JSON.stringify({ exec: { kind: 'podman', network: { mode: 'strict' } } }),
  );
  await assert.rejects(
    requireCurrentWorkspaceLayout(workspace),
    (error) =>
      error instanceof SetupError && /tsugimori start/.test(error.message),
  );
  const logs: Parameters<Logger>[0][] = [];
  const run = () =>
    migrateExecKindList(workspace, {
      log: (entry) => logs.push(entry),
      openStore: (path) => new SqliteStore(path),
    });
  await run();
  const migrated = JSON.parse(await readFile(config, 'utf8'));
  assert.deepEqual(migrated.exec, {
    kind: ['podman'],
    network: { mode: 'strict' },
  });
  assert.deepEqual(parseConfig(JSON.stringify(migrated)).exec?.kind, [
    'podman',
  ]);
  assert.deepEqual(
    logs.map(({ event, kind }) => ({ event, kind })),
    [{ event: 'workspace.exec_kind_migrated', kind: 'podman' }],
  );
  await requireCurrentWorkspaceLayout(workspace);
  const store = new SqliteStore(join(workspace, 'data', 'tsugimori.db'));
  try {
    assert.ok(store.dataMigrationApplied(execKindListMigration));
  } finally {
    store.close();
  }

  // Recorded: a later run leaves the file alone.
  await writeFile(config, JSON.stringify({ exec: { kind: 'local-sandbox' } }));
  await run();
  assert.equal(
    JSON.parse(await readFile(config, 'utf8')).exec.kind,
    'local-sandbox',
  );
});

test('Claude agent versions move to the plugin cliVersion once; Codex keeps its version', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'tsugimori-claude-cli-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const config = join(workspace, 'tsugimori.json');
  await writeFile(
    config,
    JSON.stringify({
      defaultAgent: 'claude-b',
      agents: [
        { id: 'claude-a', kind: 'claude-sdk', version: '2.1.300' },
        { id: 'claude-b', kind: 'claude-sdk', version: '2.1.352' },
        { id: 'codex', kind: 'codex', version: '0.50.0' },
      ],
    }),
  );
  await assert.rejects(
    requireCurrentWorkspaceLayout(workspace),
    (error) =>
      error instanceof SetupError && /tsugimori start/.test(error.message),
  );
  const logs: Parameters<Logger>[0][] = [];
  const run = () =>
    migrateClaudeCliVersion(workspace, {
      log: (entry) => logs.push(entry),
      openStore: (path) => new SqliteStore(path),
    });
  await run();
  const migrated = JSON.parse(await readFile(config, 'utf8'));
  // The default agent's value wins; Codex's version still pins its CLI.
  assert.deepEqual(migrated.agents, [
    { id: 'claude-a', kind: 'claude-sdk' },
    { id: 'claude-b', kind: 'claude-sdk' },
    { id: 'codex', kind: 'codex', version: '0.50.0' },
  ]);
  assert.deepEqual(migrated.plugins, {
    'agent-claude-sdk': { cliVersion: '2.1.352' },
  });
  assert.deepEqual(
    logs.map(({ event, reason }) => ({ event, reason })),
    [{ event: 'workspace.claude_cli_version_migrated', reason: '2.1.352' }],
  );
  await requireCurrentWorkspaceLayout(workspace);
  const store = new SqliteStore(join(workspace, 'data', 'tsugimori.db'));
  try {
    assert.ok(store.dataMigrationApplied(claudeCliVersionMigration));
  } finally {
    store.close();
  }
  // Recorded: a later run leaves the file alone.
  const later = JSON.stringify({
    agents: [{ id: 'codex', kind: 'codex', version: '0.51.0' }],
  });
  await writeFile(config, later);
  await run();
  assert.equal(await readFile(config, 'utf8'), later);
});

test('without Claude agent versions the migration changes nothing', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'tsugimori-claude-cli-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const config = join(workspace, 'tsugimori.json');
  const text = JSON.stringify({
    agents: [{ id: 'claude', kind: 'claude-sdk' }],
  });
  await writeFile(config, text);
  await migrateClaudeCliVersion(workspace, {
    log: () => {},
    openStore: (path) => new SqliteStore(path),
  });
  assert.equal(await readFile(config, 'utf8'), text);
});
