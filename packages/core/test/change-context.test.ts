import type { ApprovalText } from '@tsugimori/plugin-sdk';

import { SqliteStore } from '@tsugimori/storage-sqlite';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { FileChange } from '../src/change-card.ts';

import {
  approvalContentLimit,
  approvalPrompt,
} from '../src/approval-messages.ts';
import { changeCard, paragraphs } from '../src/change-card.ts';

const locales = ['en', 'zh-TW'] as const;
type Locale = (typeof locales)[number];
const labels = {
  en: {
    title: 'Edit skill file',
    sep: ': ',
    before: 'Before: ',
    after: 'After: ',
    context: 'Context',
    place: (...numbers: number[]) => `Change ${numbers.join(', ')}`,
    inFile: '(context in the .txt above)',
    more: (count: number) =>
      count === 1 ? '1 more change' : `${count} more changes`,
  },
  'zh-TW': {
    title: '修改技能檔',
    sep: '：',
    before: '原本：',
    after: '改成：',
    context: '前後文',
    place: (...numbers: number[]) => `第 ${numbers.join('、')} 處`,
    inFile: '（前後文見 .txt）',
    more: (count: number) => `還有 ${count} 處`,
  },
};

const edit = (locale: Locale, files: FileChange[], summary?: string) =>
  changeCard({ context: true, files, locale, noun: 'skill', summary });

/** The expected text and collapsed range of a card with context. */
const withContext = (head: string, quoted: string): ApprovalText => ({
  text: head + quoted,
  code: [],
  quotes: [{ offset: head.length, length: quoted.length }],
});

// The change of approval af829ac9 (msg 2226): the whole 「部署」 list item is
// replaced, so the context is the items before and after it.
const deployLine =
  '- 部署：push 後馬上觸發更新檢查（`/update`），不要等定時檢查。';
const deployNew =
  '- 部署：main 一有新 commit（自己 push，或合併工作回報已合進 main），就在同一輪呼叫 `system.check_update`，不等定時檢查。寫在派工的下一步裡不算數，要在收到合併完工的那一輪實際呼叫；回報「合進 main」之前先確認這一輪已經呼叫過。';
const previousItem =
  '- 交給 coding agent 的規格：有畫面的工作要附具體的畫面設計。';
const nextItem = '- 實測：部署後在測試群提到日二自己測。';
const deployBefore = `${previousItem}\n${deployLine}\n${nextItem}\n`;
const deployPath = 'skills/developing-tsugimori/SKILL.md';

test('a replaced list item shows the items around it, collapsed where the platform can', () => {
  const store = new SqliteStore(':memory:');
  for (const locale of locales) {
    const l = labels[locale];
    const card = edit(
      locale,
      [
        {
          path: deployPath,
          before: deployBefore,
          after: deployBefore.replace(deployLine, deployNew),
        },
      ],
      '合併完工那一輪就觸發更新檢查',
    );
    const head =
      l.title +
      l.sep +
      '合併完工那一輪就觸發更新檢查\n' +
      deployPath +
      '\n\n' +
      l.place(1) +
      '\n' +
      l.before +
      deployLine.slice(2) +
      '\n' +
      l.after +
      deployNew.slice(2) +
      '\n\n' +
      l.context +
      '\n';
    const quoted = l.place(1) + '\n' + previousItem + '\n…\n' + nextItem;
    assert.deepEqual(card, { description: withContext(head, quoted) });

    // The card collapses the context only where the platform declares it can.
    for (const collapsible of [true, false]) {
      const prompt = approvalPrompt({
        chat: { adapterId: 'test', chatId: 'owner' },
        collapsible,
        locale,
        mentionSyntax: undefined,
        request: {
          action: 'workspace.edit',
          resource: { type: 'global' },
          ...card,
        },
        store,
        useButtons: true,
        workspace: '/workspace',
      });
      assert.ok(prompt.text.endsWith('\n' + head + quoted));
      assert.deepEqual(
        prompt.entities,
        collapsible
          ? [
              {
                type: 'expandableQuote',
                offset: prompt.text.length - quoted.length,
                length: quoted.length,
              },
            ]
          : [],
      );
    }
  }
  store.close();
});

test('a change inside a paragraph shows the whole paragraph, once for places that share it', () => {
  const paragraph =
    'Lead with the result. Keep replies short. Use labels for values.';
  const before = `# Replies\n\n${paragraph}\n\nOther advice.\n`;
  const after = before
    .replace('Lead with the result.', 'Lead with the answer.')
    .replace('Use labels for values.', 'Label every value.');
  for (const locale of locales) {
    const l = labels[locale];
    const head =
      l.title +
      '\na.md\n\n' +
      l.place(1) +
      '\n' +
      l.before +
      'Lead with the result.\n' +
      l.after +
      'Lead with the answer.\n\n' +
      l.place(2) +
      '\n' +
      l.before +
      'Use labels for values.\n' +
      l.after +
      'Label every value.\n\n' +
      l.context +
      '\n';
    assert.deepEqual(edit(locale, [{ path: 'a.md', before, after }]), {
      description: withContext(head, l.place(1, 2) + '\n' + paragraph),
    });
  }
});

