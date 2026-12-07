import type { MentionSyntax } from '@tsugimori/plugin-sdk';

import {
  compileMentionSyntax,
  containsMention,
  renderMarkdown,
  textMentionMatches,
  userMentionLinks,
} from '@tsugimori/plugin-sdk';
import assert from 'node:assert/strict';
import { test } from 'node:test';

const chat: MentionSyntax = {
  linkPrefix: 'chat://u?id=',
  userId: '\\d{1,4}',
  otherLinks: 'https://chat\\.example/',
};
const other: MentionSyntax = { linkPrefix: 'other://u/', userId: '[a-z]+' };

test('mention helpers use only the syntax they are given', () => {
  const text = 'Hi [Ann](chat://u?id=12) and [Bo](other://u/bo)';
  assert.deepEqual(
    [...userMentionLinks(text, chat)].map(({ label, userId }) => [
      label,
      userId,
    ]),
    [['Ann', '12']],
  );
  assert.deepEqual(
    [...userMentionLinks(text, other)].map(({ start, userId }) => [
      start,
      userId,
    ]),
    [[29, 'bo']],
  );
  assert.equal(containsMention('see https://chat.example/ann', chat), true);
  assert.equal(containsMention('see https://chat.example/ann', other), false);
  assert.deepEqual(textMentionMatches('x chat://u?id=1 y', chat), [
    'chat://u?id=1',
  ]);
  // A user ID outside the declared pattern is not a native mention.
  assert.deepEqual([...userMentionLinks('[A](chat://u?id=12345)', chat)], []);
});

test('without a syntax only @name counts as a mention', () => {
  const text = '[Ann](chat://u?id=7)';
  assert.deepEqual([...userMentionLinks(text, undefined)], []);
  assert.equal(containsMention(text, undefined), false);
  assert.equal(containsMention('ping @ann', undefined), true);
  assert.deepEqual(textMentionMatches('@ann chat://u?id=7', undefined), [
    '@ann',
  ]);
});

test('an @ inside an email address or user@host is not a mention', () => {
  for (const syntax of [undefined, chat]) {
    for (const text of [
      'git@github.com:o/r.git',
      'clone git@github.com:owner/repo.git now',
      'a@b.com',
      'mail first.last+tag@example.com',
      'ssh deploy-bot@host',
    ])
      assert.equal(containsMention(text, syntax), false, text);
    for (const text of [
      '@someone hi',
      'ping @someone',
      '（@someone）',
      '(@someone)',
      '請看，@someone',
    ])
      assert.equal(containsMention(text, syntax), true, text);
  }
  assert.deepEqual(
    textMentionMatches('ping @ann, not ann@example.com', undefined),
    ['@ann'],
  );
});

test('compileMentionSyntax rejects an invalid pattern', () => {
  assert.throws(
    () => compileMentionSyntax({ linkPrefix: 'bad://', userId: '(' }),
    SyntaxError,
  );
  assert.throws(
    () =>
      compileMentionSyntax({
        linkPrefix: 'bad://',
        userId: '\\d+',
        otherLinks: '[',
      }),
    SyntaxError,
  );
  compileMentionSyntax(chat);
});

test('Markdown parses mention links only for the syntax it is given', () => {
  const source = '[Ann](chat://u?id=7)';
  assert.deepEqual(renderMarkdown(source, new Map(), chat).entities, [
    { type: 'mention', userId: '7', offset: 0, length: 3 },
  ]);
  assert.equal(
    renderMarkdown(source, new Map(), false).entities.some(
      ({ type }) => type === 'mention',
    ),
    false,
  );
});
