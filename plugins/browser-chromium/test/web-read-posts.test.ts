import type { BrowserSite } from '@tsugimori/plugin-sdk';
import type { TestContext } from 'node:test';
import type { Page } from 'playwright-core';

import { ToolFailure } from '@tsugimori/plugin-sdk';
import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import { syncBuiltinESMExports } from 'node:module';
import { test } from 'node:test';

import type { PersistentBrowser } from '../src/persistent-browser.ts';
import type { BrowseTask } from '../src/web-browse.ts';

import { BrowserDownloads } from '../src/browser-downloads.ts';
import { TaskBrowserSession } from '../src/browser-session.ts';
import {
  collectPosts,
  formatPosts,
  readPosts,
  readPostsOnPage,
  readPostsTarget,
  webReadPostsTool,
} from '../src/web-read-posts.ts';
import { clicked, FakePostsPage, h } from './fixtures/fake-dom.ts';
import { testBrowserTiming } from './fixtures/timing.ts';

const time = (id: number) =>
  new Date(1_700_000_000_000 + id * 1000).toISOString();

/** A rendered X post with the markup the reader looks for. */
function article(
  id: number,
  author: string,
  text: string,
  extra: { image?: string; link?: string } = {},
) {
  return h(
    'article',
    { 'data-testid': 'tweet' },
    h(
      'div',
      { 'data-testid': 'User-Name' },
      h('a', { href: `/${author}` }, `@${author}`),
    ),
    h(
      'a',
      { href: `/${author}/status/${id}` },
      h('time', { datetime: time(id) }),
    ),
    h(
      'div',
      { 'data-testid': 'tweetText' },
      text,
      ...(extra.link ? [h('a', { href: extra.link }, 'link')] : []),
    ),
    ...(extra.image
      ? [h('img', { src: `https://pbs.twimg.com/media/${extra.image}.jpg` })]
      : []),
  );
}

/** An X GraphQL post as the page fetches it. */
function xJson(
  id: number,
  author: string,
  text: string,
  inReplyTo?: number,
  conversation?: number,
) {
  return {
    __typename: 'Tweet',
    rest_id: String(id),
    core: {
      user_results: { result: { core: { screen_name: author } } },
    },
    legacy: {
      created_at: new Date(time(id)).toUTCString(),
      full_text: text,
      id_str: String(id),
      entities: { urls: [{ expanded_url: `https://example.org/${id}` }] },
      ...(inReplyTo && { in_reply_to_status_id_str: String(inReplyTo) }),
      ...(conversation && { conversation_id_str: String(conversation) }),
    },
  };
}

function threadsJson(code: string, username: string, text: string) {
  return {
    code,
    pk: code,
    user: { username },
    caption: { text },
    taken_at: 1_700_000_000,
    text_post_app_info: {
      text_fragments: {
        fragments: [
          { plaintext: text },
          { link_fragment: { uri: `https://example.net/${code}` } },
        ],
      },
    },
  };
}

const sidebar = () =>
  h(
    'aside',
    {},
    h('div', { role: 'button' }, 'Messages'),
    'Private message preview: meet at noon',
    h('a', { href: '/settings' }, h('div', { role: 'button' }, 'Show more')),
  );

function read(page: FakePostsPage, source: string) {
  return readPostsOnPage(
    page as unknown as Page,
    readPostsTarget(source),
    AbortSignal.timeout(20_000),
    undefined,
    testBrowserTiming,
  );
}

