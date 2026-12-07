import assert from 'node:assert/strict';
import { test } from 'node:test';

import { skillFrontmatter } from '../src/skills.ts';

const skillDescription = (text: string, name: string) =>
  skillFrontmatter(text, name)?.description;

test('reads single- and double-quoted skill frontmatter', () => {
  assert.equal(
    skillDescription(
      `\uFEFF---\r\nname: 'research'\r\ndescription: "Find the owner's sources: start here."\r\n---\r\nProcedure`,
      'research',
    ),
    "Find the owner's sources: start here.",
  );
  assert.equal(
    skillDescription(
      `---\nname: "research"\ndescription: 'Find "primary" sources.'\n---`,
      'research',
    ),
    'Find "primary" sources.',
  );
});

test('reads unquoted skill frontmatter and ignores unknown keys', () => {
  assert.equal(
    skillDescription(
      '---\nname: research\ncategory: documents\ndescription: Find sources: start here.  \n---\nProcedure',
      'research',
    ),
    'Find sources: start here.',
  );
});

test('rejects missing skill frontmatter and missing required fields', () => {
  for (const text of [
    'Procedure',
    'Procedure\n---\nname: research\ndescription: Find sources.\n---',
    '---\nname: research\ndescription: Find sources.',
    '---\nname: research\n---',
    '---\ndescription: Find sources.\n---',
  ]) {
    assert.equal(skillDescription(text, 'research'), undefined, text);
  }
});

test('rejects malformed skill frontmatter lines', () => {
  for (const line of [
    'description Find sources.',
    'description: "Find sources.',
    `description: 'Find sources."`,
    'description: "Find sources." more',
    'description: [missing brace',
    'description: Find sources.\nunknown: "unfinished',
    'description: Find sources.\ndescription: Duplicate.',
  ]) {
    const text = `---\nname: research\n${line}\n---`;
    assert.equal(skillDescription(text, 'research'), undefined, line);
  }
});

test('reads the tools a skill declares', () => {
  assert.deepEqual(
    skillFrontmatter(
      '---\nname: research\ndescription: Find sources.\ntools: web.fetch, WebSearch,web.fetch\n---',
      'research',
    ),
    { description: 'Find sources.', tools: ['web.fetch', 'WebSearch'] },
  );
  assert.deepEqual(
    skillFrontmatter(
      '---\nname: research\ndescription: Find sources.\n---',
      'research',
    )?.tools,
    [],
  );
  for (const tools of ['web.fetch,', 'web fetch', '"web.fetch, , job.start"'])
    assert.equal(
      skillFrontmatter(
        `---\nname: research\ndescription: Find sources.\ntools: ${tools}\n---`,
        'research',
      ),
      undefined,
      tools,
    );
});
