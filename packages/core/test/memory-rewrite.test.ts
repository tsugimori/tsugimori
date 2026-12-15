import type { AgentRequest, ChatRef, ToolContext } from '@tsugimori/plugin-sdk';
import type { ChatRecord, Store } from '@tsugimori/storage';
import type { SqliteStore } from '@tsugimori/storage-sqlite';

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';

import type { MemoryPass } from '../src/memory.ts';

import { maskedDataDirs } from '../../runner/src/backends.ts';
import { spoken } from '../src/background-memory.ts';
import { sandboxSpec } from '../src/executions.ts';
import { migrateMemorySections } from '../src/memory-sections-migration.ts';
import { Memory, memorySnapshotDirectory } from '../src/memory.ts';
import { humanMemoryMetadata } from './fixtures/gateway-helpers.ts';
import {
  adapterId,
  chat,
  fixture,
  inbound,
  until,
} from './fixtures/gateway.ts';

const run = promisify(execFile);

function pathWithin(parent: string, path: string) {
  const inner = relative(parent, path);
  return inner !== '..' && !inner.startsWith('../') && !isAbsolute(inner);
}
const now = Date.UTC(2026, 11, 14, 17);

async function workspace(t: TestContext) {
  const path = await mkdtemp(join(tmpdir(), 'tsugimori-memory-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

const chatDirectory = (root: string, ref: ChatRef = chat) =>
  join(root, 'chats', ref.adapterId, ref.chatId);
const chatFile = (root: string) =>
  join(chatDirectory(root), 'memory', 'chat.md');

async function write(path: string, content: string) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
}

function record(ref: ChatRef = chat): ChatRecord {
  return {
    ...ref,
    kind: 'group',
    title: null,
    incognitoId: null,
  } as unknown as ChatRecord;
}

/** A Memory over a temporary workspace with a store that knows one chat. */
function memory(
  root: string,
  { timezone = 'UTC', locale = 'zh-TW' as const } = {},
) {
  const forgets: string[] = [];
  const invalidated: string[] = [];
  const store = {
    resolveChat: (ref: ChatRef) => ref,
    getChat: (ref: ChatRef) => record(ref),
    listChats: () => [record()],
    setMemoryForget: (_ref: ChatRef, key: string) => forgets.push(key),
  } as unknown as Store;
  return {
    forgets,
    invalidated,
    memory: new Memory({
      invalidate: (ref) => invalidated.push(ref.chatId),
      isOwner: ({ userId }) => userId === 'owner',
      locale: () => locale,
      log: () => {},
      now: () => now,
      redact: (text) => text,
      store,
      timezone: () => timezone,
      workspace: root,
    }),
  };
}

const turn = (messageId: string, userId = 'owner') => ({
  canManage: () => true,
  chat,
  isAbout: () => true,
  isOwner: () => userId === 'owner',
  source: { chat, messageId, seq: 1, time: now, userId },
});

const context = (t: TestContext): ToolContext => ({
  chat,
  principal: { adapterId, userId: 'owner' },
  signal: t.signal,
  taskId: 'task',
});

const tool = (m: Memory, name: string, owner = turn('m1')) =>
  m.tools(owner).find((entry) => entry.name === `memory.${name}`)!;

test('a dated bullet is deleted after its date in the workspace time zone', async (t) => {
  const root = await workspace(t);
  const notes =
    '## 進行中的事\n- 去沖繩（到 2026-12-14） (2026-12-10, msg a)\n- 每週五聚餐 (2026-12-10, msg b)\n';
  await write(chatFile(root), notes);
  // 17:00 UTC on 2026-12-14 is still the 14th in UTC.
  const utc = memory(root, { timezone: 'UTC' }).memory;
  assert.match(JSON.stringify(await utc.context(chat)), /去沖繩/u);
  assert.equal(await readFile(chatFile(root), 'utf8'), notes);
  // It is already the 15th in Taipei, so the bullet expired.
  const taipei = memory(root, { timezone: 'Asia/Taipei' }).memory;
  const blocks = JSON.stringify(await taipei.context(chat));
  assert.doesNotMatch(blocks, /去沖繩/u);
  assert.match(blocks, /每週五聚餐/u);
  for (let i = 0; i < 100; i++) {
    if (!(await readFile(chatFile(root), 'utf8')).includes('去沖繩')) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(
    await readFile(chatFile(root), 'utf8'),
    '## 進行中的事\n- 每週五聚餐 (2026-12-10, msg b)\n',
  );
  // The removal is in the chat's Git history.
  let log = '';
  for (let i = 0; i < 100 && !log; i++) {
    log = await run('git', ['log', '--format=%s'], {
      cwd: chatDirectory(root),
    }).then(
      ({ stdout }) => stdout,
      () => '',
    );
    if (!log) await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.match(log, /Update chat memory/u);
});

test('a save during a rewrite is kept: the rewrite starts again from the current file', async (t) => {
  const root = await workspace(t);
  await write(
    chatFile(root),
    '## 其他背景\n- 小明家的狗叫小黑，小明家的照片衣服很好看，小明下週四出發 (2026-12-01, msg old)\n',
  );
  const { memory: m } = memory(root);
  const files = await m.passFiles(chat, { global: false, notes: true });
  const pass: MemoryPass = {
    chat: record(),
    current: () => true,
    files,
    messageId: 'batch',
    sources: new Map(),
  };
  // An addressed turn saves while the pass works.
  await tool(m, 'save').run(
    { scope: 'chat', text: '小美 12/20 生日' },
    context(t),
  );
  const rewrite = m.rewriteTool(pass);
  await assert.rejects(
    rewrite.run(
      {
        files: [
          {
            file: 'chat.md',
            sections: { people: [{ text: '小明家的狗叫小黑', from: [1] }] },
          },
        ],
      },
      context(t),
    ),
    /changed while you were consolidating.*小美 12\/20 生日/su,
  );
  assert.match(await readFile(chatFile(root), 'utf8'), /小美 12\/20 生日/u);
  // The current version's ids: 1 is the old bullet, 2 the saved one.
  assert.deepEqual(
    await rewrite.run(
      {
        files: [
          {
            file: 'chat.md',
            sections: {
              people: [
                { text: '小明家的狗叫小黑', from: [1] },
                { text: '小美的生日是 12/20', from: [2] },
              ],
            },
          },
        ],
      },
      context(t),
    ),
    { files: { 'chat.md': 'changed' } },
  );
  assert.equal(
    await readFile(chatFile(root), 'utf8'),
    '## 人物與關係\n- 小明家的狗叫小黑 (2026-12-01, msg old)\n- 小美的生日是 12/20 (2026-12-14, msg m1)\n',
  );
  // An unchanged rewrite writes nothing.
  assert.deepEqual(
    await rewrite.run(
      {
        files: [
          {
            file: 'chat.md',
            sections: {
              people: [
                { text: '小明家的狗叫小黑', from: [1] },
                { text: '小美的生日是 12/20', from: [2] },
              ],
            },
          },
        ],
      },
      context(t),
    ),
    { files: { 'chat.md': 'unchanged' } },
  );
  // Every write is kept in the chat's Git history.
  const { stdout } = await run('git', ['log', '--format=%an'], {
    cwd: chatDirectory(root),
  });
  assert.deepEqual(stdout.trim().split('\n'), ['tsugimori', 'owner']);
});

test('a rewrite keeps sources and permissions: owner-only global notes, a person’s own statements', async (t) => {
  const root = await workspace(t);
  const { memory: m } = memory(root);
  const files = await m.passFiles(chat, {
    global: true,
    notes: true,
    people: ['alice'],
  });
  const source = (seq: number, userId: string) => ({
    chat,
    messageId: `msg-${seq}`,
    seq,
    time: now,
    userId,
  });
  const rewrite = m.rewriteTool({
    chat: record(),
    current: (seq) => seq !== 9,
    files,
    messageId: 'batch',
    sources: new Map([
      [1, source(1, 'owner')],
      [2, source(2, 'alice')],
      [9, source(9, 'alice')],
    ]),
  });
  const call = (file: string, entry: Record<string, unknown>) =>
    rewrite.run(
      { files: [{ file, sections: { background: [entry] } }] },
      context(t),
    );
  await assert.rejects(
    call('global.md', { text: 'Agent birthday is 01/22', sourceSeq: 2 }),
    /requires an owner source/u,
  );
  await assert.rejects(
    call('people/alice.md', { text: 'Likes tea', sourceSeq: 1 }),
    /must come from that person/u,
  );
  await assert.rejects(
    call('chat.md', { text: 'No source' }),
    /keeps a source/u,
  );
  await assert.rejects(
    call('chat.md', { text: 'Edited since', sourceSeq: 9 }),
    /not available/u,
  );
  await call('global.md', { text: 'Agent birthday is 01/22', sourceSeq: 1 });
  assert.equal(
    await readFile(join(root, 'memory', 'global.md'), 'utf8'),
    '## 其他背景\n- Agent birthday is 01/22 (2026-12-14, msg msg-1, chat fake-main/room)\n',
  );
});

test('legacy memory files move under the to-sort section unchanged and read and write normally', async (t) => {
  const root = await workspace(t);
  const legacy =
    '- 小明的女兒是小美 (2026-12-01, msg 1)\n- （3479） (2026-12-02, msg 2)\n';
  const global = '- Agent likes tea (2026-12-01, msg 1, chat fake-main/room)\n';
  const person = join(chatDirectory(root), 'memory', 'people', 'alice.md');
  await write(chatFile(root), legacy);
  await write(person, '- Likes tea (2026-12-01, msg 3)\n');
  await write(join(root, 'memory', 'global.md'), global);
  await run('git', ['init', '--quiet', chatDirectory(root)]);
  await migrateMemorySections(root, 'zh-TW', () => {});
  assert.equal(await readFile(chatFile(root), 'utf8'), `## 待整理\n${legacy}`);
  assert.equal(
    await readFile(join(root, 'memory', 'global.md'), 'utf8'),
    `## 待整理\n${global}`,
  );
  assert.equal(
    await readFile(person, 'utf8'),
    '## 待整理\n- Likes tea (2026-12-01, msg 3)\n',
  );
  const { stdout } = await run('git', ['log', '--format=%s'], {
    cwd: chatDirectory(root),
  });
  assert.match(stdout, /Update chat memory/u);
  // A second run changes nothing.
  await migrateMemorySections(root, 'zh-TW', () => {});
  assert.equal(await readFile(chatFile(root), 'utf8'), `## 待整理\n${legacy}`);

  const { memory: m } = memory(root);
  assert.match(JSON.stringify(await m.context(chat)), /小明的女兒是小美/u);
  await tool(m, 'save').run({ scope: 'chat', text: '每週五聚餐' }, context(t));
  assert.deepEqual(await tool(m, 'view').run({ scope: 'chat' }, context(t)), {
    sections: {
      待整理: [
        '小明的女兒是小美 (2026-12-01, msg 1)',
        '（3479） (2026-12-02, msg 2)',
        '每週五聚餐 (2026-12-14, msg m1)',
      ],
    },
  });
});

test('addressed save, edit and delete apply at once, and forgetting records the forget point', async (t) => {
  const root = await workspace(t);
  const { memory: m, forgets, invalidated } = memory(root);
  await tool(m, 'save').run(
    { scope: 'chat', text: 'Meets on Fridays' },
    context(t),
  );
  assert.match(await readFile(chatFile(root), 'utf8'), /Meets on Fridays/u);
  await tool(m, 'edit').run(
    { scope: 'chat', match: 'Meets on Fridays', text: 'Meets on Saturdays' },
    context(t),
  );
  assert.match(await readFile(chatFile(root), 'utf8'), /Meets on Saturdays/u);
  await tool(m, 'delete').run(
    { scope: 'chat', match: 'Meets on Saturdays' },
    context(t),
  );
  await assert.rejects(readFile(chatFile(root), 'utf8'), { code: 'ENOENT' });
  assert.deepEqual(forgets, ['chat']);
  assert.deepEqual(invalidated, ['room', 'room']);
});

test('the console view stays a flat list without source tags', async (t) => {
  const root = await workspace(t);
  await write(
    chatFile(root),
    '## 人物與關係\n- 小明的女兒是小美 (2026-12-01, msg 1)\n\n## 待整理\n- 每週五聚餐 (2026-12-02, msg 2)\n',
  );
  const { memory: m } = memory(root);
  assert.deepEqual((await m.view(chat, [])).chat, [
    '小明的女兒是小美',
    '每週五聚餐',
  ]);
});

test('batch rows: agent replies and work chat copies of other chats are not someone speaking', () => {
  const row = {
    at: null,
    direction: 'inbound' as const,
    messageId: 'm1',
    migratedFromChatId: '',
    recordedAt: 0,
    replyTo: null,
    revision: 0,
    seq: 1,
    text: 'hi',
    userId: 'alice',
  };
  const work = { adapterId: '~work', chatId: '148' };
  assert.equal(spoken(chat, row), true);
  assert.equal(spoken(chat, { ...row, direction: 'outbound' }), false);
  assert.equal(spoken(work, row), true);
  assert.equal(spoken(work, { ...row, messageId: 'line-main/C1/5764' }), false);
});

test('memory snapshots are out of reach of chat sandboxes and runner jobs', async (t) => {
  const root = await workspace(t);
  const snapshot = memorySnapshotDirectory(root, '2026-12-15T09-30-00Z');
  const spec = sandboxSpec(root, chatDirectory(root));
  assert.ok(
    spec.denyRead.some((denied) => pathWithin(denied, snapshot)),
    JSON.stringify(spec.denyRead),
  );
  assert.ok(!pathWithin(chatDirectory(root), snapshot));
  assert.ok(maskedDataDirs.includes('backups'));
});

/** The memory files a pass reads and the messages it gets. */
function passContext(request: AgentRequest) {
  return {
    files: request.context
      .filter(({ content }) => content.startsWith('Memory file '))
      .map(
        ({ content }) =>
          JSON.parse(content.slice('Memory file '.length)) as {
            file: string;
          },
      ),
    messages: request.context
      .filter(({ source }) => source === 'message')
      .map(({ content }) => JSON.parse(content) as Record<string, unknown>),
  };
}

function recordHuman(
  store: SqliteStore,
  messageId: string,
  text: string,
  replyTo: string | null = null,
) {
  return store.recordInbound(
    { ...chat, kind: 'group', title: null },
    { adapterId, userId: 'alice', display: 'Alice' },
    {
      ...chat,
      direction: 'inbound',
      messageId,
      userId: 'alice',
      replyTo,
      raw: null,
      threadId: null,
      text,
      metadata: humanMemoryMetadata,
    },
  )!;
}

function recordAgent(store: SqliteStore, messageId: string, text: string) {
  return store.recordOutbound({
    ...chat,
    direction: 'outbound',
    userId: null,
    messageId,
    replyTo: null,
    raw: null,
    threadId: null,
    text,
    metadata: { botMessage: true, forwarded: false },
  })!;
}

test('a batch of agent replies alone runs no pass and moves the cursor past it', async (t) => {
  const passes: AgentRequest[] = [];
  let last = 0;
  const f = await fixture(
    t,
    async function* (request) {
      if (request.purpose === 'memory') passes.push(request);
      yield { type: 'text.final', text: 'NO_REPLY: quiet' };
    },
    true,
    {
      now: () => Date.now() + 31 * 60_000,
      beforeStart: (store) => {
        recordHuman(store, 'baseline', 'Baseline');
        store.initializeMemoryCursor(chat);
        store.setAllowlisted(chat, true);
        recordAgent(store, 'reply-1', 'First agent reply');
        last = recordAgent(store, 'reply-2', 'Second agent reply');
      },
    },
  );
  await f.gateway.idle();
  assert.deepEqual(passes, []);
  assert.deepEqual(f.store.listChatTasks(chat), []);
  assert.equal(f.store.getChat(chat)?.memoryThroughSeq, last);
});

test('a pass reads the agent message a person replied to as context', async (t) => {
  const passes: AgentRequest[] = [];
  const f = await fixture(
    t,
    async function* (request) {
      if (request.purpose === 'memory') passes.push(request);
      yield { type: 'text.final', text: 'NO_REPLY: quiet' };
    },
    true,
    {
      now: () => Date.now() + 31 * 60_000,
      beforeStart: (store) => {
        recordHuman(store, 'baseline', 'Baseline');
        store.initializeMemoryCursor(chat);
        store.setAllowlisted(chat, true);
        recordAgent(store, 'suggestion', 'Shall we meet on Fridays?');
        recordHuman(store, 'answer', 'Yes, from now on', 'suggestion');
      },
    },
  );
  await f.gateway.idle();
  assert.equal(passes.length, 1);
  const { files, messages } = passContext(passes[0]!);
  assert.deepEqual(
    files.map(({ file }) => file),
    ['chat.md', 'people/alice.md'],
  );
  assert.equal(messages.length, 1);
  assert.equal(messages[0]!.messageId, 'answer');
  assert.deepEqual(messages[0]!.replyTo, {
    agent: true,
    text: 'Shall we meet on Fridays?',
  });
  assert.deepEqual(
    passes[0]!.tools.map(({ name }) => name),
    ['memory.rewrite'],
  );
});

test('/memory reorganize is owner-only, snapshots first, rewrites each file alone, and the snapshot restores', async (t) => {
  const passes: AgentRequest[] = [];
  const f = await fixture(
    t,
    async function* (request) {
      if (request.purpose === 'memory') {
        passes.push(request);
        const [file] = passContext(request).files as {
          file: string;
          sections: Record<string, { id: number; text: string }[]>;
        }[];
        const entries = Object.values(file!.sections).flat();
        await request.tools[0]!.run(
          {
            files: [
              {
                file: file!.file,
                sections: {
                  background: entries.map(({ id, text }) => ({
                    text: `${text}!`,
                    from: [id],
                  })),
                },
              },
            ],
          },
          {
            chat,
            principal: { adapterId, userId: '' },
            signal: t.signal,
            taskId: 'mock',
          },
        );
      }
      yield { type: 'text.final', text: 'NO_REPLY: quiet' };
    },
    true,
    { locale: 'en' },
  );
  const root = dirname(f.path);
  const chatNotes = '## To sort\n- Meets on Fridays (2026-12-01, msg 1)\n';
  const personNotes = '## To sort\n- Likes tea (2026-12-01, msg 2)\n';
  const globalNotes =
    '## To sort\n- Agent likes tea (2026-12-01, msg 3, chat fake-main/room)\n';
  const say = async (id: string, text: string, userId = 'owner') => {
    await f.platform.emit(inbound(id, text, { chatKind: 'group', userId }));
    await f.gateway.idle();
  };
  await say('allow', '/allowlist add');
  await say('trigger', '/trigger off');
  await write(chatFile(root), chatNotes);
  await write(
    join(chatDirectory(root), 'memory', 'people', 'alice.md'),
    personNotes,
  );
  await write(join(root, 'memory', 'global.md'), globalNotes);
  const snapshots = join(root, 'data', 'backups', 'memory');

  await say('member', '/memory reorganize', 'alice');
  await say('operator', '/operator chat add alice /memory');
  await say('operator-try', '/memory reorganize', 'alice');
  assert.match(f.platform.sent.at(-1)!.text, /Only the owner/u);
  await assert.rejects(stat(snapshots), { code: 'ENOENT' });
  assert.deepEqual(passes, []);

  await say('reorganize', '/memory reorganize');
  await until(t, () =>
    f.platform.sent.some(({ text }) =>
      text.includes('reorganization finished'),
    ),
  );
  const started = f.platform.sent
    .find(({ text }) => text.startsWith('Saved memory snapshot'))!
    .text.replaceAll('\\', '');
  const stamp = /snapshot `?([\dTZ-]+)`?/u.exec(started)![1]!;
  assert.match(started, /Reorganizing 3 memory files/u);
  assert.match(
    f.platform.sent.at(-1)!.text.replaceAll('\\', ''),
    new RegExp(
      `Snapshot: \`?${stamp}\`?\\. Reorganized: 3\\. Failed: 0\\.`,
      'u',
    ),
  );
  // Each pass saw one file and no messages.
  assert.equal(passes.length, 3);
  for (const request of passes) {
    const { files, messages } = passContext(request);
    assert.equal(files.length, 1);
    assert.deepEqual(messages, []);
  }
  assert.equal(
    await readFile(chatFile(root), 'utf8'),
    '## Other background\n- Meets on Fridays! (2026-12-01, msg 1)\n',
  );
  assert.deepEqual((await readdir(snapshots)).sort(), [stamp]);
  assert.equal(
    await readFile(
      join(
        snapshots,
        stamp,
        'chats',
        adapterId,
        chat.chatId,
        'memory',
        'chat.md',
      ),
      'utf8',
    ),
    chatNotes,
  );

  // The documented restore puts every file back.
  await run(
    'sh',
    ['-c', 'cp -a "$workspace/data/backups/memory/$stamp/." "$workspace/"'],
    { env: { ...process.env, workspace: root, stamp } },
  );
  assert.equal(await readFile(chatFile(root), 'utf8'), chatNotes);
  assert.equal(
    await readFile(
      join(chatDirectory(root), 'memory', 'people', 'alice.md'),
      'utf8',
    ),
    personNotes,
  );
  assert.equal(
    await readFile(join(root, 'memory', 'global.md'), 'utf8'),
    globalNotes,
  );
});

test('/memory reorganize stop finishes the file in progress and reports what was done', async (t) => {
  const passes: AgentRequest[] = [];
  const commands: { emit?: (id: string, text: string) => Promise<void> } = {};
  const f = await fixture(
    t,
    async function* (request) {
      if (request.purpose === 'memory') {
        passes.push(request);
        await commands.emit!('stop', '/memory reorganize stop');
        const [file] = passContext(request).files as {
          file: string;
          sections: Record<string, { id: number; text: string }[]>;
        }[];
        await request.tools[0]!.run(
          {
            files: [
              {
                file: file!.file,
                sections: {
                  background: Object.values(file!.sections)
                    .flat()
                    .map(({ id, text }) => ({ text: `${text}!`, from: [id] })),
                },
              },
            ],
          },
          {
            chat,
            principal: { adapterId, userId: '' },
            signal: t.signal,
            taskId: 'mock',
          },
        );
      }
      yield { type: 'text.final', text: 'NO_REPLY: quiet' };
    },
    true,
    { locale: 'en' },
  );
  const emit = (id: string, text: string) =>
    f.platform.emit(inbound(id, text, { chatKind: 'group' }));
  commands.emit = emit;
  const root = dirname(f.path);
  await emit('allow', '/allowlist add');
  await emit('trigger', '/trigger off');
  await f.gateway.idle();
  await write(
    join(root, 'memory', 'global.md'),
    '## To sort\n- Agent likes tea (2026-12-01, msg 3, chat fake-main/room)\n',
  );
  await write(
    chatFile(root),
    '## To sort\n- Meets on Fridays (2026-12-01, msg 1)\n',
  );
  await emit('reorganize', '/memory reorganize');
  await until(t, () =>
    f.platform.sent.some(({ text }) => text.includes('reorganization stopped')),
  );
  assert.equal(passes.length, 1);
  assert.match(
    f.platform.sent.at(-1)!.text.replaceAll('\\', ''),
    /Reorganized: 1\. Failed: 0\./u,
  );
  assert.equal(
    await readFile(join(root, 'memory', 'global.md'), 'utf8'),
    '## Other background\n- Agent likes tea! (2026-12-01, msg 3, chat fake-main/room)\n',
  );
  assert.equal(
    await readFile(chatFile(root), 'utf8'),
    '## To sort\n- Meets on Fridays (2026-12-01, msg 1)\n',
  );
});
