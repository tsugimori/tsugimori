import type { ApprovalText } from '@tsugimori/plugin-sdk';

import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { ChangeNoun, FileChange } from '../src/change-card.ts';

import { approvalContentLimit } from '../src/approval-messages.ts';
import { changeCard, changeHunks, changeUnits } from '../src/change-card.ts';

const locales = ['en', 'zh-TW'] as const;
type Locale = (typeof locales)[number];

const card = (
  locale: Locale,
  files: FileChange[],
  summary?: string,
  noun: ChangeNoun = 'skill',
) => changeCard({ files, locale, noun, summary });

const code = (text: ApprovalText) =>
  text.code.map(({ offset, length }) =>
    text.text.slice(offset, offset + length),
  );

// The workspace.edit request of approval af829ac9 (msg 2148): in one SKILL.md
// line, the first sentence is replaced and one sentence is added after it.
const deployLine =
  '- 部署：push 後馬上觸發更新檢查（`/update`），不要等定時檢查。';
const deployBefore =
  '- 交給 coding agent 的規格：有畫面的工作要附具體的畫面設計。\n' +
  deployLine +
  '\n- 實測：部署後在測試群提到日二自己測。\n';
const deployAfter = deployBefore.replace(
  deployLine,
  '- 部署：main 一有新 commit（自己 push，或合併工作回報已合進 main），就在同一輪呼叫 `system.check_update`，不等定時檢查。寫在派工的下一步裡不算數，要在收到合併完工的那一輪實際呼叫；回報「合進 main」之前先確認這一輪已經呼叫過。',
);
const deployPath = 'skills/developing-tsugimori/SKILL.md';

const expected: Record<
  string,
  { files: FileChange[]; noun?: ChangeNoun; summary?: string } & Record<
    Locale,
    string
  >
> = {
  'replacement with an addition in the same line (approval af829ac9)': {
    files: [{ path: deployPath, before: deployBefore, after: deployAfter }],
    summary: '合併完工那一輪就觸發更新檢查',
    'zh-TW':
      '修改技能檔：合併完工那一輪就觸發更新檢查\n' +
      'skills/developing-tsugimori/SKILL.md\n\n' +
      '原本：部署：push 後馬上觸發更新檢查（`/update`），不要等定時檢查。\n' +
      '改成：部署：main 一有新 commit（自己 push，或合併工作回報已合進 main），就在同一輪呼叫 `system.check_update`，不等定時檢查。寫在派工的下一步裡不算數，要在收到合併完工的那一輪實際呼叫；回報「合進 main」之前先確認這一輪已經呼叫過。',
    en:
      'Edit skill file: 合併完工那一輪就觸發更新檢查\n' +
      'skills/developing-tsugimori/SKILL.md\n\n' +
      'Before: 部署：push 後馬上觸發更新檢查（`/update`），不要等定時檢查。\n' +
      'After: 部署：main 一有新 commit（自己 push，或合併工作回報已合進 main），就在同一輪呼叫 `system.check_update`，不等定時檢查。寫在派工的下一步裡不算數，要在收到合併完工的那一輪實際呼叫；回報「合進 main」之前先確認這一輪已經呼叫過。',
  },
  replacement: {
    files: [
      {
        path: 'rules/reply.md',
        before: '回報先講結果，細節放後面。不要寒暄。\n',
        after: '回報先講結果和要對方做的事，細節等對方問再補。不要寒暄。\n',
      },
    ],
    noun: 'rule',
    'zh-TW':
      '修改規則檔\nrules/reply.md\n\n' +
      '原本：回報先講結果，細節放後面。\n' +
      '改成：回報先講結果和要對方做的事，細節等對方問再補。',
    en:
      'Edit rule file\nrules/reply.md\n\n' +
      'Before: 回報先講結果，細節放後面。\n' +
      'After: 回報先講結果和要對方做的事，細節等對方問再補。',
  },
  addition: {
    files: [
      {
        path: deployPath,
        before: deployBefore,
        after: deployBefore.replace(
          '不要等定時檢查。',
          '不要等定時檢查。合併完也要觸發。',
        ),
      },
    ],
    summary: '合併後也觸發',
    'zh-TW':
      '修改技能檔：合併後也觸發\n' +
      deployPath +
      '\n\n在「…不要等定時檢查。」後面加上：\n合併完也要觸發。',
    en:
      'Edit skill file: 合併後也觸發\n' +
      deployPath +
      '\n\nAfter “…不要等定時檢查。”, add:\n合併完也要觸發。',
  },
  deletion: {
    files: [
      {
        path: deployPath,
        before: deployBefore,
        after: deployBefore.replace(
          '- 實測：部署後在測試群提到日二自己測。\n',
          '',
        ),
      },
    ],
    summary: '拿掉實測',
    'zh-TW':
      '修改技能檔：拿掉實測\n' +
      deployPath +
      '\n\n刪掉：實測：部署後在測試群提到日二自己測。',
    en:
      'Edit skill file: 拿掉實測\n' +
      deployPath +
      '\n\nRemove: 實測：部署後在測試群提到日二自己測。',
  },
  'new file': {
    files: [
      {
        path: 'skills/notes/SKILL.md',
        before: undefined,
        after: '---\nname: notes\n---\n- Keep notes short.\n',
      },
    ],
    summary: 'Add notes',
    'zh-TW':
      '新增技能檔：Add notes\nskills/notes/SKILL.md（新檔案）\n\n' +
      '---\nname: notes\n---\n- Keep notes short.',
    en:
      'Add skill file: Add notes\nskills/notes/SKILL.md (new file)\n\n' +
      '---\nname: notes\n---\n- Keep notes short.',
  },
  'deleted file': {
    files: [
      { path: 'skills/old/SKILL.md', before: 'Old.\n', after: undefined },
    ],
    summary: 'Drop old',
    'zh-TW': '刪除技能檔：Drop old\nskills/old/SKILL.md（刪除這個檔案）',
    en: 'Delete skill file: Drop old\nskills/old/SKILL.md (delete this file)',
  },
  'several places': {
    files: [
      {
        path: 'skills/a/SKILL.md',
        before: 'One. Two. Three.\n\nFour.\n',
        after: 'One. Second. Three.\n\nFour. Five.\n',
      },
      {
        path: 'skills/b/SKILL.md',
        before: '# Title\n\nKeep.\n',
        after: '# Title\n\nKeep.\n',
      },
      {
        path: 'skills/c/SKILL.md',
        before: 'Start.\n',
        after: 'Intro.\nStart.\n',
      },
    ],
    summary: 'Tidy skills',
    'zh-TW':
      '修改技能檔：Tidy skills\nskills/a/SKILL.md\n\n' +
      '原本：Two.\n改成：Second.\n\n' +
      '在「Four.」後面加上：\nFive.\n\n' +
      'skills/b/SKILL.md（沒有變更）\n\n' +
      'skills/c/SKILL.md\n\n在檔案開頭加上：\nIntro.',
    en:
      'Edit skill file: Tidy skills\nskills/a/SKILL.md\n\n' +
      'Before: Two.\nAfter: Second.\n\n' +
      'After “Four.”, add:\nFive.\n\n' +
      'skills/b/SKILL.md (no changes)\n\n' +
      'skills/c/SKILL.md\n\nAt the start of the file, add:\nIntro.',
  },
};

