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
  before: string,
  after: string,
) {
  const workspace = mkdtempSync(join(tmpdir(), 'change-redaction-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const workdir = chatDirectory(workspace, chat);
  mkdirSync(join(workdir, path, '..'), { recursive: true });
  writeFileSync(join(workdir, path), before);
  return contentWriteCard(
    workspace,
    chat,
    action,
    { path, text: after },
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
