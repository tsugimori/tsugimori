import type { ApprovalText } from '@tsugimori/plugin-sdk';

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import type { ChangeNoun, FileChange } from '../src/change-card.ts';

import { approvalContentLimit } from '../src/approval-messages.ts';
import {
  changeCard,
  changeHunks,
  changeUnits,
  sentenceEdit,
} from '../src/change-card.ts';
import {
  prepareWorkspaceEdit,
  workspaceEditCard,
} from '../src/workspace-edit.ts';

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
      const hunks = changeHunks(before, after, prose);
      places += hunks.length;
      for (const hunk of hunks) {
        const sentences = (text: string) =>
          changeUnits(text, true).filter((unit) => unit.trim());
        const removed = sentences(hunk.removed);
        const added = sentences(hunk.added);
        // A run inserted into or removed from one sentence shows that run.
        const edit =
          prose && removed.length === 1 && added.length === 1
            ? sentenceEdit(
                removed[0]!.replace(/^[-*] /, ''),
                added[0]!.replace(/^[-*] /, ''),
              )
            : undefined;
        if (edit) {
          assert.ok(description.text.includes(edit.run), edit.run);
          continue;
        }
        for (const [units, other] of [
          [changeUnits(hunk.removed, prose), changeUnits(hunk.added, prose)],
          [changeUnits(hunk.added, prose), changeUnits(hunk.removed, prose)],
        ] as const)
          for (const unit of units)
            if (!other.includes(unit) && unit.trim())
              assert.ok(
                description.text.includes(unit.trim().replace(/^[-*] /, '')),
                `missing ${JSON.stringify(unit)}`,
              );
      }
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
  assertComplete(change('Second one.', 'Second one, inserted.'));
  assertComplete(change('Second one.', 'Second.'));
  assertComplete(change('First one.', 'Now first one.'));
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

const note = {
  en: '(full content in the .txt above)',
  'zh-TW': '（完整內容見 .txt）',
};
// Room for the places on a shortened card, before the count line.
const room = approvalContentLimit - 32;
const sentences = (word: string, count: number) =>
  Array.from(
    { length: count },
    (_, index) => `${word} ${index} ${'z'.repeat(90)}.`,
  );
// The most whole sentences, joined by spaces, that fit in `length`.
const fitting = (units: string[], length: number) => {
  let text = '';
  for (const unit of units) {
    const next = text ? text + ' ' + unit : unit;
    if (next.length > length) break;
    text = next;
  }
  return text;
};

test('a single new file longer than a card shows its start and points to the full content', () => {
  const after = sentences('Step', 60).join(' ') + '\n';
  for (const [locale, head] of [
    ['en', 'Add file\nnotes.md (new file)\n\n'],
    ['zh-TW', '新增檔案\nnotes.md（新檔案）\n\n'],
  ] as const) {
    const { description, preview } = card(
      locale,
      [{ path: 'notes.md', before: undefined, after }],
      undefined,
      'file',
    );
    assert.equal(description.text, head + after.trimEnd());
    const start = fitting(
      sentences('Step', 60),
      room - head.length - note[locale].length - 1,
    );
    assert.deepEqual(preview, {
      text: head + start + '\n' + note[locale],
      code: [],
    });
    assert.doesNotMatch(preview.text, /more change|還有/);
  }
});

test('a single long replacement shows the start of both sides and points to the full content', () => {
  const before = sentences('Old', 30).join(' ') + '\n';
  const after = sentences('New', 30).join(' ') + '\n';
  for (const [locale, head, was, now] of [
    ['en', 'Edit skill file: Rewrite\nSKILL.md\n\n', 'Before: ', 'After: '],
    ['zh-TW', '修改技能檔：Rewrite\nSKILL.md\n\n', '原本：', '改成：'],
  ] as const) {
    const { description, preview } = card(
      locale,
      [{ path: 'SKILL.md', before, after }],
      'Rewrite',
    );
    assert.equal(
      description.text,
      head + was + before.trimEnd() + '\n' + now + after.trimEnd(),
    );
    const each = Math.floor(
      (room -
        head.length -
        note[locale].length -
        1 -
        was.length -
        now.length -
        1) /
        2,
    );
    assert.deepEqual(preview, {
      text:
        head +
        was +
        fitting(sentences('Old', 30), each) +
        '\n' +
        now +
        fitting(sentences('New', 30), each) +
        '\n' +
        note[locale],
      code: [],
    });
    assert.doesNotMatch(preview.text, /more change|還有/);
  }
});