test('an inserted paragraph shows the paragraphs before and after it', () => {
  const before = 'First paragraph.\n\nLast paragraph.\n';
  const after = 'First paragraph.\n\nNew paragraph.\n\nLast paragraph.\n';
  for (const locale of locales) {
    const l = labels[locale];
    const head =
      l.title +
      '\na.md\n\n' +
      l.place(1) +
      '\n' +
      (locale === 'en'
        ? 'After “First paragraph.”, add:\n'
        : '在「First paragraph.」後面加上：\n') +
      'New paragraph.\n\n' +
      l.context +
      '\n';
    assert.deepEqual(edit(locale, [{ path: 'a.md', before, after }]), {
      description: withContext(
        head,
        l.place(1) + '\nFirst paragraph.\nLast paragraph.',
      ),
    });
  }
  // A list item counts as one paragraph.
  assert.deepEqual(
    paragraphs('- one\n  more\n- two\n\nthree\nfour\n').map(
      ({ start, end }) => [start, end],
    ),
    [
      [0, 12],
      [13, 18],
      [20, 30],
    ],
  );
});

test('new and deleted files show no context and look as without it', () => {
  for (const locale of locales) {
    const files: FileChange[] = [
      { path: 'skills/new/SKILL.md', before: undefined, after: 'New.\n' },
      { path: 'skills/old/SKILL.md', before: 'Old.\n', after: undefined },
    ];
    assert.deepEqual(
      edit(locale, files, 'Swap'),
      changeCard({ files, locale, noun: 'skill', summary: 'Swap' }),
    );
  }
});

// Places of about 330 characters each in separate paragraphs.
const longPlaces = (count: number, size = 300) => {
  const text = (word: string) =>
    Array.from(
      { length: count },
      (_, index) => `${word} ${index} ${'x'.repeat(size)}.`,
    ).join('\n\n') + '\n';
  return { before: text('Old'), after: text('New') };
};

test('when the places fit but their context does not, the card points to the context in the full content', () => {
  // Five places fit on the card without numbers, but not with their context.
  const { before, after } = longPlaces(5);
  for (const locale of locales) {
    const l = labels[locale];
    const card = edit(locale, [{ path: 'a.md', before, after }]);
    const plain = changeCard({
      files: [{ path: 'a.md', before, after }],
      locale,
      noun: 'skill',
    });
    assert.ok(plain.description.text.length <= approvalContentLimit);
    assert.equal(plain.preview, undefined);
    // The card has the places exactly as without context, and no numbers.
    assert.deepEqual(card.preview, {
      text: plain.description.text + '\n\n' + l.inFile,
      code: [],
    });
    // The full content numbers every place and lists its context.
    assert.ok(card.description.text.length > approvalContentLimit);
    for (let index = 0; index < 5; index++)
      assert.ok(card.description.text.includes(l.place(index + 1) + '\n'));
    assert.ok(card.description.text.includes('\n\n' + l.context + '\n'));
    assert.equal(card.description.quotes?.length, 1);
  }
});

test('context never moves a place into the count', () => {
  const { before, after } = longPlaces(12);
  for (const locale of locales) {
    const l = labels[locale];
    const card = edit(locale, [{ path: 'a.md', before, after }]);
    const plain = changeCard({
      files: [{ path: 'a.md', before, after }],
      locale,
      noun: 'skill',
    });
    assert.ok(plain.preview);
    assert.match(plain.preview.text, new RegExp(l.more(7) + '$'));
    // The same five places show, with the same count, and the context points
    // to the full content.
    assert.deepEqual(card.preview, {
      text: plain.preview.text + '\n\n' + l.inFile,
      code: [],
    });
    for (let index = 0; index < 12; index++)
      assert.ok(card.description.text.includes(l.place(index + 1) + '\n'));
  }
});

test('short places on a shortened card get numbers and context when they fit', () => {
  // Two short places, then one that does not fit and is counted.
  const before = 'One. Two.\n\nThree. Four.\n\n' + 'y'.repeat(4000) + '.\n';
  const after = 'One. Second.\n\nThird. Four.\n\n' + 'z'.repeat(4000) + '.\n';
  for (const locale of locales) {
    const l = labels[locale];
    const card = edit(locale, [{ path: 'a.md', before, after }]);
    const head =
      l.title +
      '\na.md\n\n' +
      l.place(1) +
      '\n' +
      l.before +
      'Two.\n' +
      l.after +
      'Second.\n\n' +
      l.place(2) +
      '\n' +
      l.before +
      'Three.\n' +
      l.after +
      'Third.\n\n' +
      l.more(1) +
      '\n\n' +
      l.context +
      '\n';
    assert.deepEqual(
      card.preview,
      withContext(
        head,
        l.place(1) + '\nOne. Two.\n\n' + l.place(2) + '\nThree. Four.',
      ),
    );
  }
});

test('an oversized first place keeps its full content and context in the .txt', () => {
  const paragraph = 'Start. ' + 'w'.repeat(4000) + '.';
  const before = 'Intro.\n\n' + paragraph + '\n';
  const after = before.replace(paragraph, 'Start. ' + 'v'.repeat(4000) + '.');
  for (const locale of locales) {
    const l = labels[locale];
    const card = edit(locale, [{ path: 'a.md', before, after }]);
    assert.ok(card.preview);
    assert.ok(card.preview.text.length <= approvalContentLimit + 32);
    assert.ok(card.preview.text.endsWith('\n\n' + l.inFile));
    assert.ok(
      card.description.text.endsWith(
        '\n\n' + l.context + '\n' + l.place(1) + '\n' + paragraph,
      ),
    );
  }
});
