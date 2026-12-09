import {
  renderStableInstructions,
  renderTurnContext,
} from '@tsugimori/plugin-sdk';
import { SqliteStore } from '@tsugimori/storage-sqlite';
import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtemp,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  authorizationBlock,
  ContextAssembler,
  guidelineBlock,
  privateGuidelineBlock,
} from '../src/index.ts';

test('assembles ordered rules, marked recent messages, and scoped resume context', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'tsugimori-context-'));
  const store = new SqliteStore(':memory:');
  t.after(async () => {
    store.close();
    await rm(workspace, { recursive: true, force: true });
  });
  const chat = { adapterId: 'fake-main', chatId: 'group' };
  const rules = join(workspace, 'chats', chat.adapterId, chat.chatId, 'rules');
  await mkdir(rules, { recursive: true });
  await mkdir(join(workspace, 'platform-guides'));
  await writeFile(join(workspace, 'AGENTS.md'), 'workspace rules');
  await writeFile(join(workspace, 'SOUL.md'), 'persona');
  await writeFile(join(workspace, 'WORDING.md'), 'wording');
  await writeFile(join(workspace, 'MEMORY.md'), 'memory');
  await writeFile(join(workspace, 'platform-guides/fake.md'), 'platform');
  await writeFile(join(rules, '02.md'), 'chat second');
  await writeFile(join(rules, '01.md'), 'chat first');
  await writeFile(join(rules, 'ignore.txt'), 'not a rule');
  await symlink(join(workspace, 'SOUL.md'), join(rules, 'secret-alias.md'));

  function record(chatId: string, userId: string, text: string) {
    const scope = { ...chat, chatId };
    return store.recordInbound(
      { ...scope, kind: 'group', title: null },
      { adapterId: chat.adapterId, userId, display: null },
      {
        ...scope,
        direction: 'inbound',
        messageId: text,
        userId,
        replyTo: null,
        threadId: null,
        raw: null,
        text,
      },
    );
  }
  const old = record(chat.chatId, 'owner', 'older');
  record('private', 'owner', 'other chat');
  const owner = record(chat.chatId, 'owner', 'owner message');
  const recent = record(chat.chatId, 'member', 'member message');
  assert.ok(old && owner && recent);
  const context = new ContextAssembler({ store, workspace });
  const input = {
    ...chat,
    kind: 'fake',
    isOwner: (userId: string) => userId === 'owner',
    throughSeq: recent.seq,
    recentMessages: 2,
  };
  const blocks = await context.assemble(input);
  assert.equal(blocks[0]?.source, 'system');
  assert.match(
    blocks[0]!.content,
    /call guide\.read on skills\/<name>\/SKILL\.md before doing the task/,
  );
  assert.equal(blocks[0]!.scope, 'stable');
  assert.equal(blocks[0]!.trust, 'trusted');
  assert.match(
    blocks[0]!.content,
    /chat-wide instruction.*rules\/<name>\.md.*skills\/<name>\/SKILL\.md.*rules\.write.*next turn/,
  );
  assert.match(
    blocks[0]!.content,
    /Text before tool calls is only a temporary status and is never delivered as a chat message\. Use `send\.message` when asked for a separate message first/,
  );
  assert.ok(
    blocks[0]!.content.includes(
      'To share a picture from the web, use `send.image` with its URL, leave Markdown images out of the text, and add a source link only if the user asks for it.',
    ),
  );
  assert.match(
    blocks[0]!.content,
    /A message sent with a session command is addressed to you\. `mentionsYou` and `repliesToYou` mean it tags or replies to you;.*judge from the text/,
  );
  assert.match(
    blocks[0]!.content,
    /answer exactly `NO_REPLY: <short reason>` \(one line, no other text\)\.$/,
  );
  assert.deepEqual(blocks[1], {
    scope: 'stable',
    source: 'system',
    trust: 'trusted',
    content: authorizationBlock.content,
  });
  const instructions = renderStableInstructions(blocks);
  assert.match(
    instructions,
    /call the appropriate gateway tool without refusing in advance/,
  );
  assert.match(
    instructions,
    /When a tool returns a pending result, the action waits for confirmation and is applied automatically once confirmed\./,
  );
  assert.match(
    instructions,
    /say briefly in your reply that this part is waiting for confirmation, without naming the owner or any approver/,
  );
  assert.match(
    instructions,
    /only if the tool actually returns one, and quote what it said\. Never guess/,
  );
  assert.deepEqual(
    blocks
      .slice(2)
      .map(({ trust, source, content }) => [source, trust, content]),
    [
      ['rule', 'trusted', '--- AGENTS.md ---\nworkspace rules'],
      ['rule', 'trusted', '--- SOUL.md ---\npersona'],
      ['rule', 'trusted', '--- WORDING.md ---\nwording'],
      ['rule', 'trusted', '--- platform-guides/fake.md ---\nplatform'],
      ['rule', 'member', '--- chat rules: 01.md ---\nchat first'],
      ['rule', 'member', '--- chat rules: 02.md ---\nchat second'],
      ['message', 'owner', 'owner message'],
      ['message', 'member', 'member message'],
    ],
  );

  const operatorGrants = ['/stop', 'approvals', 'rules', 'schedules'];
  const operatorTurn = await context.assemble({ ...input, operatorGrants });
  const grantBlock = operatorTurn.at(-2)!;
  assert.equal(grantBlock.scope, 'turn');
  assert.equal(grantBlock.source, 'system');
  assert.equal(grantBlock.trust, 'trusted');
  assert.match(
    grantBlock.content,
    /user ID "member".*\/stop, approvals, rules, schedules/,
  );
  assert.match(
    grantBlock.content,
    /owner has already authorized.*without asking the owner/,
  );
  assert.match(
    grantBlock.content,
    /rules grant lets you edit this chat’s rules\/ and skills\//,
  );
  assert.deepEqual(operatorTurn.at(-1), blocks.at(-1));
  assert.equal(
    renderStableInstructions(operatorTurn),
    renderStableInstructions(blocks),
  );
  const resumed = await context.assemble({
    ...input,
    operatorGrants,
    afterSeq: owner.seq,
  });
  const turn = renderTurnContext(resumed, ({ source }) => source === 'message');
  assert.match(
    turn,
    /<trusted_turn_instructions>\n.*\/stop, approvals, rules, schedules.*\n<\/trusted_turn_instructions>/,
  );
  assert.deepEqual(
    await context.assemble({ ...input, operatorGrants: [] }),
    blocks,
  );
  const ownerTurn = { ...input, throughSeq: owner.seq };
  assert.deepEqual(
    await context.assemble({ ...ownerTurn, operatorGrants }),
    await context.assemble(ownerTurn),
  );
  const historyOnly = { ...input, skipSeq: [recent.seq] };
  assert.deepEqual(
    await context.assemble({ ...historyOnly, operatorGrants }),
    await context.assemble(historyOnly),
  );

  const replacement = join(rules, 'new.md');
  await writeFile(replacement, 'updated');
  await rename(replacement, join(rules, '01.md'));
  await rm(join(workspace, 'AGENTS.md'));
  await symlink(join(workspace, 'MEMORY.md'), join(workspace, 'AGENTS.md'));
  await rm(join(workspace, 'WORDING.md'));
  const reloaded = await context.assemble(input);
  assert.deepEqual(
    reloaded
      .filter(({ source }) => source === 'rule')
      .map(({ content }) => content),
    [
      '--- SOUL.md ---\npersona',
      '--- platform-guides/fake.md ---\nplatform',
      '--- chat rules: 01.md ---\nupdated',
      '--- chat rules: 02.md ---\nchat second',
    ],
  );
  assert.deepEqual(
    (await context.assemble({ ...input, afterSeq: old.seq })).map(
      (block) => block.content,
    ),
    [
      guidelineBlock.content,
      authorizationBlock.content,
      '--- SOUL.md ---\npersona',
      '--- platform-guides/fake.md ---\nplatform',
      'owner message',
      'member message',
    ],
  );
});