for (const [name, { files, noun, summary, ...texts }] of Object.entries(
  expected,
)) {
  for (const locale of locales) {
    test(`a ${name} card in ${locale} lists each place without context`, () => {
      assert.deepEqual(card(locale, files, summary, noun), {
        description: { text: texts[locale], code: [] },
      });
    });
  }
}

test('English prose shows only the sentence replaced in a long line', () => {
  const before =
    'Put speed first. Do not add waits, extra round trips, or extra agent turns to the reply path, because a slow conversation is the failure this project exists to fix. Measure before you optimize! Is it faster? Then ship it.\n';
  const after = before.replace(
    'Measure before you optimize!',
    'Measure the reply time before and after the change!',
  );
  const files = [{ path: 'AGENTS.md', before, after }];
  assert.equal(
    card('en', files, 'Measure replies', 'guideline').description.text,
    'Edit workspace guideline: Measure replies\nAGENTS.md\n\n' +
      'Before: Measure before you optimize!\n' +
      'After: Measure the reply time before and after the change!',
  );
  assert.equal(
    card('zh-TW', files, 'Measure replies', 'guideline').description.text,
    '修改工作區指引：Measure replies\nAGENTS.md\n\n' +
      '原本：Measure before you optimize!\n' +
      '改成：Measure the reply time before and after the change!',
  );
  // A period inside a word or a number is not a sentence end.
  assert.deepEqual(changeUnits('Use v1.2 e.g.here. Next?\nLast', true), [
    'Use v1.2 e.g.here.',
    ' ',
    'Next?',
    '\n',
    'Last',
  ]);
});

test('code files keep code blocks with only the original and new lines', () => {
  const before = '{\n  "a": 1,\n  "b": 2\n}\n';
  const after = '{\n  "a": 1,\n  "b": 3\n}\n';
  for (const [locale, text] of [
    ['en', 'Edit file\nconfig.json\n\nBefore:\n  "b": 2\nAfter:\n  "b": 3'],
    ['zh-TW', '修改檔案\nconfig.json\n\n原本：\n  "b": 2\n改成：\n  "b": 3'],
  ] as const) {
    const { description } = card(
      locale,
      [{ path: 'config.json', before, after }],
      undefined,
      'file',
    );
    assert.equal(description.text, text);
    assert.deepEqual(code(description), ['  "b": 2', '  "b": 3']);
  }
});

