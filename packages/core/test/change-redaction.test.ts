import type { Config } from '@tsugimori/config';

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import type { FileChange } from '../src/change-card.ts';

import { approvalContentLimit } from '../src/approval-messages.ts';
import { changeCard, changeHunks } from '../src/change-card.ts';
import { chatDirectory, contentWriteCard } from '../src/content-write.ts';
import { secretRedactor } from '../src/tool-details.ts';

const locales = ['en', 'zh-TW'] as const;
type Locale = (typeof locales)[number];
const secret = 'saved-secret-value-123';
// The framework redaction: configured secrets and token patterns.
const redact = secretRedactor({ config: {} as Config }, [secret]);
const labels = {
  en: {
    rule: 'Edit rule file',
    file: 'Edit file',
    before: 'Before: ',
    after: 'After: ',
    masked: ' (changed content redacted)',
    context: 'Context',
    place: (number: number) => `Change ${number}`,
    inFile: '(context in the .txt above)',
  },
  'zh-TW': {
    rule: '修改規則檔',
    file: '修改檔案',
    before: '原本：',
    after: '改成：',
    masked: '（改動內容已遮蔽）',
    context: '前後文',
    place: (number: number) => `第 ${number} 處`,
    inFile: '（前後文見 .txt）',
  },
};

const chat = { adapterId: 'test', chatId: 'group' };