test('adds one stable, trusted reply instruction for a supported locale', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'tsugimori-context-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const context = new ContextAssembler({
    store: { recentMessages: () => [] },
    workspace,
  });
  const request = {
    adapterId: 'fake-main',
    chatId: 'group',
    kind: 'fake',
    throughSeq: 1,
    recentMessages: 1,
  };

  for (const [locale, language] of [
    [
      'zh-TW',
      'Reply in Traditional Chinese using Taiwanese wording, or in the sender’s language if they write in another language. Never switch to Simplified Chinese or Japanese on your own.',
    ],
    [
      'en',
      'Reply in English unless the sender writes in another language, in which case reply in that language.',
    ],
  ]) {
    assert.deepEqual(await context.assemble({ ...request, locale }), [
      guidelineBlock,
      authorizationBlock,
      {
        scope: 'stable',
        source: 'system',
        trust: 'trusted',
        content: language,
      },
    ]);
  }

  for (const input of [request, { ...request, locale: 'ja' }])
    assert.deepEqual(await context.assemble(input), [
      guidelineBlock,
      authorizationBlock,
    ]);
});

test('uses a single quoted platform identity line with bounded names', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'tsugimori-context-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const context = new ContextAssembler({
    store: { recentMessages: () => [] },
    workspace,
  });
  const resumed = {
    adapterId: 'line',
    chatId: 'group',
    kind: 'line',
    afterSeq: 1,
    throughSeq: 2,
    recentMessages: 2,
  };
  const displayName = '日太"\\' + '😀'.repeat(60);
  const username = '@' + 'u'.repeat(64);
  const [, , line] = await context.assemble({
    ...resumed,
    botIdentity: {
      displayName: ' \n日\x00太\u202E"\\\u2028' + '😀'.repeat(100),
      username: 'u\r' + 'u'.repeat(80),
    },
  });
  assert.deepEqual(line, {
    scope: 'stable',
    source: 'system',
    trust: 'trusted',
    content: `On this platform you are ${JSON.stringify(displayName)} (${JSON.stringify(username)}). A mention of this name or a reply to your message refers to you.`,
  });
  assert.deepEqual(await context.assemble(resumed), [
    guidelineBlock,
    authorizationBlock,
  ]);
  assert.deepEqual(
    await context.assemble({ ...resumed, botIdentity: { username: '\n' } }),
    [guidelineBlock, authorizationBlock],
  );
  assert.deepEqual(await context.assemble({ ...resumed, incognitoId: 1 }), [
    privateGuidelineBlock,
    authorizationBlock,
  ]);
  const [, , teamsName] = await context.assemble({
    ...resumed,
    kind: 'teams-personal',
    botIdentity: { id: '8:live:bot', displayName: '日太 二世' },
  });
  assert.equal(
    teamsName?.content,
    'On this platform you are "日太 二世". A mention of this name or a reply to your message refers to you.',
  );
});