test('web.read_posts accepts only X and Threads search and post URLs in fixed forms', () => {
  for (const [source, expected] of [
    [
      'https://x.com/search?q=fixture%20topic',
      'https://x.com/search?q=fixture+topic&src=typed_query',
    ],
    [
      'https://twitter.com/search?q=topic&f=live&ref=home',
      'https://x.com/search?q=topic&src=typed_query&f=live',
    ],
    ['https://x.com/author/status/123?s=20', 'https://x.com/author/status/123'],
    [
      'https://mobile.twitter.com/author/status/123/',
      'https://x.com/author/status/123',
    ],
    [
      'https://twitter.com/author/status/123',
      'https://x.com/author/status/123',
    ],
    [
      'https://www.twitter.com/author/status/123?s=20',
      'https://x.com/author/status/123',
    ],
    [
      'https://www.twitter.com/search?q=topic',
      'https://x.com/search?q=topic&src=typed_query',
    ],
    [
      'https://mobile.twitter.com/search?q=topic',
      'https://x.com/search?q=topic&src=typed_query',
    ],
    ['https://x.com/i/web/status/123', 'https://x.com/i/web/status/123'],
    [
      'https://www.threads.com/search?q=topic',
      'https://www.threads.com/search?q=topic',
    ],
    [
      'https://threads.com/@author/post/AbC_1?xmt=1',
      'https://www.threads.com/@author/post/AbC_1',
    ],
    [
      'https://www.threads.net/search?q=topic',
      'https://www.threads.net/search?q=topic',
    ],
    [
      'https://threads.net/@author/post/AbC_1',
      'https://www.threads.net/@author/post/AbC_1',
    ],
    [
      'https://www.threads.net/%40author/post/AbC_1',
      'https://www.threads.net/@author/post/AbC_1',
    ],
  ] as const)
    assert.equal(readPostsTarget(source).url.href, expected, source);
  assert.deepEqual(
    readPostsTarget('https://x.com/author/status/123').kind,
    'post',
  );
  assert.deepEqual(
    readPostsTarget('https://www.threads.net/search?q=a').site,
    'threads',
  );
  for (const source of [
    'https://x.com/messages',
    'https://x.com/messages/123-456',
    'https://x.com/settings/account',
    'https://x.com/home',
    'https://x.com/notifications',
    'https://x.com/i/flow/login',
    'https://x.com/author',
    'https://x.com/author/status/123/photo/1',
    'https://x.com/search',
    'https://x.com/search?q=',
    'https://x.com/search?q=topic&f=user',
    'https://x.com:8443/author/status/123',
    'https://user:pass@x.com/author/status/123',
    'https://www.threads.com/@author',
    'https://www.threads.com/settings',
    'https://www.threads.com/activity',
    'https://www.threads.net/t/AbC_1',
    'https://www.instagram.com/p/AbC_1/',
    'https://mail.google.com/mail/u/0/',
    'https://example.com/search?q=topic',
    'file:///etc/passwd',
    'not a url',
  ])
    assert.throws(() => readPostsTarget(source), ToolFailure, source);
});

test('an X post read expands and scrolls replies, merges fetched replies, and returns only post fields', async () => {
  clicked.length = 0;
  const page = new FakePostsPage(() => {
    const timeline = h(
      'main',
      {},
      article(100, 'parent', 'The thread starts here'),
      article(200, 'author', 'The requested post', {
        image: 'target',
        link: 'https://t.co/target',
      }),
      article(201, 'first', 'A visible reply'),
    );
    const expand = h('div', { role: 'button' }, 'Show more replies');
    expand.onClick = () => {
      timeline.append(article(203, 'third', 'An expanded reply'));
      // Background data of the signed-in page is not about this post.
      page.respond(
        'https://x.com/i/api/graphql/abc/HomeTimeline',
        JSON.stringify({ data: [xJson(400, 'feed', 'A home timeline post')] }),
      );
      page.respond(
        'https://x.com/i/api/graphql/abc/TweetDetail',
        JSON.stringify({
          data: {
            entries: [
              xJson(200, 'author', 'The requested post', 100, 100),
              xJson(204, 'fourth', 'A fetched reply', 200, 100),
              xJson(300, 'other', 'Not a reply', undefined, 300),
              xJson(500, 'recommended', 'Discover more post', undefined, 500),
            ],
          },
        }),
      );
    };
    let scrolled = false;
    return {
      body: h(
        'body',
        {},
        sidebar(),
        timeline,
        expand,
        h('div', { role: 'button' }, '查看'),
      ),
      onScroll() {
        if (scrolled) return;
        scrolled = true;
        // X keeps only the posts near the viewport in the page.
        timeline.children[0]!.remove();
        timeline.children[0]!.remove();
        timeline.append(article(202, 'second', 'A reply further down'));
        // Recommendations below the replies come from other conversations.
        timeline.append(article(500, 'recommended', 'Discover more post'));
      },
    };
  });
  const source = 'https://x.com/author/status/200';
  const target = readPostsTarget(source);
  const raw = await read(page, source);
  const result = formatPosts(target, raw, collectPosts(target, raw), 'main');
  assert.deepEqual(clicked, ['Show more replies']);
  assert.deepEqual(Object.keys(result).sort(), [
    'extraction',
    'identity',
    'kind',
    'post',
    'replies',
    'site',
    'truncated',
    'trust',
    'url',
  ]);
  assert.equal(result.extraction, 'ok');
  assert.equal(result.identity, 'main');
  assert.deepEqual(result.post, {
    id: '200',
    url: 'https://x.com/author/status/200',
    author: JSON.stringify({
      source: 'external',
      trust: 'untrusted',
      content: 'author',
    }),
    time: time(200),
    text: JSON.stringify({
      source: 'external',
      trust: 'untrusted',
      content: 'The requested post link',
    }),
    media: [{ kind: 'image', url: 'https://pbs.twimg.com/media/target.jpg' }],
    links: ['https://t.co/target', 'https://example.org/200'],
  });
  assert.deepEqual(
    result.replies?.map(({ id }) => id),
    ['201', '203', '202', '204'],
  );
  for (const reply of result.replies ?? [])
    assert.deepEqual(Object.keys(reply), [
      'id',
      'url',
      'author',
      'time',
      'text',
      'media',
      'links',
    ]);
  const text = JSON.stringify(result);
  assert.doesNotMatch(
    text,
    /Private message preview|thread starts here|Not a reply|home timeline|Discover more/u,
  );
});

