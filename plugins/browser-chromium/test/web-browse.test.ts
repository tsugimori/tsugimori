import {
  resolvePublicWebAddresses,
  RouteTunnels,
  startEgressProxy,
} from '@tsugimori/egress';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { chromium, errors } from 'playwright-core';

import {
  fixture,
  inbound,
} from '../../../packages/core/test/fixtures/gateway.ts';
import { fakeRoute } from '../../../packages/egress/test/fixtures/route.ts';
import { BrowserDownloads } from '../src/browser-downloads.ts';
import {
  browserPostTarget,
  extractEmbeddedXPosts,
  extractThreadsPost,
} from '../src/browser-posts.ts';
import {
  browserStartupWarning,
  TaskBrowserSession,
} from '../src/browser-session.ts';
import browserChromium from '../src/index.ts';
import {
  browseWebPage,
  formatBrowseResult,
  webBrowseTool,
} from '../src/web-browse.ts';

const threadsUrl = new URL('https://www.threads.com/@author/post/target');
const snapshot = {
  content: 'Page content',
  replyLoginRequired: false,
  scripts: [],
  title: 'Page title',
  truncated: false,
};

test('Threads associates separate reply data with the requested post', () => {
  const makePost = (code: string, username: string) => ({
    code,
    user: { username },
    caption: { text: code + ' text' },
    taken_at: 1700000000,
  });
  const thread = (...posts: ReturnType<typeof makePost>[]) => ({
    node: { posts: { edges: posts.map((node) => ({ node })) } },
  });
  const requested = {
    ...makePost('target', 'author'),
    pk: '100',
    id: '100_5',
    like_count: 4,
    image_versions2: { candidates: [{ url: 'https://example.com/post.jpg' }] },
    text_post_app_info: { direct_reply_count: 8 },
  };
  const direct = {
    ...makePost('direct', 'replier'),
    video_versions: [
      { url: 'blob:https://www.threads.com/video' },
      { url: 'https://example.com/reply.m3u8?token=discarded' },
      { url: 'https://example.com/reply.mp4' },
    ],
  };
  const response = extractThreadsPost(
    [
      'invalid json',
      JSON.stringify({ data: { media: requested } }),
      JSON.stringify({
        data: {
          media: {
            id: requested.id,
            text_post_app_info: {
              pinned_replies: { edges: [thread(direct)] },
              direct_replies: {
                edges: [
                  thread(direct, makePost('nested', 'nested_author')),
                  thread(makePost('second', 'another_replier')),
                ],
              },
            },
          },
        },
      }),
      JSON.stringify({
        data: {
          media: {
            id: 'unrelated',
            text_post_app_info: {
              direct_replies: {
                edges: [thread(makePost('unrelated', 'stranger'))],
              },
            },
          },
        },
      }),
    ],
    'target',
  );
  assert.deepEqual(response.post, {
    author: 'author',
    id: 'target',
    likeCount: 4,
    mediaUrls: [{ kind: 'image', url: 'https://example.com/post.jpg' }],
    streams: 0,
    text: 'target text',
    time: '2023-11-14T22:13:20.000Z',
  });
  assert.equal(response.totalDirectReplies, 8);
  assert.deepEqual(
    response.replies.map(({ id }) => id),
    ['direct', 'second'],
  );
  const result = formatBrowseResult(threadsUrl, 200, snapshot, response);
  assert.deepEqual(result.replyCoverage, {
    seen: 2,
    returned: 2,
    total: 8,
    visibility: 'visible',
  });
  const untrusted = (content: string) => ({
    source: 'external',
    trust: 'untrusted',
    content,
  });
  assert.deepEqual(result.replies![0]!.mediaUrls, [
    { kind: 'video', url: 'https://example.com/reply.mp4' },
  ]);
  assert.equal(result.replies![0]!.streams, 2);
  assert.deepEqual(JSON.parse(result.post!.author), untrusted('author'));
  assert.deepEqual(JSON.parse(result.post!.text), untrusted('target text'));
  assert.deepEqual(
    JSON.parse(result.replies![0]!.author),
    untrusted('replier'),
  );
  assert.deepEqual(
    JSON.parse(result.replies![0]!.text),
    untrusted('direct text'),
  );
  assert.deepEqual(
    browserPostTarget(
      new URL('https://www.threads.net/%40author/post/target?hl=en'),
    ),
    { id: 'target', site: 'threads' },
  );
});

