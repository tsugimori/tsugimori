import type { Page } from 'playwright-core';

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { extractRenderedXPosts, xPostTime } from '../src/browser-posts.ts';
import {
  collectPosts,
  formatPosts,
  readPostsOnPage,
  readPostsTarget,
} from '../src/web-read-posts.ts';
import { FakePostsPage, parseHtml } from './fixtures/fake-dom.ts';
import { testBrowserTiming } from './fixtures/timing.ts';

/**
 * `<main>` of pages that X's current web client rendered on 2026-12-11, with
 * class names, SVG paths, and scripts removed. The client has no
 * `data-testid` attributes and no `<time>` elements; a post is an article
 * whose own link is `/<author>/status/<id>`.
 */
const markup = (name: string) =>
  readFileSync(new URL(`fixtures/${name}.html`, import.meta.url), 'utf8');

async function readFixture(name: string, source: string) {
  const page = new FakePostsPage(() => ({ body: parseHtml(markup(name)) }));
  const target = readPostsTarget(source);
  const read = await readPostsOnPage(
    page as unknown as Page,
    target,
    AbortSignal.timeout(20_000),
    undefined,
    testBrowserTiming,
  );
  return formatPosts(target, read, collectPosts(target, read), 'main');
}

const content = (value: string) =>
  (JSON.parse(value) as { content: string }).content;

test('a status page of the current X client returns the post and its replies', async () => {
  const result = await readFixture(
    'x-web-status',
    'https://x.com/hololive_dreams/status/2129396116664012826',
  );
  assert.equal(result.extraction, 'ok');
  const post = result.post!;
  assert.equal(post.id, '2129396116664012826');
  assert.equal(content(post.author), 'hololive_dreams');
  // The page shows "2:02 AM · Dec 6, 2026"; the time comes from the ID.
  assert.equal(post.time, '2026-12-06T02:02:51.136Z');
  assert.match(content(post.text), /^\/／\n「Your Present, Me♡」ガチャ開催🎀/u);
  assert.match(content(post.text), /#ホロドリ$/u);
  assert.deepEqual(post.media, [
    {
      kind: 'image',
      url: 'https://pbs.twimg.com/media/HY0b4i2bEAEeFPz?format=jpg&name=large',
    },
  ]);
  assert.deepEqual(
    result.replies?.map(({ author, id, media, time }) => [
      content(author),
      id,
      media.length,
      time,
    ]),
    [
      ['reply_author_1', '2129397988061815122', 1, '2026-12-06T02:10:17.312Z'],
      ['reply_author_2', '2129398296489992627', 0, '2026-12-06T02:11:30.847Z'],
      ['reply_author_3', '2129423842317922438', 2, '2026-12-06T03:53:01.447Z'],
    ],
  );
  assert.equal(
    content(result.replies![1]!.text),
    'なんで急に選べるピックアップ消したんだ？バグ？',
  );
});

test('a timeline of the current X client keeps quoted posts inside the post that quotes them', async () => {
  const page = new FakePostsPage(() => ({
    body: parseHtml(markup('x-web-timeline')),
  }));
  await page.goto('https://x.com/hololive_dreams');
  const posts = await extractRenderedXPosts(page as unknown as Page);
  assert.deepEqual(
    posts.map(({ id }) => id),
    [
      '2129396116664012826',
      '2129441956745155066',
      '2129414537598337508',
      '2129380307917025462',
      '2129187782287413516',
    ],
  );
  const quoting = posts[1]!;
  // The quoted post is rendered as an article inside a link card.
  assert.doesNotMatch(quoting.text, /最終日🎉/u);
  assert.match(quoting.text, /^▷▷◤ 📺#AGF_KOREA_2026 3日目/u);
  assert.deepEqual(quoting.mediaUrls, []);
  assert.deepEqual(quoting.links, ['https://t.co/4rGgp97iEa']);
  assert.ok(posts.every(({ author }) => author === 'hololive_dreams'));
  assert.ok(posts.every(({ time }) => time?.startsWith('2026-12-0')));
});

test('an X search returns the posts of the current client timeline markup', async () => {
  // Search results use the same timeline post markup as this profile page.
  const result = await readFixture(
    'x-web-timeline',
    'https://x.com/search?q=from%3Ahololive_dreams&f=live',
  );
  assert.equal(result.extraction, 'ok');
  assert.equal(result.posts?.length, 5);
  assert.equal(
    result.posts?.[0]?.url,
    'https://x.com/hololive_dreams/status/2129396116664012826',
  );
});

test('an X post time comes from its Snowflake ID', () => {
  assert.equal(xPostTime('2129396116664012826'), '2026-12-06T02:02:51.136Z');
  assert.equal(xPostTime('20'), undefined);
});
