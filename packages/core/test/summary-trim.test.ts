import assert from 'node:assert/strict';
import { test } from 'node:test';

import { trimSummary } from '../src/summary-trim.ts';

/** Section names of a real multi-section summary, in each locale. */
const locales = {
  en: {
    names: [
      'Environment',
      'Permissions',
      'Preference rules',
      'Merge flow',
      'Events',
      'To check',
      'Runner',
      'Closed',
      'Ticket status',
    ],
    entry: (section: string, index: number, fill: string) =>
      `${section} entry ${index}: ${fill}.`,
    fill: 'the owner asked for this and it still applies',
  },
  'zh-TW': {
    names: [
      '環境',
      '權限',
      '偏好規則',
      '合併流程',
      '事件',
      '待查',
      'runner',
      '已關',
      '單況',
    ],
    entry: (section: string, index: number, fill: string) =>
      `${section}第 ${index} 條：${fill}。`,
    fill: '日太要求的事情，目前仍然有效，請照做',
  },
} as const;

type Locale = keyof typeof locales;

function summary(locale: Locale, counts: number[], repeat = 1) {
  const { entry, fill, names } = locales[locale];
  return names
    .map(
      (name, section) =>
        `## ${name}\n` +
        Array.from(
          { length: counts[section]! },
          (_, index) => `- ${entry(name, index + 1, fill.repeat(repeat))}`,
        ).join('\n'),
    )
    .join('\n\n');
}

function entries(text: string, locale: Locale) {
  const result = new Map<string, number[]>();
  let section = '';
  for (const line of text.split('\n')) {
    const heading = /^## (.+)$/u.exec(line);
    if (heading) {
      section = heading[1]!;
      result.set(section, []);
    } else if (line.startsWith('- ')) {
      const index = /(\d+)/u.exec(line.slice(2 + section.length))![1];
      result.get(section)!.push(Number(index));
    }
  }
  for (const name of result.keys())
    assert.ok((locales[locale].names as readonly string[]).includes(name));
  return result;
}

/** Every line is whole: a heading, a blank line, or a full entry. */
function assertWhole(text: string, locale: Locale, limit: number) {
  assert.ok(text.length <= limit, `${text.length} > ${limit}`);
  const end = locale === 'en' ? '.' : '。';
  for (const line of text.split('\n'))
    assert.ok(
      !line || line.startsWith('## ') || line.endsWith(end),
      `half line: ${line}`,
    );
}