test('X returns media for the requested post and explicitly linked replies', () => {
  const reply = (id_str: string, in_reply_to_status_id_str: string) => ({
    id_str,
    in_reply_to_status_id_str,
    text: 'reply',
    created_at: '2026-11-01T00:00:00Z',
    user: { screen_name: 'replier' },
    photos: [{ url: 'https://pbs.twimg.com/media/reply.png' }],
  });
  const { mediaUrls, streams, replies } = extractEmbeddedXPosts(
    [
      JSON.stringify({
        replies: [reply('43', '42'), reply('44', '43')],
        data: {
          rest_id: '42',
          legacy: {
            extended_entities: {
              media: [
                {
                  media_url_https: 'https://pbs.twimg.com/media/post.jpg',
                  video_info: {
                    variants: [
                      {
                        url: 'https://video.twimg.com/high.mp4',
                        content_type: 'video/mp4',
                        bitrate: 400,
                      },
                      {
                        url: 'https://video.twimg.com/low.mp4',
                        content_type: 'video/mp4',
                        bitrate: 100,
                      },
                      {
                        url: 'https://video.twimg.com/index',
                        content_type: 'application/x-mpegURL',
                      },
                      { url: 'blob:https://x.com/session' },
                    ],
                  },
                },
              ],
            },
          },
        },
      }),
    ],
    '42',
  );
  assert.deepEqual(
    { mediaUrls, streams },
    {
      mediaUrls: [
        { kind: 'image', url: 'https://pbs.twimg.com/media/post.jpg' },
        { kind: 'video', url: 'https://video.twimg.com/high.mp4' },
      ],
      streams: 2,
    },
  );
  assert.deepEqual(
    replies.map(({ id, mediaUrls }) => ({ id, mediaUrls })),
    [
      {
        id: '43',
        mediaUrls: [
          { kind: 'image', url: 'https://pbs.twimg.com/media/reply.png' },
        ],
      },
    ],
  );
});

test('missing Threads post data leaves reply visibility unknown even if the page asks for login', () => {
  const posts = extractThreadsPost(
    [JSON.stringify({ code: 'other', user: { username: 'other' } })],
    'target',
  );
  const result = formatBrowseResult(
    threadsUrl,
    200,
    {
      ...snapshot,
      replyLoginRequired: true,
    },
    posts,
  );
  assert.equal(result.post, undefined);
  assert.equal(result.source, 'extraction-failed');
  assert.deepEqual(result.replyCoverage, {
    seen: 0,
    returned: 0,
    visibility: 'unknown',
  });
});

test('reply visibility distinguishes an explicit login gate from missing replies', () => {
  const posts = extractThreadsPost(
    [
      JSON.stringify({
        code: 'target',
        user: { username: 'author' },
        text_post_app_info: { direct_reply_count: 2 },
      }),
    ],
    'target',
  );
  assert.equal(
    formatBrowseResult(threadsUrl, 200, snapshot, posts).replyCoverage
      ?.visibility,
    'unknown',
  );
  assert.equal(
    formatBrowseResult(
      threadsUrl,
      200,
      { ...snapshot, replyLoginRequired: true },
      posts,
    ).replyCoverage?.visibility,
    'not-visible-logged-out',
  );
  assert.equal(
    formatBrowseResult(threadsUrl, 200, snapshot, {
      ...posts,
      totalDirectReplies: 0,
    }).replyCoverage?.visibility,
    'none',
  );
});