test('a long place after the first is counted, not cut', () => {
  const long = sentences('Long', 60).join(' ') + '\n';
  for (const [locale, text] of [
    ['en', 'Add file\na.md (new file)\n\nShort.\n\n1 more change'],
    ['zh-TW', '新增檔案\na.md（新檔案）\n\nShort.\n\n還有 1 處'],
  ] as const) {
    const { preview } = card(
      locale,
      [
        { path: 'a.md', before: undefined, after: 'Short.\n' },
        { path: 'b.md', before: undefined, after: long },
      ],
      undefined,
      'file',
    );
    assert.deepEqual(preview, { text, code: [] });
  }
});

test('a long summary and path are shortened so the start of the first place still fits', () => {
  const summary = 'Summary sentence. '.repeat(300).trim();
  const path = 'references/' + 'deep/'.repeat(400) + 'guide.md';
  for (const locale of locales) {
    const { description, preview } = card(
      locale,
      [{ path, before: undefined, after: sentences('Step', 60).join(' ') }],
      summary,
      'reference',
    );
    // The full content keeps the whole summary and path.
    assert.ok(description.text.includes(summary));
    assert.ok(description.text.includes(path));
    assert.ok(preview);
    assert.ok(preview.text.length <= approvalContentLimit);
    const [heading, label] = preview.text.split('\n');
    assert.ok(heading!.endsWith('Summary sentence.…'), heading);
    assert.ok(heading!.length <= 1600 + 32);
    // A path has no spaces, so it is cut at the last character that fits.
    assert.ok(label!.startsWith(path.slice(0, 1023) + '…'), label);
    assert.ok(label!.length <= 1024 + 16);
    assert.match(preview.text, /\n\nStep 0 z+\./);
    assert.ok(preview.text.endsWith('\n' + note[locale]));
  }
});

test('a first sentence longer than a card is cut at the last space that fits', () => {
  const words = Array.from({ length: 800 }, (_, index) => `word${index}`);
  const spaced = words.join(' ');
  const solid = 'x'.repeat(5000);
  for (const locale of locales) {
    const head =
      locale === 'en'
        ? 'Add file\nlong.md (new file)\n\n'
        : '新增檔案\nlong.md（新檔案）\n\n';
    const budget = room - head.length - note[locale].length - 1;
    const cut = card(
      locale,
      [{ path: 'long.md', before: undefined, after: spaced }],
      undefined,
      'file',
    ).preview!;
    const shown = spaced.slice(0, spaced.lastIndexOf(' ', budget));
    assert.equal(cut.text, head + shown + '\n' + note[locale]);
    // Without a space, the cut falls on the last character that fits.
    const solidCut = card(
      locale,
      [{ path: 'long.md', before: undefined, after: solid }],
      undefined,
      'file',
    ).preview!;
    assert.equal(
      solidCut.text,
      head + solid.slice(0, budget) + '\n' + note[locale],
    );
  }
});

