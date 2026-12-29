import type { OutboundMessage } from '@tsugimori/plugin-sdk';

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { plainText, renderText } from '../src/text.ts';

const peer = '8:live:peer';
const render = (text: string, options: Partial<OutboundMessage> = {}) =>
  renderText({ chatId: 'chat', format: 'markdown', text, ...options });
const html = (text: string) => render(text).content;

function assertBalanced(content: string) {
  const open: string[] = [];
  for (const [, closing, name] of content.matchAll(
    /<(\/?)(p|ul|ol|li|strong|em|code|a|span|readonly)\b[^>]*>/gu,
  )) {
    if (!closing) {
      assert.ok(name !== 'p' || !open.length, content);
      open.push(name!);
    } else assert.equal(open.pop(), name, content);
  }
  assert.deepEqual(open, [], content);
}

test('spaces paragraphs, bold titles and list items', () => {
  const content = html(
    'The move is done.\n\n**What changed**\n\n- First point\n- Second point\n- Third point\n\n**Next**\n- Last point',
  );
  assert.equal(
    content,
    '<p>The move is done.</p><p>&nbsp;</p>' +
      '<p><strong>What changed</strong></p><p>&nbsp;</p>' +
      '<ul><li>First point<br>&nbsp;</li><li>Second point<br>&nbsp;</li><li>Third point</li></ul><p>&nbsp;</p>' +
      '<p><strong>Next</strong></p><ul><li>Last point</li></ul>',
  );
  assert.equal(
    plainText(content),
    'The move is done.\n\nWhat changed\n\n• First point\n• Second point\n• Third point\n\nNext\n• Last point',
  );
});

test('puts one empty paragraph between paragraphs and none at the ends', () => {
  const content = html('\n\nOne\nsame\n\n\n \n\nTwo\n\n');
  assert.equal(content, '<p>One<br>same</p><p>&nbsp;</p><p>Two</p>');
  assert.equal(plainText(content), 'One\nsame\n\nTwo');
});

test('puts an empty paragraph before a title without a blank line', () => {
  assert.equal(
    html('# Top\nText\n## Next\n- a\n**Bold title**'),
    '<p><strong>Top</strong><br>Text</p><p>&nbsp;</p><p><strong>Next</strong></p>' +
      '<ul><li>a</li></ul><p>&nbsp;</p><p><strong>Bold title</strong></p>',
  );
});

test('keeps the written numbers of ordered lists', () => {
  const content = html('3. c\n4. d\n\n7. g');
  assert.equal(
    content,
    '<ol start="3"><li>c<br>&nbsp;</li><li>d<br>&nbsp;</li></ol><ol start="7"><li>g</li></ol>',
  );
  assert.equal(plainText(content), '3. c\n4. d\n7. g');
  assert.equal(html('1. a\n1. b'), '<ol><li>a<br>&nbsp;</li><li>b</li></ol>');
});

test('nests lists and keeps indented text in its item', () => {
  const content = html(
    '1. one\n   more\r\n   text\n   - inner\n     - deep\n\n   tail\n2. two\n\nend',
  );
  assert.equal(
    content,
    '<ol><li>one<br>more<br>text<br>&nbsp;<ul><li>inner<br>&nbsp;<ul><li>deep</li></ul></li></ul>tail<br>&nbsp;</li>' +
      '<li>two</li></ol><p>&nbsp;</p><p>end</p>',
  );
  assertBalanced(content);
  assert.equal(plainText(html('- a\n  - b\n- c')), '• a\n  • b\n• c');
});

test('keeps formatting, links and mentions inside list items', () => {
  const output = render(
    '- **bold** _it_ `code`\n- [Site](https://example.test/) [Peer](teams://user?id=8:live:peer)\n- `[Peer](teams://user?id=8:live:other)`',
  );
  assert.match(
    output.content,
    /^<ul><li><strong>bold<\/strong> <em>it<\/em> <code>code<\/code><br>&nbsp;<\/li><li><a href="https:\/\/example\.test\/">Site<\/a> <readonly .*<\/readonly><br>&nbsp;<\/li><li><code>\[Peer\]/,
  );
  assertBalanced(output.content);
  assert.deepEqual(
    JSON.parse(output.properties.mentions!).map(
      ({ mri }: { mri: string }) => mri,
    ),
    [peer],
  );
});

