import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  decodePart,
  extractCodes,
  extractLinks,
  htmlToText,
  mailBody,
  redactSnippet,
  truncate,
} from '../src/text.ts';

test('htmlToText strips scripts, styles, head, comments, and tags', () => {
  const html = `<html><head><title>T</title><style>.a{color:red}</style></head>
<body><script>alert("x")</script><!-- hidden --><p>Hello&nbsp;<b>there</b> &amp; welcome</p>
<div>Code:<br>123&#52;56</div><table><tr><td>A</td><td>B</td></tr></table>
<noscript>enable js</noscript></body></html>`;
  assert.equal(
    htmlToText(html),
    'Hello there & welcome\n\nCode:\n123456\n\nA B',
  );
});

test('decodePart removes transfer encodings and converts charsets', () => {
  assert.equal(
    decodePart(
      Buffer.from(Buffer.from('驗證碼 482913').toString('base64')),
      'base64',
      'utf-8',
    ),
    '驗證碼 482913',
  );
  assert.equal(
    decodePart(
      Buffer.from('Caf=E9 cr=E8me=\r\n br=FBl=E9e'),
      'quoted-printable',
      'iso-8859-1',
    ),
    'Café crème brûlée',
  );
  assert.equal(
    decodePart(Buffer.from('plain'), '7bit', 'unknown-charset'),
    'plain',
  );
});

test('extractCodes finds codes near keywords in several languages', () => {
  assert.deepEqual(extractCodes('Your verification code is 482913.'), [
    '482913',
  ]);
  assert.deepEqual(extractCodes('您的驗證碼：735102，10 分鐘內有效。'), [
    '735102',
  ]);
  assert.deepEqual(extractCodes('認証コード 5521'), ['5521']);
  assert.deepEqual(extractCodes('Use code K7Q-2PX to sign in'), ['K7Q-2PX']);
  assert.deepEqual(extractCodes('Your one-time code: 123 456'), ['123 456']);
  assert.deepEqual(extractCodes('839201 is your OTP'), ['839201']);
});

test('extractCodes ignores years, words, long numbers, and text without keywords', () => {
  assert.deepEqual(extractCodes('Order 123456 shipped'), []);
  assert.deepEqual(
    extractCodes('Confirm your ACCOUNT now. © 2026 Example'),
    [],
  );
  assert.deepEqual(extractCodes('Verify: call 0912345678901 today'), []);
  assert.deepEqual(
    extractCodes('Verify at https://example.com/verify?token=482913'),
    [],
  );
});

test('extractLinks returns HTTP links with anchor text and decoded entities', () => {
  const html =
    '<a href="https://example.com/verify?a=1&amp;b=2">Verify <b>email</b></a>' +
    "<a href='mailto:x@example.com'>mail</a><a href=javascript:alert(1)>x</a>" +
    '<a href="https://example.com/verify?a=1&amp;b=2">again</a>';
  assert.deepEqual(extractLinks(html, 'see https://example.org/help.'), [
    { url: 'https://example.com/verify?a=1&b=2', text: 'Verify email' },
    { url: 'https://example.org/help' },
  ]);
});

test('truncate marks cut text', () => {
  assert.deepEqual(truncate('short', 10), { text: 'short', truncated: false });
  const { text, truncated } = truncate('x'.repeat(30), 10);
  assert.equal(truncated, true);
  assert.equal(text, `${'x'.repeat(10)}\n[… truncated 20 more characters]`);
});

test('extractCodes accepts a code right after a colon and keeps year-like codes', () => {
  assert.deepEqual(extractCodes('Code:482913'), ['482913']);
  assert.deepEqual(extractCodes('OTP:4829'), ['4829']);
  assert.deepEqual(extractCodes('Your verification code is 2024.'), ['2024']);
  // Times and copyright years are still skipped.
  assert.deepEqual(extractCodes('Code sent at 10:30:45'), []);
  assert.deepEqual(extractCodes('Your code is 5521. © 2024 Example Inc.'), [
    '5521',
  ]);
});

test('extractLinks ends an unclosed anchor at the next anchor', () => {
  const html =
    '<a href="https://a.example/1">first<p>text ' +
    '<a href="https://a.example/2">second</a>';
  assert.deepEqual(extractLinks(html, ''), [
    { url: 'https://a.example/1', text: 'first text' },
    { url: 'https://a.example/2', text: 'second' },
  ]);
});

test('mailBody prefers HTML over a stub plain part and keeps a useful plain part', () => {
  const html = '<p>Your code is <b>771204</b></p>';
  assert.deepEqual(mailBody('Hi', 'View this email in your browser.', html), {
    text: 'Your code is 771204',
    codes: ['771204'],
    links: [],
  });
  assert.equal(
    mailBody('Hi', 'Your code is 771204', `${html}<p>${'x'.repeat(10)}</p>`)
      .text,
    'Your code is 771204',
  );
});

test('redactSnippet hides codes and numbers of four or more digits', () => {
  assert.equal(
    redactSnippet(
      'Your verification code is 482913. Call 0912-345-678 by 3 pm.',
    ),
    'Your verification code is [code]. Call [number] by 3 pm.',
  );
  assert.equal(redactSnippet('Room 12, floor 3'), 'Room 12, floor 3');
});