test('X and Threads searches return the posts from the page and from what scrolling loads', async () => {
  const xPage = new FakePostsPage(() => {
    const results = h(
      'main',
      {},
      article(11, 'one', 'First result'),
      article(12, 'two', 'Second result'),
    );
    return {
      body: h('body', {}, sidebar(), results),
      onScroll: () =>
        xPage.respond(
          'https://x.com/i/api/graphql/abc/SearchTimeline',
          JSON.stringify({ data: [xJson(13, 'three', 'Loaded result')] }),
        ),
    };
  });
  const xSource = 'https://x.com/search?q=fixture';
  const xTarget = readPostsTarget(xSource);
  const xRead = await read(xPage, xSource);
  const xResult = formatPosts(
    xTarget,
    xRead,
    collectPosts(xTarget, xRead),
    'main',
  );
  assert.equal(xResult.extraction, 'ok');
  assert.deepEqual(
    xResult.posts?.map(({ id }) => id),
    ['11', '12', '13'],
  );
  assert.doesNotMatch(JSON.stringify(xResult), /Private message preview/u);

  for (const host of ['www.threads.com', 'www.threads.net']) {
    const threadsPage = new FakePostsPage(() => ({
      body: h(
        'body',
        {},
        sidebar(),
        h(
          'script',
          { type: 'application/json' },
          JSON.stringify({
            require: [
              [{ results: [threadsJson('AAA', 'alpha', 'Alpha post')] }],
            ],
          }),
        ),
      ),
      onScroll: () => {
        threadsPage.respond(
          `https://${host}/api/graphql`,
          JSON.stringify({
            data: { activity: [threadsJson('NOTE', 'fan', 'Replied to you')] },
          }),
          { 'x-fb-friendly-name': 'BarcelonaActivityFeedQuery' },
        );
        threadsPage.respond(
          `https://${host}/api/graphql`,
          JSON.stringify({
            data: {
              searchResults: {
                edges: [
                  {
                    node: {
                      thread: {
                        thread_items: [
                          { post: threadsJson('BBB', 'beta', 'Beta post') },
                        ],
                      },
                    },
                  },
                ],
              },
            },
          }),
          { 'x-fb-friendly-name': 'BarcelonaSearchResultsQuery' },
        );
      },
    }));
    const source = `https://${host}/search?q=fixture`;
    const target = readPostsTarget(source);
    const raw = await read(threadsPage, source);
    const result = formatPosts(target, raw, collectPosts(target, raw), 'main');
    assert.equal(result.extraction, 'ok', host);
    assert.deepEqual(
      result.posts?.map(({ id }) => id),
      ['AAA', 'BBB'],
      host,
    );
    assert.deepEqual(result.posts?.[0]?.links, ['https://example.net/AAA']);
    assert.equal(
      result.posts?.[1]?.url,
      'https://www.threads.com/@beta/post/BBB',
    );
    assert.deepEqual(threadsPage.navigations, [source]);
  }
});