test('web.browse reports the same missing Chromium guidance as the startup check', async (t) => {
  const cache = await mkdtemp(join(tmpdir(), 'tsugimori-browser-cache-'));
  t.after(() => rm(cache, { recursive: true, force: true }));
  await promisify(execFile)(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `
      import assert from 'node:assert/strict';
      import { browseWebPage } from ${JSON.stringify(new URL('../src/web-browse.ts', import.meta.url).href)};
      import { browserStartupWarning } from ${JSON.stringify(new URL('../src/browser-session.ts', import.meta.url).href)};
      const warning = await browserStartupWarning();
      assert.match(warning, /Chromium headless shell is missing.*tsugimori setup/);
      await assert.rejects(browseWebPage('https://1.1.1.1/', new AbortController().signal), { message: warning });
    `,
    ],
    {
      env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: cache },
      timeout: 5_000,
    },
  );
});

test('the gateway hides browser tools and reports a fix when the shell cannot load', async (t) => {
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'playwright-core')
        throw new Error('Module unavailable');
      return nextResolve(specifier, context);
    },
  });
  t.after(() => hook.deregister());
  const f = await fixture(
    t,
    async function* ({ tools }) {
      const names = tools.map(({ name }) => name);
      assert.ok(
        names.includes('web.fetch') &&
          names.includes('web.download') &&
          names.includes('web.media'),
      );
      assert.ok(!names.includes('web.browse'));
      yield { type: 'text.final', text: 'Checked browser health' };
    },
    true,
    {
      isolatedRuntime: true,
      plugins: [browserChromium()],
      pluginOptions: { 'browser-chromium': {} },
    },
  );
  await f.platform.emit(inbound('health', 'Check browser availability'));
  await f.gateway.idle();
  assert.equal(f.platform.sent.at(-1)?.text, 'Checked browser health');
  await f.platform.emit(inbound('health-status', '/status'));
  assert.match(
    f.platform.sent.at(-1)?.text ?? '',
    /Chromium headless shell.*install chromium --only-shell/su,
  );
  await assert.rejects(
    browseWebPage('https://1.1.1.1/', new AbortController().signal),
    (error: unknown) => {
      assert.match(String(error), /playwright-core could not be loaded/);
      // The task trace records the loader error behind the short tool message.
      assert.ok(error instanceof Error && error.cause instanceof Error);
      assert.match(error.cause.message, /Module unavailable/);
      return true;
    },
  );
});

test(
  'public address checks stop waiting for DNS when aborted',
  { timeout: 1_000 },
  async () => {
    const controller = new AbortController();
    const started = Promise.withResolvers<void>();
    const resolution = Promise.withResolvers<string[]>();
    const checked = resolvePublicWebAddresses(
      threadsUrl,
      'Browser page',
      controller.signal,
      () => {
        started.resolve();
        return resolution.promise;
      },
    );
    await started.promise;
    const reason = new Error('Cancelled while resolving');
    controller.abort(reason);
    await assert.rejects(checked, (error) => error === reason);
    resolution.reject(new Error('Resolver failed after cancellation'));
  },
);

test('web.browse rejects local and non-HTTP URLs before launching Chromium', async () => {
  const signal = new AbortController().signal;
  for (const url of [
    'http://10.0.0.6',
    'http://169.254.169.254',
    'http://[::1]',
    'http://localhost',
  ]) {
    await assert.rejects(browseWebPage(url, signal), /blocked address/);
  }
  await assert.rejects(
    browseWebPage('file:///etc/hostname', signal),
    /HTTP or HTTPS/,
  );
});

test('the browser proxy refuses unchecked HTTP requests and HTTPS tunnels', async (t) => {
  const signal = new AbortController().signal;
  const proxy = await startEgressProxy(signal, { kind: 'Browser page' });
  t.after(() => proxy.close());
  const { hostname, port } = new URL(proxy.url);
  for (const line of [
    'GET http://10.0.0.6/ HTTP/1.1',
    'GET http://localhost/ HTTP/1.1',
    'CONNECT 169.254.169.254:443 HTTP/1.1',
    'CONNECT [::1]:443 HTTP/1.1',
  ]) {
    const response = await new Promise<string>((resolve, reject) => {
      let data = '';
      const socket = connect({ host: hostname, port: Number(port) });
      socket.setTimeout(2_000, () =>
        socket.destroy(new Error('Proxy did not close the request')),
      );
      socket.on('connect', () =>
        socket.write(line + '\r\nHost: localhost\r\n\r\n'),
      );
      socket.on('data', (chunk) => (data += chunk.toString()));
      socket.on('error', reject);
      socket.on('close', () => resolve(data));
    });
    assert.equal(response, '', line);
  }
});

