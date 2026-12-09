import type { ServiceLookup } from '@tsugimori/plugin-sdk';
import type { TestContext } from 'node:test';

import { MediaExtractionError } from '@tsugimori/plugin-sdk';
import assert from 'node:assert/strict';
import { lstat, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import type { PersistentBrowser } from '../src/persistent-browser.ts';

import { webMediaTool } from '../../../packages/core/src/web-media.ts';
import { BrowserDownloads } from '../src/browser-downloads.ts';
import { TaskBrowserSession } from '../src/browser-session.ts';
import { browserMedia } from '../src/web-media-browser.ts';
import { exportMediaCookies } from '../src/web-media-cookies.ts';

const url = 'https://93.184.216.34/watch';
const context = {
  chat: { adapterId: 'fixture', chatId: 'chat' },
  principal: { adapterId: 'fixture', userId: 'user' },
  signal: new AbortController().signal,
  taskId: 'fixture-task',
};

async function directory(t: TestContext) {
  const path = await mkdtemp(join(tmpdir(), 'tsugimori-media-test-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

test('browser media collects Open Graph, JSON-LD, element sources, and recorded media', () => {
  const { result, candidates, tracks } = browserMedia(
    {
      url: 'https://example.com/watch',
      title: 'Page title',
      language: 'en',
      login: false,
      openGraph: [
        ['og:video:secure_url', '/video.mp4'],
        ['og:audio', '/audio'],
        ['og:audio:type', 'audio/mpeg'],
        ['og:video', '/hls.m3u8'],
      ],
      sources: [
        { url: 'blob:https://example.com/1' },
        { url: '/override.webm', mime: 'video/webm' },
      ],
      jsonLd: [
        JSON.stringify({
          '@graph': [
            {
              '@type': ['Thing', 'VideoObject'],
              name: 'Fixture title',
              contentUrl: '/content.mp4',
              embedUrl: '/player',
              description: 'Fixture description',
              duration: 'PT1M25.5S',
              uploadDate: '2026-12-03',
              author: { name: 'Fixture author' },
            },
          ],
        }),
      ],
      tracks: [{ url: '/zh.vtt', language: 'zh' }],
    },
    [{ url: 'https://cdn.example.com/media', size: 400, mime: 'video/mp4' }],
  );
  assert.equal(result.title, 'Fixture title');
  assert.equal(result.author, 'Fixture author');
  assert.equal(result.duration, 85.5);
  assert.equal(result.uploadDate, '2026-12-03');
  assert.deepEqual(
    candidates.map(({ url }) => new URL(url).pathname),
    [
      '/content.mp4',
      '/video.mp4',
      '/audio',
      '/override.webm',
      '/media',
      '/hls.m3u8',
      '/player',
    ],
  );
  assert.equal(candidates[4]?.size, 400);
  assert.equal(tracks[0]?.url.href, 'https://example.com/zh.vtt');
});

test('web.media exports only approved scoped cookies privately and removes them on success and failure', async (t) => {
  const workdir = await directory(t);
  let approved = false;
  let signedIn = true;
  let login = false;
  let scopes = 0;
  const baseCookie = {
    name: 'session',
    value: 'sensitive-session-data',
    path: '/',
    secure: true,
    httpOnly: true,
    expires: -1,
  };
  const browser = {
    use: async (
      _task: AbortSignal,
      _site: unknown,
      operation: AbortSignal,
      read: (...args: unknown[]) => unknown,
    ) => {
      scopes++;
      const browserContext = {
        newCDPSession: async () => ({
          send: async () => ({
            cookies: [
              { ...baseCookie, domain: '.93.184.216.34' },
              { ...baseCookie, domain: 'sub.93.184.216.34' },
              {
                ...baseCookie,
                domain: 'third-party.com',
                value: 'other-secret',
              },
              {
                ...baseCookie,
                domain: '.93.184.216.34',
                partitionKey: {},
                value: 'partitioned',
              },
            ],
          }),
          detach: async () => {},
        }),
        newPage: async () => ({
          route: async () => {},
          goto: async () => {},
          evaluate: async () => '93.184.216.34',
          close: async () => {},
        }),
      };
      return await read(
        { context: () => browserContext },
        undefined,
        operation,
      );
    },
  } as unknown as PersistentBrowser;
  const files: string[] = [];
  let fail = false;
  const sites = () =>
    approved ? [{ match: '93.184.216.34', profile: 'main' }] : [];
  const task = {
    signal: context.signal,
    mediaDirectories: new Set<string>(),
    browser: new TaskBrowserSession(context.signal),
    downloads: new BrowserDownloads(context.signal),
    persistent: {
      browser: () => browser,
      task: context.signal,
      redactions: new Set<string>(),
      sites,
    },
  };
  const getService = ((name: string) => {
    if (name === 'browser.sites') return sites;
    if (name === 'browser.mediaCookies')
      return {
        export: (url: URL, directory: string, signal: AbortSignal) =>
          exportMediaCookies(task, url, directory, signal),
      };
  }) as ServiceLookup;
  const tool = webMediaTool({
    signedInBrowser: (principal) => {
      assert.deepEqual(principal, context.principal);
      return signedIn;
    },
    workdir: async () => workdir,
    task,
    extractors: [
      {
        name: 'test',
        supports: () => true,
        async extract(_request, { cookieFile }) {
          if (login) throw new MediaExtractionError('login');
          if (approved && signedIn) {
            assert.ok(cookieFile);
            assert.ok(!cookieFile.startsWith(workdir));
            assert.equal((await lstat(cookieFile)).mode & 0o777, 0o600);
            files.push(cookieFile);
            const file = await readFile(cookieFile, 'utf8');
            assert.match(file, /#HttpOnly_\.93\.184\.216\.34\tTRUE/u);
            assert.match(file, /sub\.93\.184\.216\.34\tFALSE/u);
            assert.doesNotMatch(file, /other-secret|partitioned/u);
          } else assert.equal(cookieFile, undefined);
          if (fail) throw new Error(baseCookie.value);
          return {
            description: approved && signedIn ? baseCookie.value : 'public',
          };
        },
      },
    ],
  });
  const run = () =>
    tool.run(
      { url, extractor: 'test', download: false },
      { ...context, getService },
    );
  await run();
  assert.equal(scopes, 0);
  approved = true;
  assert.doesNotMatch(JSON.stringify(await run()), /sensitive-session-data/u);
  fail = true;
  assert.doesNotMatch(JSON.stringify(await run()), /sensitive-session-data/u);
  assert.equal(scopes, 2);
  assert.equal(files.length, 2);
  for (const path of files)
    await assert.rejects(lstat(path), { code: 'ENOENT' });

  // A turn that may not use the signed-in browser gets no cookies from the
  // core path, even though the site is approved and the plugin could export
  // them, and its sign-in hint does not ask for the site to be approved.
  signedIn = false;
  fail = false;
  assert.doesNotMatch(JSON.stringify(await run()), /sensitive-session-data/u);
  assert.equal(scopes, 2);
  assert.equal(files.length, 2);
  login = true;
  const member = (await run()) as { hint?: string };
  assert.match(member.hint ?? '', /only in turns of the owner or an operator/u);
  assert.doesNotMatch(member.hint ?? '', /web\.request_site/u);
  signedIn = true;
  approved = false;
  const unapproved = (await run()) as { hint?: string };
  assert.match(unapproved.hint ?? '', /web\.request_site/u);
});