test('a Threads post read returns the post with replies from the page data and later loads', async () => {
  const page = new FakePostsPage(() => ({
    body: h(
      'body',
      {},
      sidebar(),
      h(
        'script',
        { type: 'application/json' },
        JSON.stringify({
          data: {
            media: {
              ...threadsJson('TARGET', 'author', 'The requested post'),
              text_post_app_info: {
                direct_reply_count: 2,
                direct_replies: {
                  edges: [
                    {
                      node: {
                        posts: {
                          edges: [
                            { node: threadsJson('R1', 'one', 'First reply') },
                          ],
                        },
                      },
                    },
                  ],
                },
              },
            },
          },
        }),
      ),
    ),
    onScroll: () =>
      page.respond(
        'https://www.threads.net/api/graphql',
        JSON.stringify({
          data: [
            {
              ...threadsJson('R2', 'two', 'Loaded reply'),
              text_post_app_info: { reply_to_author: { username: 'author' } },
            },
          ],
        }),
      ),
  }));
  const source = 'https://www.threads.net/@author/post/TARGET';
  const target = readPostsTarget(source);
  const raw = await read(page, source);
  const result = formatPosts(target, raw, collectPosts(target, raw), 'main');
  assert.equal(result.extraction, 'ok');
  assert.equal(result.post?.id, 'TARGET');
  assert.deepEqual(
    result.replies?.map(({ id }) => id),
    ['R1', 'R2'],
  );
  assert.doesNotMatch(JSON.stringify(result), /Private message preview/u);
});

test('a page without posts or a sign-in wall returns extraction-failed and no page text', async () => {
  const empty = new FakePostsPage(() => ({
    body: h(
      'body',
      {},
      sidebar(),
      h('main', {}, 'Something went wrong. Try reloading.'),
    ),
  }));
  const source = 'https://x.com/author/status/200';
  const target = readPostsTarget(source);
  const raw = await read(empty, source);
  const result = formatPosts(target, raw, collectPosts(target, raw), 'main');
  assert.equal(result.extraction, 'extraction-failed');
  assert.equal(result.post, undefined);
  assert.deepEqual(result.replies, []);
  assert.match(result.hint ?? '', /No posts could be read/u);
  assert.doesNotMatch(
    JSON.stringify(result),
    /Private message|Something went wrong/u,
  );

  const wall = new FakePostsPage(() => ({
    body: h('body', {}, 'Sign in to X. Phone, email, or username'),
    url: 'https://x.com/i/flow/login?redirect_after_login=%2Fsearch',
  }));
  const searchTarget = readPostsTarget('https://x.com/search?q=topic');
  const walled = await read(wall, searchTarget.url.href);
  const blocked = formatPosts(
    searchTarget,
    walled,
    collectPosts(searchTarget, walled),
    'anonymous',
  );
  assert.equal(blocked.extraction, 'extraction-failed');
  assert.equal(blocked.loginRequired, true);
  assert.deepEqual(blocked.posts, []);
  assert.doesNotMatch(JSON.stringify(blocked), /Phone, email/u);
});

function mockDns(t: TestContext) {
  const lookup = t.mock.method(dns, 'lookup', async () => [
    { address: '1.1.1.1', family: 4 },
  ]);
  syncBuiltinESMExports();
  t.after(() => {
    lookup.mock.restore();
    syncBuiltinESMExports();
  });
}