test(
  'anonymous Chromium uses its route for the page and cross-host subresources and reports route failures',
  // Browsing this nearly empty page waits out the 8 s settle limit; with Chromium it takes about 17 s.
  { timeout: 60_000 },
  async (t) => {
    const warning = await browserStartupWarning();
    if (warning) return t.skip(warning);
    const fake = await fakeRoute(t);
    const routes = new RouteTunnels(() => {});
    t.after(() => routes.close());
    const { schema } = webBrowseTool(
      async () => assert.fail(),
      undefined,
      undefined,
      routes,
    );
    assert.ok(schema && typeof schema === 'object');
    assert.ok(schema.properties && typeof schema.properties === 'object');
    assert.equal(Object.hasOwn(schema.properties, 'route'), false);
    const browser = await chromium.launch({
      proxy: { server: 'http://127.0.0.1:9' },
      timeout: 5_000,
    });
    const lifetime = new AbortController();
    const { signal } = lifetime;
    const session = new TaskBrowserSession(signal, async () => ({
      browser,
      errors,
      close: () => browser.close(),
    }));
    t.after(async () => {
      lifetime.abort();
      await session.close();
      await browser.close();
    });
    const task = { browser: session, downloads: new BrowserDownloads(signal) };
    await routes.configure({ tpe: fake.config() });
    const result = await browseWebPage(
      'http://1.1.1.1/with-subresource',
      signal,
      0,
      task,
      undefined,
      { route: 'tpe', routes },
    );
    assert.equal(result.route, 'tpe');
    assert.equal(result.identity, 'anonymous');
    assert.equal(result.status, 200);
    const records = await fake.records();
    assert.ok(records.includes('connect 05010001010101010050'));
    assert.ok(
      records.includes('connect 050100010100000101bb'),
      records.join('\n'),
    );

    await routes.configure({ tpe: fake.config('refuse') });
    for (const scheme of ['http', 'https']) {
      await assert.rejects(
        browseWebPage(`${scheme}://1.1.1.1/`, signal, 0, task, undefined, {
          route: 'tpe',
          routes,
        }),
        { message: 'Browser route "tpe" is unavailable' },
      );
    }
    await routes.configure({ tpe: fake.config('startup-failure') });
    await assert.rejects(
      browseWebPage('https://1.1.1.1/', signal, 0, task, undefined, {
        route: 'tpe',
        routes,
      }),
      { message: 'Browser route "tpe" is unavailable' },
    );
    await routes.close();
  },
);

test('web.browse fits page text after posts and lists the next offset from where it stopped', () => {
  const body = 'b'.repeat(20_000);
  const post = {
    author: 'author',
    id: 'target',
    mediaUrls: [],
    streams: 0,
    text: 'p'.repeat(1_000),
  };
  const result = formatBrowseResult(
    threadsUrl,
    200,
    { ...snapshot, content: body },
    { post, replies: [], site: 'threads', source: 'embedded-json' },
  );
  const content = JSON.parse(result.content).content as string;
  assert.equal(result.totalChars, 20_000);
  assert.equal(
    content.length,
    12_000 - 1_000 - 'author'.length - 'target'.length,
  );
  assert.equal(result.incomplete, true);
  assert.match(
    result.hint!,
    new RegExp(
      `^This part is characters 0–${content.length} of 20000\\. Read the rest with textOffset ${content.length};`,
    ),
  );
});

test('web.browse redacts a secret that crosses the end of a part', () => {
  const secret = 'secret-value-123';
  const text = 'a'.repeat(11_990) + secret + 'z'.repeat(100);
  const result = formatBrowseResult(
    new URL('https://example.test/'),
    200,
    { ...snapshot, content: text },
    undefined,
    'main',
    new Set([secret]),
  );
  const content = JSON.parse(result.content).content as string;
  assert.ok(!content.includes('secret'));
  assert.ok(content.endsWith('[redacted]'));
  assert.ok(content.length <= 12_000);
});