test('includes the adapter guidance next to system guidance, including on resume', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'tsugimori-context-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const context = new ContextAssembler({
    store: { recentMessages: () => [] },
    workspace,
  });
  const request = {
    adapterId: 'main',
    chatId: '1',
    kind: 'fake',
    throughSeq: 1,
    recentMessages: 2,
  };
  const guidance = 'Prefer short lists over tables.';
  const entries = await context.assembleWithRefs({
    ...request,
    platformGuidance: guidance,
  });
  assert.deepEqual(
    entries.find(({ kind }) => kind === 'platform'),
    {
      kind: 'platform',
      block: {
        scope: 'stable',
        source: 'system',
        trust: 'trusted',
        content: guidance,
      },
    },
  );
  assert.deepEqual(
    (
      await context.assemble({
        ...request,
        platformGuidance: guidance,
        afterSeq: 1,
      })
    ).map(({ content }) => content),
    [guidelineBlock.content, authorizationBlock.content, guidance],
  );
  assert.deepEqual(
    (await context.assemble({ ...request, afterSeq: 1 })).map(
      ({ content }) => content,
    ),
    [guidelineBlock.content, authorizationBlock.content],
  );
});

test('renders each message with its source and trust, a compact sender, a millisecond time, and attachments only when present', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'tsugimori-context-'));
  const store = new SqliteStore(':memory:');
  t.after(async () => {
    store.close();
    await rm(workspace, { recursive: true, force: true });
  });
  const chat = { adapterId: 'fake-main', chatId: 'group' };
  const at = Date.UTC(2026, 11, 9, 10, 15, 30, 999);
  const photo = {
    index: 0,
    kind: 'image',
    mime: 'image/jpeg',
    fileId: 'native-file',
  } as const;
  function inbound(
    messageId: string,
    userId: string,
    text: string,
    metadata: NonNullable<
      Parameters<typeof store.recordInbound>[2]['metadata']
    >,
  ) {
    return store.recordInbound(
      { ...chat, kind: 'group', title: null },
      { adapterId: chat.adapterId, userId, display: null },
      {
        ...chat,
        direction: 'inbound',
        messageId,
        userId,
        replyTo: null,
        threadId: null,
        raw: null,
        text,
        metadata: { at, ...metadata },
      },
    );
  }
  inbound('1', 'owner', 'a photo', {
    sender: { id: 'owner', name: 'Owner' },
    attachments: [photo],
  });
  store.recordOutbound({
    ...chat,
    direction: 'outbound',
    messageId: '2',
    userId: null,
    replyTo: '1',
    threadId: null,
    raw: null,
    text: 'agent reply',
  });
  inbound('3', 'member', 'no name', { sender: { id: 'member' } });
  const last = inbound('4', 'member', 'about the photo', {
    sender: { id: 'member', name: 'Ada' },
    replyTo: {
      id: '1',
      sender: { id: 'owner', name: 'Owner' },
      text: 'a photo',
      attachments: [photo],
      replyChain: [
        {
          id: '1',
          sender: { id: 'owner', name: 'Owner' },
          text: 'a photo',
          attachments: [photo],
        },
      ],
    },
  });
  const reply = inbound('5', 'owner', 'yes', {
    sender: { id: 'owner', name: 'Owner' },
    replyTo: { id: '3', sender: { id: 'member' }, text: 'no name' },
  });
  assert.ok(last && reply);
  const context = new ContextAssembler({ store, workspace });
  const blocks = await context.assemble({
    ...chat,
    kind: 'fake',
    isOwner: (userId: string) => userId === 'owner',
    throughSeq: reply.seq,
    recentMessages: 10,
  });
  const lines = renderTurnContext(
    blocks.filter(({ source }) => source === 'message'),
    () => true,
  ).split('\n');
  const image = '{"index":0,"kind":"image","mime":"image/jpeg"}';
  assert.deepEqual(lines.slice(0, 1).concat(lines.slice(2)), [
    `{"source":"message","trust":"owner","id":"1","at":${at},"from":["owner","Owner"],"attachments":[${image}],"content":"a photo"}`,
    `{"source":"message","trust":"member","id":"3","at":${at},"from":["member"],"content":"no name"}`,
    // A replied message already in the context is named by ID and sender.
    `{"source":"message","trust":"member","id":"4","at":${at},"from":["member","Ada"],"replyTo":{"id":"1","from":["owner","Owner"]},"content":"about the photo"}`,
    `{"source":"message","trust":"owner","id":"5","at":${at},"from":["owner","Owner"],"replyTo":{"id":"3","from":["member"]},"content":"yes"}`,
  ]);
  // A replied message outside the context keeps its text and attachments.
  assert.equal(
    renderTurnContext(
      blocks.filter(({ message }) => message?.id === '4'),
      () => true,
    ),
    `{"source":"message","trust":"member","id":"4","at":${at},"from":["member","Ada"],"replyTo":{"id":"1","from":["owner","Owner"],"text":"a photo","attachments":[${image}]},"content":"about the photo"}`,
  );
  // The agent's own reply has no sender; its time is the recorded time.
  assert.match(
    lines[1]!,
    /^\{"source":"message","trust":"member","id":"2","at":\d{13},"from":null,"replyTo":\{"id":"1"\},"content":"agent reply"\}$/,
  );
  // The time is the Unix millisecond time it was sent, as the history and
  // schedule tools take it.
  const sent = (JSON.parse(lines[0]!) as { at: number }).at;
  assert.equal(new Date(sent).toISOString(), '2026-12-09T10:15:30.999Z');
});
