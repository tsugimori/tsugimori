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
  teamsMentionBlock,
} from '../src/index.ts';

test('assembles ordered rules, marked recent messages, and scoped resume context', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'tsugimori-context-'));
  const store = new SqliteStore(':memory:');
  t.after(async () => {
    store.close();
    await rm(workspace, { recursive: true, force: true });
  });
  const chat = { adapterId: 'fake:main', chatId: 'group' };
  const rules = join(workspace, 'chats', chat.adapterId, chat.chatId, 'rules');
  await mkdir(rules, { recursive: true });
  await mkdir(join(workspace, 'rules'));
  await mkdir(join(workspace, 'platforms'));
  await writeFile(join(workspace, 'AGENTS.md'), 'workspace rules');
  await writeFile(join(workspace, 'SOUL.md'), 'persona');
  await writeFile(join(workspace, 'WORDING.md'), 'wording');
  await writeFile(join(workspace, 'MEMORY.md'), 'memory');
  await writeFile(join(workspace, 'rules/global.md'), 'global');
  await writeFile(join(workspace, 'platforms/fake.md'), 'platform');
  await writeFile(join(rules, '02.md'), 'chat second');
  await writeFile(join(rules, '01.md'), 'chat first');
  await writeFile(join(rules, 'ignore.txt'), 'not a rule');
  await symlink(
    join(workspace, 'rules/global.md'),
    join(rules, 'secret-alias.md'),
  );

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
    ownerId: 'owner',
    throughSeq: recent.seq,
    recentMessages: 2,
  };
  const blocks = await context.assemble(input);
  assert.equal(blocks[0]?.source, 'system');
  assert.match(blocks[0]!.content, /with the guide\.read tool/);
  assert.equal(blocks[0]!.scope, 'stable');
  assert.equal(blocks[0]!.trust, 'trusted');
  assert.match(
    blocks[0]!.content,
    /lasting habit.*rules\/<name>\.md.*skills\/<name>\/SKILL\.md.*rules\.write.*next fresh session/,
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
  assert.match(instructions, /waiting state, never a refusal/);
  assert.match(
    instructions,
    /Do not tell the requester that the action needs approval or mention the owner or any approver/,
  );
  assert.match(
    instructions,
    /being arranged and they will hear once it takes effect/,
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
      ['rule', 'trusted', '--- MEMORY.md ---\nmemory'],
      ['rule', 'trusted', '--- rules/global.md ---\nglobal'],
      ['rule', 'trusted', '--- platforms/fake.md ---\nplatform'],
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
      '--- MEMORY.md ---\nmemory',
      '--- rules/global.md ---\nglobal',
      '--- platforms/fake.md ---\nplatform',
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
      '--- MEMORY.md ---\nmemory',
      '--- rules/global.md ---\nglobal',
      '--- platforms/fake.md ---\nplatform',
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
    adapterId: 'fake:main',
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
  const [, , teamsName, teamsMentions] = await context.assemble({
    ...resumed,
    kind: 'teams-personal',
    botIdentity: { id: '8:live:bot', displayName: '日太 二世' },
  });
  assert.equal(
    teamsName?.content,
    'On this platform you are "日太 二世". A mention of this name or a reply to your message refers to you.',
  );
  assert.deepEqual(teamsMentions, teamsMentionBlock);
});

test('includes the current Telegram table capability next to system guidance, including on resume', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'tsugimori-context-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const context = new ContextAssembler({
    store: { recentMessages: () => [] },
    workspace,
  });
  const request = {
    adapterId: 'main',
    chatId: '1',
    kind: 'telegram',
    throughSeq: 1,
    recentMessages: 2,
  };
  const content = async (
    options: Partial<typeof request> & {
      afterSeq?: number;
      richText?: boolean;
    },
  ) =>
    (await context.assemble({ ...request, ...options })).map(
      ({ content }) => content,
    );
  assert.equal(
    (await content({}))[2],
    'Telegram shows Markdown tables as bullet lists; prefer short lists or sections over tables.',
  );
  assert.equal(
    (await content({ richText: true }))[2],
    'Telegram renders Markdown tables natively; keep tables to 20 columns or fewer.',
  );
  assert.deepEqual(await content({ richText: true, afterSeq: 1 }), [
    guidelineBlock.content,
    authorizationBlock.content,
    'Telegram renders Markdown tables natively; keep tables to 20 columns or fewer.',
  ]);
  assert.ok(
    !(await content({ kind: 'line', richText: true })).some((text) =>
      text.includes('Telegram'),
    ),
  );
});