for (const locale of Object.keys(locales) as Locale[]) {
  const names = locales[locale].names;
  const last = names.at(-1)!;

  test(`summary trim step 1 (${locale}): middle sections lose their oldest entries in turn`, () => {
    const text = summary(locale, [3, 4, 4, 4, 6, 4, 4, 6, 5]);
    const limit = text.length - 250;
    const { removed, text: trimmed } = trimSummary(text, limit);
    assertWhole(trimmed, locale, limit);
    const kept = entries(trimmed, locale);
    assert.deepEqual([...kept.keys()], names);
    assert.ok(removed > 0);
    assert.deepEqual(kept.get(names[0]), [1, 2, 3]);
    assert.deepEqual(kept.get(last), [1, 2, 3, 4, 5]);
    for (const name of names.slice(1, -1)) {
      const indexes = kept.get(name)!;
      assert.ok(indexes.length >= 1);
      // Only the oldest entries are gone.
      assert.equal(indexes.at(-1), indexes.length + (indexes[0]! - 1));
    }
    // Each middle section lost at most one more entry than any other.
    const lost = names
      .slice(1, -1)
      .map(
        (name, index) => [4, 4, 4, 6, 4, 4, 6][index]! - kept.get(name)!.length,
      );
    assert.ok(Math.max(...lost) - Math.min(...lost) <= 1);
    assert.ok(kept.get(names[1])!.length > 0);
    assert.ok(kept.get(names[2])!.length > 0);
  });

  test(`summary trim step 2 (${locale}): middle sections go whole from the one next to the last section`, () => {
    const text = summary(locale, [2, 3, 3, 3, 3, 3, 3, 3, 4], 8);
    const once = summary(locale, [2, 1, 1, 1, 1, 1, 1, 1, 4], 8);
    // Room for the first and last sections and a few middle ones.
    const limit = once.length - 3 * (once.length / 15);
    const { text: trimmed } = trimSummary(text, limit);
    assertWhole(trimmed, locale, limit);
    const kept = entries(trimmed, locale);
    const middle = names.slice(1, -1);
    const remaining = middle.filter((name) => kept.has(name));
    assert.ok(remaining.length < middle.length);
    assert.ok(remaining.length > 0);
    // The sections that are left are the top ones, so permissions and
    // preference rules outlive the closed section.
    assert.deepEqual(remaining, middle.slice(0, remaining.length));
    assert.equal(kept.has(names[7]), false);
    assert.ok(kept.has(names[1]) && kept.has(names[2]));
    for (const name of remaining) assert.equal(kept.get(name)!.length, 1);
    assert.deepEqual(kept.get(names[0]), [1, 2]);
    assert.deepEqual(kept.get(last), [1, 2, 3, 4]);
  });

  test(`summary trim step 3 (${locale}): the last section loses its oldest entries and keeps the newest`, () => {
    const text = summary(locale, [2, 2, 2, 2, 2, 2, 2, 2, 8], 6);
    const withoutMiddle = summary(locale, [2, 0, 0, 0, 0, 0, 0, 0, 8], 6);
    const limit = withoutMiddle.length - 600;
    const { text: trimmed } = trimSummary(text, limit);
    assertWhole(trimmed, locale, limit);
    const kept = entries(trimmed, locale);
    assert.deepEqual([...kept.keys()], [names[0], last]);
    assert.deepEqual(kept.get(names[0]), [1, 2]);
    const status = kept.get(last)!;
    assert.ok(status.length < 8);
    assert.equal(status.at(-1), 8);
    assert.deepEqual(
      status,
      Array.from(
        { length: status.length },
        (_, i) => 8 - status.length + 1 + i,
      ),
    );
  });

  test(`summary trim step 4 (${locale}): the first section loses entries from its end last`, () => {
    const text = summary(locale, [6, 2, 2, 2, 2, 2, 2, 2, 3], 6);
    const rest = summary(locale, [6, 0, 0, 0, 0, 0, 0, 0, 1], 6);
    const limit = rest.length - 600;
    const { text: trimmed } = trimSummary(text, limit);
    assertWhole(trimmed, locale, limit);
    const kept = entries(trimmed, locale);
    assert.deepEqual(kept.get(last), [3]);
    const first = kept.get(names[0])!;
    assert.ok(first.length < 6 && first.length > 0);
    assert.deepEqual(
      first,
      Array.from({ length: first.length }, (_, i) => i + 1),
    );
  });
}

test('summary trim leaves a summary within the limit unchanged', () => {
  const text = summary('en', [2, 2, 2, 2, 2, 2, 2, 2, 2]);
  assert.deepEqual(trimSummary(text, text.length), { text, removed: 0 });
});

test('summary trim splits a summary without headings at blank lines and keeps item continuations', () => {
  const text = [
    'Owner prefers short replies.',
    '',
    '- Old event happened.',
    '  It took a while.',
    '- Newer event happened.',
    '',
    '- Ticket waits for an answer.',
    '- Latest ticket is open.',
  ].join('\n');
  const { text: trimmed } = trimSummary(text, text.length - 1);
  assert.equal(
    trimmed,
    [
      'Owner prefers short replies.',
      '',
      '- Newer event happened.',
      '',
      '- Ticket waits for an answer.',
      '- Latest ticket is open.',
    ].join('\n'),
  );
});

test('summary trim ends a single oversized entry at a sentence end', () => {
  const text = `- ${'One sentence here. '.repeat(20)}`;
  const { text: trimmed } = trimSummary(text, 100);
  assert.ok(trimmed.length <= 100);
  assert.ok(trimmed.endsWith('here.'));
});