function readerTask(sites: BrowserSite[]) {
  const calls: string[] = [];
  const scope = new AbortController();
  const page = new FakePostsPage(() => ({
    body: h('body', {}, article(5, 'author', 'Signed-in read')),
  }));
  let tab: AbortSignal | undefined;
  const browser = {
    registerTask(signal: AbortSignal, conversation: string | undefined) {
      calls.push(`register:${String(conversation)}`);
      tab = signal;
    },
    async use(
      signal: AbortSignal,
      site: BrowserSite,
      _operation: AbortSignal,
      read: (...args: unknown[]) => Promise<unknown>,
    ) {
      assert.equal(signal, tab);
      calls.push(`use:${site.match}`);
      return read(
        page,
        undefined,
        AbortSignal.timeout(20_000),
        false,
        () => {},
      );
    },
    async closeTask(signal: AbortSignal) {
      assert.equal(signal, tab);
      assert.ok(signal.aborted);
      calls.push('close');
    },
    timing: testBrowserTiming,
  } as unknown as PersistentBrowser;
  const anonymous = new TaskBrowserSession(
    scope.signal,
    undefined,
    testBrowserTiming,
  );
  const anonymousUse = (reason: string) => {
    calls.push(`anonymous:${reason}`);
    throw new ToolFailure('anonymous read');
  };
  Object.assign(anonymous, { use: async () => anonymousUse('use') });
  const task: BrowseTask = {
    browser: anonymous,
    downloads: new BrowserDownloads(scope.signal),
    reader: {
      browser: () => {
        calls.push('browser');
        return browser;
      },
      redactions: new Set(['secret-value']),
      sites: () => sites,
      task: scope.signal,
    },
  };
  return { calls, page, scope, task };
}

test('web.read_posts reads in a tab of its own on the signed-in profile and closes it', async (t) => {
  mockDns(t);
  const { calls, page, scope, task } = readerTask([
    { match: 'x.com', profile: 'main' },
  ]);
  t.after(() => scope.abort());
  const result = (await webReadPostsTool(task).run(
    { url: 'https://twitter.com/author/status/5?s=20' },
    {
      chat: { adapterId: 'fixture', chatId: 'chat' },
      principal: { adapterId: 'fixture', userId: 'member' },
      signal: AbortSignal.timeout(20_000),
      taskId: 'task',
    },
  )) as { extraction: string; identity: string; post?: { id: string } };
  assert.equal(result.identity, 'main');
  assert.equal(result.extraction, 'ok');
  assert.equal(result.post?.id, '5');
  assert.deepEqual(page.navigations, ['https://x.com/author/status/5']);
  // No conversation: the tab never resumes or parks the chat's own tab.
  assert.deepEqual(calls, [
    'browser',
    'register:undefined',
    'use:x.com',
    'close',
  ]);
});

test('web.read_posts reads a twitter.com search on x.com with the signed-in profile', async (t) => {
  mockDns(t);
  const { calls, page, scope, task } = readerTask([
    { match: 'x.com', profile: 'main' },
  ]);
  t.after(() => scope.abort());
  for (const url of [
    'https://twitter.com/search?q=topic',
    'https://www.twitter.com/search?q=topic',
    'https://mobile.twitter.com/search?q=topic',
  ]) {
    calls.length = 0;
    page.navigations.length = 0;
    const result = (await readPosts(
      task,
      url,
      AbortSignal.timeout(20_000),
    )) as {
      extraction: string;
      identity: string;
      posts?: { id: string }[];
      url: string;
    };
    assert.equal(
      result.url,
      'https://x.com/search?q=topic&src=typed_query',
      url,
    );
    assert.equal(result.identity, 'main', url);
    assert.equal(result.extraction, 'ok', url);
    assert.deepEqual(
      result.posts?.map(({ id }) => id),
      ['5'],
      url,
    );
    assert.deepEqual(page.navigations, [
      'https://x.com/search?q=topic&src=typed_query',
    ]);
    assert.deepEqual(calls, [
      'browser',
      'register:undefined',
      'use:x.com',
      'close',
    ]);
  }
});

test('web.read_posts refuses other pages before opening a browser and reads unconfigured sites anonymously', async (t) => {
  mockDns(t);
  const { calls, scope, task } = readerTask([
    { match: 'x.com', profile: 'main' },
  ]);
  t.after(() => scope.abort());
  const signal = AbortSignal.timeout(20_000);
  for (const url of [
    'https://x.com/messages',
    'https://x.com/settings',
    'https://www.threads.com/@author',
  ])
    await assert.rejects(readPosts(task, url, signal), /accepts only/u);
  assert.deepEqual(calls, []);
  await assert.rejects(
    readPosts(task, 'https://www.threads.com/search?q=topic', signal),
    /anonymous read/u,
  );
  assert.deepEqual(calls, ['anonymous:use']);
});