test('a card over the limit stops between places, counts the rest, and keeps every place in the full content', () => {
  const sentence = (index: number) => `Sentence ${index} ${'x'.repeat(300)}.`;
  const changed = (index: number) =>
    sentence(index).replace('Sentence', 'Changed');
  const before = Array.from({ length: 20 }, (_, index) => sentence(index)).join(
    '\n\n',
  );
  const after = before.replaceAll(/Sentence (\d+)/g, 'Changed $1');
  for (const [locale, title, place, more] of [
    [
      'en',
      'Edit file: Rename\nnotes.md',
      (index: number) => `Before: ${sentence(index)}\nAfter: ${changed(index)}`,
      '15 more changes',
    ],
    [
      'zh-TW',
      '修改檔案：Rename\nnotes.md',
      (index: number) => `原本：${sentence(index)}\n改成：${changed(index)}`,
      '還有 15 處',
    ],
  ] as const) {
    const { description, preview } = card(
      locale,
      [{ path: 'notes.md', before, after }],
      'Rename',
      'file',
    );
    const places = Array.from({ length: 20 }, (_, index) => place(index));
    assert.deepEqual(description, {
      text: [title, ...places].join('\n\n'),
      code: [],
    });
    assert.deepEqual(preview, {
      text: [title, ...places.slice(0, 5), more].join('\n\n'),
      code: [],
    });
    assert.ok(preview.text.length <= approvalContentLimit);
  }
});

// Every unit that differs between the texts appears in the full content, and
// the preview shows each place or counts it in its last line.
function assertComplete(files: FileChange[], limit = false) {
  for (const locale of locales) {
    const { description, preview } = card(locale, files, 'Summary');
    assert.equal(preview !== undefined, limit);
    let places = 0;
    for (const { path, before, after } of files) {
      if (before === undefined || after === undefined || before === null) {
        places++;
        assert.ok(description.text.includes(path));
        if (after) assert.ok(description.text.includes(after.trim()));
        continue;
      }
      const prose = !path.endsWith('.ts');
      places += changeHunks(before, after, prose).length;
      const beforeUnits = changeUnits(before, prose);
      const afterUnits = changeUnits(after, prose);
      for (const [units, other] of [
        [beforeUnits, afterUnits],
        [afterUnits, beforeUnits],
      ] as const)
        for (const unit of units)
          if (!other.includes(unit) && unit.trim())
            assert.ok(
              description.text.includes(unit.trim().replace(/^[-*] /, '')),
              `missing ${JSON.stringify(unit)}`,
            );
    }
    if (!preview) continue;
    const shown = preview.text
      .split('\n\n')
      .filter((block) =>
        /^(?:Before|Remove|After “|At the|原本|刪掉|在)/.test(block),
      ).length;
    const counted = Number(
      /(\d+) more changes?$|還有 (\d+) 處$/
        .exec(preview.text)
        ?.slice(1)
        .find(Boolean),
    );
    assert.equal(shown + counted, places);
  }
}

test('every changed place appears on the card or is counted and listed in the full content', () => {
  const prose = 'First one. Second one. Third one.\n\nOther paragraph here.\n';
  const change = (from: string, to: string) => [
    { path: 'a.md', before: prose, after: prose.replace(from, to) },
  ];
  assertComplete(change('Second one.', 'Middle.'));
  assertComplete(change('Third one.', 'Third one. Fourth.'));
  assertComplete(change('Second one. ', ''));
  assertComplete(change('First one.', 'Opening. Then more.'));
  assertComplete([
    {
      path: 'a.md',
      before: prose,
      after: prose
        .replace('First one.', 'Start.')
        .replace(
          'Other paragraph here.',
          'Another paragraph. With an addition.',
        ),
    },
  ]);
  assertComplete([
    { path: 'a.md', before: prose, after: prose.replace('Third', 'Last') },
    { path: 'b.ts', before: 'a\nb\nc\n', after: 'a\nB\nc\nd\n' },
    { path: 'c.md', before: undefined, after: 'New file.\n' },
    { path: 'd.md', before: 'Gone.\n', after: undefined },
  ]);
  const long = Array.from(
    { length: 40 },
    (_, index) => `Line ${index} ${'y'.repeat(200)}.`,
  ).join('\n');
  assertComplete(
    [
      { path: 'a.md', before: long, after: long.replaceAll('Line', 'Row') },
      { path: 'd.md', before: 'Gone.\n', after: undefined },
    ],
    true,
  );
});

test('a marker-only or whitespace-only change still shows as a place', () => {
  assert.equal(
    card('en', [{ path: 'a.md', before: '- Item.\n', after: '* Item.\n' }])
      .description.text,
    'Edit skill file\na.md\n\nBefore: - Item.\nAfter: * Item.',
  );
  assert.equal(
    card('zh-TW', [
      { path: 'a.md', before: 'A。\n\nB。\n', after: 'A。\n\n\nB。\n' },
    ]).description.text,
    '修改技能檔\na.md\n\n（只改空白或換行）',
  );
});