test('turns table rows into spaced lists', () => {
  assert.equal(
    html('| Name | Port |\n|---|---|\n| web | 80 |\n| ssh | 22 |'),
    '<p><strong>web</strong></p><ul><li>Port: 80</li></ul><p>&nbsp;</p>' +
      '<p><strong>ssh</strong></p><ul><li>Port: 22</li></ul>',
  );
});

test('keeps quoted text and lists marked and balanced', () => {
  const content = html('> said\n>\n> - **a**\n> - b\n\nreply');
  assert.equal(
    content,
    '<p>› said</p><p>&nbsp;</p><ul><li>› <strong>a</strong><br>&nbsp;</li><li>› b</li></ul><p>&nbsp;</p><p>reply</p>',
  );
});

test('keeps blank lines and list-like lines inside code blocks', () => {
  assert.equal(
    html('Run\n\n```\na\n\n\n- b\n1. c\n\n# d\n```'),
    '<p>Run</p><p>&nbsp;</p><p>a<br><br><br>- b<br>1. c<br><br># d</p>',
  );
  assert.equal(
    html('- ```\n  a\n\n  - b\n  ```\n- c'),
    '<ul><li>a<br><br>- b<br>&nbsp;</li><li>c</li></ul>',
  );
});

test('escapes HTML from the source in paragraphs and lists', () => {
  assert.equal(
    html('<ul><li>x</li></ul>\n\n- <b>y</b> &nbsp;'),
    '<p>&lt;ul&gt;&lt;li&gt;x&lt;/li&gt;&lt;/ul&gt;</p><p>&nbsp;</p><ul><li>&lt;b&gt;y&lt;/b&gt; &amp;nbsp;</li></ul>',
  );
});

test('starts with the recipients even when the message starts with a list', () => {
  const { content } = render('- a', { mentions: [peer] });
  assert.match(
    content,
    /^<p><readonly .*<\/readonly> <\/p><ul><li>a<\/li><\/ul>$/,
  );
  assert.match(
    render('\n\nHi', { mentions: [peer] }).content,
    /<\/readonly> Hi<\/p>$/,
  );
});

test('leaves messages that are not Markdown unchanged', () => {
  const text = 'One\n\n\n- **a**\n1. b';
  const expected = '<p>One</p><p>- **a**<br>1. b</p>';
  assert.equal(renderText({ chatId: 'chat', text }).content, expected);
  assert.equal(
    renderText({
      chatId: 'chat',
      text: 'a\n\nb\n\nc',
      entities: [
        { type: 'code', offset: 0, length: 4 },
        { type: 'bold', offset: 6, length: 1 },
      ],
    }).content,
    '<p><code>a<br><br>b</code></p><p><strong>c</strong></p>',
  );
});

test('limits the text to 20000 characters, not its HTML', () => {
  const item = '- 12345678\n';
  assert.doesNotThrow(() => render(item.repeat(1800)));
  assert.doesNotThrow(() => render('x'.repeat(20_000)));
  assert.throws(() => render('x'.repeat(20_001)), /20000 characters/);
  assert.throws(() => render('\n\n'), /nonempty/);
  assert.equal(
    renderText(
      { chatId: 'chat', format: 'markdown', text: '' },
      undefined,
      true,
    ).content,
    '',
  );
});

test('reads lists written in Teams with their markers', () => {
  assert.equal(
    plainText(
      '<p>Hi</p>\n<ul>\n<li>a</li>\n<li><p>b</p></li>\n</ul>\n<ol start="2"><li>c</li></ol><p>&nbsp;</p><p>end</p>',
    ),
    'Hi\n\n• a\n• b\n\n2. c\n\nend',
  );
  assert.equal(plainText('a</li><li>b'), 'a\nb');
});