// The workspace.edit request of approval 42145bd4 (messages seq 8188).
const approval42145bd4 = {
  summary:
    '開發技能：job.start 時自動附上本技能；派工寫明 commit 要帶 Ticket，以及等全套檢查的寫法',
  changes: [
    {
      path: 'skills/developing-tsugimori/SKILL.md',
      edits: [
        {
          old: 'description: 改 tsugimori 本身（程式、部署、實測、看板）前讀，要和 writing-code 一起讀：本部署的提交、/update、實測、看板與回報做法。\n---',
          new: 'description: 改 tsugimori 本身（程式、部署、實測、看板）前讀，要和 writing-code 一起讀：本部署的提交、/update、實測、看板與回報做法。\ntools: job.start\n---',
        },
        {
          old: '派工的需求裡不寫署名，也不叫 lead 手動加。',
          new: '派工的需求裡不寫署名，也不叫 lead 手動加；但要寫明每個 commit 都帶 `Ticket: #N`。',
        },
        {
          old: '建置或 coding agent 放背景跑，並確認 log 有在增加。',
          new: '建置或 coding agent 放背景跑，並確認 log 有在增加。派工要等別的全套檢查跑完再跑時，寫明只算實際的 `node --test` 行程（`pgrep -f "pnpm check"` 會比對到 lead 自己的命令列，永遠等不完），最多等 10 分鐘，時間到就直接跑。',
        },
      ],
    },
  ],
};