/** A rules.write or workspace.write card for a file in a temporary chat workdir. */
function writeCard(
  t: { after(fn: () => void): void },
  locale: Locale,
  action: 'rules.write' | 'workspace.write',
  path: string,
  before: string | undefined,
  after: string | undefined,
) {
  const workspace = mkdtempSync(join(tmpdir(), 'change-redaction-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const workdir = chatDirectory(workspace, chat);
  mkdirSync(join(workdir, path, '..'), { recursive: true });
  if (before !== undefined) writeFileSync(join(workdir, path), before);
  return contentWriteCard(
    workspace,
    chat,
    action,
    after === undefined ? { path, delete: true } : { path, text: after },
    locale,
    redact,
  )!;
}

test('rules.write and workspace.write cards list context and hide secrets on the card', (t) => {
  const paragraph = `Call the API with ${secret}. Keep replies short.`;
  const before = `# Replies\n\n${paragraph}\n\nOther advice.\n`;
  const after = before.replace('Keep replies short.', 'Keep replies brief.');
  for (const locale of locales) {
    const l = labels[locale];
    for (const [action, path, title] of [
      ['rules.write', 'rules/replies.md', l.rule],
      ['workspace.write', 'notes.md', l.file],
    ] as const) {
      const head =
        title +
        '\n' +
        path +
        '\n\n' +
        l.place(1) +
        '\n' +
        l.before +
        'Keep replies short.\n' +
        l.after +
        'Keep replies brief.\n\n' +
        l.context +
        '\n';
      const quoted =
        l.place(1) + '\nCall the API with [redacted]. Keep replies short.';
      assert.deepEqual(writeCard(t, locale, action, path, before, after), {
        description: {
          text: head + quoted,
          code: [],
          quotes: [{ offset: head.length, length: quoted.length }],
        },
      });
    }
  }
});

test('a change that only replaces a secret still shows as a place, marked as redacted', (t) => {
  const before = `Use the key ${secret} for the API.\n`;
  const after = 'Use the key sk-new-token for the API.\n';
  for (const locale of locales) {
    const l = labels[locale];
    // The whole paragraph is the place, and it has no neighbors to show.
    const card = writeCard(
      t,
      locale,
      'rules.write',
      'rules/api.md',
      before,
      after,
    );
    assert.deepEqual(card, {
      description: {
        text:
          l.rule +
          '\nrules/api.md\n\n' +
          l.before +
          'Use the key [redacted] for the API.\n' +
          l.after +
          'Use the key [redacted] for the API.' +
          l.masked,
        code: [],
      },
    });
  }
});

test('known limits: a pattern can hide text that is not a secret, and an unknown secret stays visible', (t) => {
  // "password: 請自行設定" matches the token pattern and is hidden.
  const before = 'Setup.\n';
  const after =
    'Setup. password: 請自行設定 and hunter2-unknown-secret stay.\n';
  for (const locale of locales) {
    const card = writeCard(
      t,
      locale,
      'rules.write',
      'rules/setup.md',
      before,
      after,
    );
    assert.match(card.description.text, /password: \[redacted\]/);
    assert.doesNotMatch(card.description.text, /請自行設定/);
    // A secret that is neither configured nor shaped like a token is shown.
    assert.match(card.description.text, /hunter2-unknown-secret/);
  }
});

test('redaction never moves a place into the count, and the full content hides secrets too', () => {
  const lines = Array.from(
    { length: 20 },
    (_, index) => `Line ${index} uses ${secret} ${'x'.repeat(200)}.`,
  );
  const before = lines.join('\n\n') + '\n';
  const after = before.replaceAll(/Line (\d+)/g, 'Row $1');
  const files: FileChange[] = [{ path: 'notes.md', before, after }];
  const places = changeHunks(before, after, true).length;
  for (const locale of locales) {
    const card = changeCard({
      context: true,
      files,
      locale,
      noun: 'file',
      redact,
    });
    assert.ok(card.preview);
    assert.doesNotMatch(card.description.text, new RegExp(secret));
    assert.doesNotMatch(card.preview.text, new RegExp(secret));
    assert.ok(card.preview.text.length <= approvalContentLimit + 32);
    const plain = changeCard({ files, locale, noun: 'file' });
    // The same places show as without redaction: shown plus counted is all.
    const count = (text: string) =>
      Number(
        /(\d+) more changes?|還有 (\d+) 處/.exec(text)?.slice(1).find(Boolean),
      );
    const shown = (text: string) =>
      text.split('\n\n').filter((block) => /^(?:Before|原本)/m.test(block))
        .length;
    assert.equal(shown(card.preview.text) + count(card.preview.text), places);
    assert.equal(count(card.preview.text), count(plain.preview!.text));
    assert.ok(card.preview.text.endsWith(labels[locale].inFile));
  }
});

test('new and deleted files without secrets look as before context and redaction', (t) => {
  for (const [locale, rule, file, created, deleted] of [
    [
      'en',
      'Add rule file',
      'Add file',
      ' (new file)',
      'Delete rule file\nrules/old.md (delete this file)',
    ],
    [
      'zh-TW',
      '新增規則檔',
      '新增檔案',
      '（新檔案）',
      '刪除規則檔\nrules/old.md（刪除這個檔案）',
    ],
  ] as const) {
    const content = '# Tone\n\nLead with the result. Keep replies short.\n';
    assert.deepEqual(
      writeCard(t, locale, 'rules.write', 'rules/tone.md', undefined, content),
      {
        description: {
          text: `${rule}\nrules/tone.md${created}\n\n${content.trimEnd()}`,
          code: [],
        },
      },
    );
    assert.deepEqual(
      writeCard(t, locale, 'workspace.write', 'notes.md', undefined, content),
      {
        description: {
          text: `${file}\nnotes.md${created}\n\n${content.trimEnd()}`,
          code: [],
        },
      },
    );
    assert.deepEqual(
      writeCard(t, locale, 'rules.write', 'rules/old.md', content, undefined),
      { description: { text: deleted, code: [] } },
    );
  }
});

for (const [length, value] of [
  ['longer', secret],
  ['shorter', 'k3y9'],
] as const) {
  test(`changes that only replace a secret ${length} than [redacted] keep the same count when the card is shortened`, () => {
    const hide = secretRedactor({ config: {} as Config }, [value]);
    const lines = Array.from(
      { length: 20 },
      (_, index) => `Line ${index} ${'y'.repeat(200)} uses ${value}.`,
    );
    const before = lines.join('\n\n') + '\n';
    const after = before.replaceAll(value, 'sk-replaced-token');
    const files: FileChange[] = [{ path: 'notes.md', before, after }];
    const count = (text: string) =>
      Number(
        /(\d+) more changes?|還有 (\d+) 處/.exec(text)?.slice(1).find(Boolean),
      );
    for (const locale of locales) {
      const plain = changeCard({ files, locale, noun: 'file' });
      const hidden = changeCard({
        context: true,
        files,
        locale,
        noun: 'file',
        redact: hide,
      });
      assert.ok(plain.preview && hidden.preview);
      assert.ok(count(plain.preview.text) > 0);
      assert.equal(count(hidden.preview.text), count(plain.preview.text));
      // Every place is in the full content, each marked as redacted.
      assert.equal(
        hidden.description.text.split(labels[locale].masked).length - 1,
        20,
      );
      assert.doesNotMatch(hidden.description.text, new RegExp(value));
    }
  });
}

test('a card whose redacted context passes 3,500 characters shows no context or numbers and points to the full content', () => {
  // The context repeats a short secret, so redaction makes it longer: the
  // original card has room for the context, the redacted one does not.
  const short = 'k3y9';
  const hide = secretRedactor({ config: {} as Config }, [short]);
  const before = Array.from(
    { length: 6 },
    (_, index) =>
      `Para ${index} first sentence. ` +
      `Use ${short} now. `.repeat(28) +
      `Para ${index} last sentence.`,
  ).join('\n\n');
  const after = before.replaceAll('first sentence', 'opening sentence');
  const files: FileChange[] = [{ path: 'rules/keys.md', before, after }];
  for (const locale of locales) {
    const l = labels[locale];
    const original = changeCard({ context: true, files, locale, noun: 'rule' });
    // Without redaction the card has room for its numbers and context.
    assert.equal(original.preview, undefined);
    assert.ok(original.description.quotes?.length);
    const card = changeCard({
      context: true,
      files,
      locale,
      noun: 'rule',
      redact: hide,
    });
    const places = Array.from(
      { length: 6 },
      (_, index) =>
        `${l.before}Para ${index} first sentence.\n${l.after}Para ${index} opening sentence.`,
    );
    assert.deepEqual(card.preview, {
      text:
        [l.rule + '\nrules/keys.md', ...places].join('\n\n') +
        '\n\n' +
        l.inFile,
      code: [],
    });
    // The full content sent before the card numbers every place and lists
    // its redacted context.
    assert.ok(card.description.text.length > approvalContentLimit);
    assert.equal(card.description.quotes?.length, 1);
    for (let index = 0; index < 6; index++) {
      assert.ok(card.description.text.includes(l.place(index + 1) + '\n'));
      assert.ok(
        card.description.text.includes(
          `${l.place(index + 1)}\nPara ${index} first sentence. Use [redacted] now.`,
        ),
      );
    }
    assert.doesNotMatch(card.description.text, new RegExp(short));
  }
});