test('approval 42145bd4 shows an insertion at the end of a sentence without repeating the sentence', (t) => {
  const { path, edits } = approval42145bd4.changes[0]!;
  const workspace = mkdtempSync(join(tmpdir(), 'change-card-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  mkdirSync(join(workspace, dirname(path)), { recursive: true });
  writeFileSync(
    join(workspace, path),
    '---\nname: developing-tsugimori\n' +
      edits[0]!.old +
      '\n\n# 開發 tsugimori\n\n' +
      '- 提交：runner 工作的 commit 作者、committer 和 `Co-authored-by` 由 runner 照專案的「提交身分」選項自動處理，' +
      edits[1]!.old +
      '審查時核對結果。\n' +
      '- 長時間工作：互不相依的工作各開 worktree 同時進行；' +
      edits[2]!.old +
      '\n',
  );
  const { files } = prepareWorkspaceEdit(workspace, approval42145bd4);
  const added =
    '派工要等別的全套檢查跑完再跑時，寫明只算實際的 `node --test` 行程（`pgrep -f "pnpm check"` 會比對到 lead 自己的命令列，永遠等不完），最多等 10 分鐘，時間到就直接跑。';
  // Each place lists the paragraph it changes, collapsed after the places.
  const paragraphs = [
    '---\nname: developing-tsugimori\n' + edits[0]!.old,
    '- 提交：runner 工作的 commit 作者、committer 和 `Co-authored-by` 由 runner 照專案的「提交身分」選項自動處理，' +
      edits[1]!.old +
      '審查時核對結果。',
    '- 長時間工作：互不相依的工作各開 worktree 同時進行；' + edits[2]!.old,
  ];
  for (const [locale, title, places, context, place] of [
    [
      'zh-TW',
      '修改技能檔：',
      [
        '在「…看板與回報做法。」後面加上：\ntools: job.start',
        '在「…需求裡不寫署名，也不叫 lead 手動加」後面加上：；但要寫明每個 commit 都帶 `Ticket: #N`',
        '在「…並確認 log 有在增加。」後面加上：\n' + added,
      ],
      '前後文',
      (number: number) => `第 ${number} 處`,
    ],
    [
      'en',
      'Edit skill file: ',
      [
        'After “…看板與回報做法。”, add:\ntools: job.start',
        'After “…需求裡不寫署名，也不叫 lead 手動加”, add: ；但要寫明每個 commit 都帶 `Ticket: #N`',
        'After “…並確認 log 有在增加。”, add:\n' + added,
      ],
      'Context',
      (number: number) => `Change ${number}`,
    ],
  ] as const) {
    const head =
      title +
      approval42145bd4.summary +
      '\nskills/developing-tsugimori/SKILL.md\n\n' +
      places.map((text, index) => place(index + 1) + '\n' + text).join('\n\n') +
      '\n\n' +
      context +
      '\n';
    const quoted = paragraphs
      .map((text, index) => place(index + 1) + '\n' + text)
      .join('\n\n');
    assert.deepEqual(workspaceEditCard(approval42145bd4, files, locale), {
      description: {
        text: head + quoted,
        code: [],
        quotes: [{ offset: head.length, length: quoted.length }],
      },
    });
  }
});

const edited = (before: string, after: string, locale: Locale) =>
  card(locale, [{ path: 'a.md', before, after }]).description.text.replace(
    locale === 'en' ? 'Edit skill file\na.md\n\n' : '修改技能檔\na.md\n\n',
    '',
  );

test('a run removed inside a sentence shows the run and the text before it', () => {
  const before = '回報先講結果，再補需要對方做的事，細節等對方問再補。\n';
  const after = '回報先講結果，細節等對方問再補。\n';
  assert.equal(
    edited(before, after, 'zh-TW'),
    '刪掉：再補需要對方做的事，（在「回報先講結果，」後面）',
  );
  assert.equal(
    edited(before, after, 'en'),
    'Remove: 再補需要對方做的事， (after “回報先講結果，”)',
  );
});

test('a run inserted at the start of a sentence shows the text after it', () => {
  const sentence = '結果先講，細節等對方問再補，不要一次貼整份文件。';
  assert.equal(
    edited(sentence + '\n', '回報時' + sentence + '\n', 'zh-TW'),
    '在「結果先講，細節等對方問再補，不要一次貼整…」前面加上：回報時',
  );
  assert.equal(
    edited(sentence + '\n', '回報時' + sentence + '\n', 'en'),
    'Before “結果先講，細節等對方問再補，不要一次貼整…”, add: 回報時',
  );
});

test('a run removed at the start of a sentence shows the text that remains after it', () => {
  const before = '如果可以，回報先講結果，細節等對方問再補。\n';
  const after = '回報先講結果，細節等對方問再補。\n';
  assert.equal(
    edited(before, after, 'zh-TW'),
    '刪掉：如果可以，（在「回報先講結果，細節等對方問再補。」前面）',
  );
  assert.equal(
    edited(before, after, 'en'),
    'Remove: 如果可以， (before “回報先講結果，細節等對方問再補。”)',
  );
});

test('an anchor that occurs twice in the sentence grows away from the change until it is unique', () => {
  // In the middle, the anchor grows backward.
  const repeated =
    'x'.repeat(5) + 'abcdefghijklmnopqrst' + 'Q' + 'abcdefghijklmnopqrst';
  assert.equal(
    edited(repeated + '。\n', repeated + '加上。\n', 'zh-TW'),
    '在「…Qabcdefghijklmnopqrst」後面加上：加上',
  );
  // At the start, the anchor grows forward.
  const start =
    'abcdefghijklmnopqrst' + 'Q' + 'abcdefghijklmnopqrst' + 'y'.repeat(5);
  assert.equal(
    edited(start + '。\n', '加上' + start + '。\n', 'zh-TW'),
    '在「abcdefghijklmnopqrstQ…」前面加上：加上',
  );
});

test('two runs changed in one sentence keep the original and new text', () => {
  assert.equal(
    edited(
      'Reply with the result first and keep it short.\n',
      'Reply with the answer first and keep it brief.\n',
      'en',
    ),
    'Before: Reply with the result first and keep it short.\n' +
      'After: Reply with the answer first and keep it brief.',
  );
});

test('a summary over 1,600 characters and an oversized first place still fit on the card', () => {
  const summary = '這是摘要的一句話。'.repeat(250);
  const after = sentences('Step', 60).join(' ') + '\n';
  for (const [locale, title, label] of [
    ['en', 'Add file: ', 'notes.md (new file)'],
    ['zh-TW', '新增檔案：', 'notes.md（新檔案）'],
  ] as const) {
    const { description, preview } = card(
      locale,
      [{ path: 'notes.md', before: undefined, after }],
      summary,
      'file',
    );
    assert.ok(description.text.includes(summary));
    const shownSummary = '這是摘要的一句話。'.repeat(177) + '…';
    const head = title + shownSummary + '\n' + label + '\n\n';
    const start = fitting(
      sentences('Step', 60),
      room - head.length - note[locale].length - 1,
    );
    assert.deepEqual(preview, {
      text: head + start + '\n' + note[locale],
      code: [],
    });
    assert.ok(preview.text.length <= approvalContentLimit);
  }
});
