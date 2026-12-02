import type { MediaExtractor } from '@tsugimori/plugin-sdk';
import type { TestContext } from 'node:test';

import { MediaExtractionError, splitToolResult } from '@tsugimori/plugin-sdk';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

import type { PersistentBrowser } from '../src/persistent-browser.ts';

import { BrowserDownloads } from '../src/browser-downloads.ts';
import { TaskBrowserSession } from '../src/browser-session.ts';
import { findFfmpeg } from '../src/media.ts';
import { browserMedia } from '../src/web-media-browser.ts';
import {
  clipMedia,
  downloadMedia,
  frameTimestamps,
  inspectMedia,
  MediaSizeLimit,
} from '../src/web-media-files.ts';
import {
  cleanupStaleMedia,
  createMediaDirectory,
  finishMediaDirectories,
} from '../src/web-media-storage.ts';
import { mediaSubtitleText } from '../src/web-media-subtitles.ts';
import {
  mediaExtractorOrder,
  parseMediaRange,
  webMediaTool,
} from '../src/web-media.ts';
import { connectWebSocket } from './fixtures/public-web.ts';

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

function task() {
  const { signal } = context;
  return {
    signal,
    mediaDirectories: new Set<string>(),
    downloads: new BrowserDownloads(signal),
    browser: new TaskBrowserSession(signal),
  };
}

test('web.media orders extractors and applies the most specific domain override', () => {
  const available = new Map([['yt-dlp', {} as MediaExtractor]]);
  const target = new URL('https://a.video.example.com./page');
  const config = {
    extractors: ['one', 'two'],
    domains: { 'example.com': ['three'], 'video.example.com': ['four'] },
  };
  assert.deepEqual(mediaExtractorOrder(target, {}, available), [
    'yt-dlp',
    'browser',
  ]);
  assert.deepEqual(mediaExtractorOrder(target, {}, new Map()), ['browser']);
  assert.deepEqual(mediaExtractorOrder(target, config, available), ['four']);
  assert.deepEqual(
    mediaExtractorOrder(new URL('https://notexample.com'), config, available),
    ['one', 'two'],
  );
  assert.deepEqual(mediaExtractorOrder(target, config, available, 'two'), [
    'two',
  ]);
});

test('web.media falls back on hard errors and redacts errors on forced or all-failed calls', async () => {
  const calls: string[] = [];
  const tool = webMediaTool({
    workdir: async () => assert.fail('Metadata only should need no workdir'),
    task: task(),
    config: { extractors: ['irrelevant', 'first', 'second'] },
    extractors: [
      {
        name: 'irrelevant',
        supports: () => false,
        extract: async () => assert.fail(),
      },
      {
        name: 'first',
        supports: () => true,
        async extract() {
          calls.push('first');
          throw new Error('sensitive diagnostics');
        },
      },
      {
        name: 'second',
        supports: () => true,
        async extract(request, { proxyUrl, cookieFile }) {
          calls.push('second');
          assert.equal(request.download, false);
          assert.deepEqual(request.range, { start: 90, end: 150 });
          assert.match(proxyUrl, /^http:\/\/127\.0\.0\.1:\d+$/u);
          assert.equal(cookieFile, undefined);
          return {
            title: 'Test video',
            description: 'x'.repeat(5000),
            duration: 200,
          };
        },
      },
    ],
  });
  const result = (await tool.run(
    { url, download: false, range: '90-150' },
    context,
  )) as {
    description: string;
    errors: { extractor: string; message: string }[];
    extractor: string;
    hint: string;
  };
  assert.deepEqual(calls, ['first', 'second']);
  assert.equal(result.extractor, 'second');
  assert.equal(result.description.length, 4000);
  assert.deepEqual(result.errors, [
    { extractor: 'first', message: 'Media extraction failed.' },
  ]);
  assert.match(result.hint, /No subtitles/u);
  const forced = (await tool.run({ url, extractor: 'first' }, context)) as {
    extractor: string | null;
    hint: string;
    incomplete: boolean;
  };
  assert.deepEqual(calls, ['first', 'second', 'first']);
  assert.equal(forced.extractor, null);
  assert.equal(forced.incomplete, true);
  assert.match(forced.hint, /web\.browse.*sourceFind.*web\.download/u);
  assert.deepEqual(parseMediaRange('10:00-15:00'), { start: 600, end: 900 });
  assert.throws(() => parseMediaRange('90-20'), /Expected a media range/u);
  await assert.rejects(
    tool.run({ url: 'http://127.0.0.1/' }, context),
    /blocked address/u,
  );
});

test('web.media reports the logged-in-site path for a sign-in check', async () => {
  const tool = webMediaTool({
    workdir: async () => assert.fail(),
    task: task(),
    config: { extractors: ['test'] },
    extractors: [
      {
        name: 'test',
        supports: () => true,
        extract: async () => {
          throw new MediaExtractionError('login');
        },
      },
    ],
  });
  assert.match(
    ((await tool.run({ url }, context)) as { hint: string }).hint,
    /web\.request_site/u,
  );
});

test('the timeout and task cancellation remove an unfinished extraction', async () => {
  for (const cancel of [false, true]) {
    const controller = new AbortController();
    const started = Promise.withResolvers<string>();
    const tool = webMediaTool({
      task: { ...task(), signal: controller.signal },
      workdir: async () => assert.fail('No partial should enter the workdir'),
      config: { timeoutMs: cancel ? 3000 : 150 },
      extractors: [
        {
          name: 'stalled',
          supports: () => true,
          async extract(_request, { outputDirectory }) {
            const partial = join(outputDirectory, 'media.part');
            await writeFile(partial, 'partial');
            started.resolve(partial);
            return new Promise(() => {});
          },
        },
      ],
    });
    const pending = tool.run({ url, extractor: 'stalled' }, context);
    const partial = await started.promise;
    if (cancel) {
      controller.abort(new Error('Cancelled task'));
      await assert.rejects(pending, /Cancelled task/u);
    } else {
      assert.match(((await pending) as { hint: string }).hint, /timed out/u);
    }
    await assert.rejects(lstat(partial), { code: 'ENOENT' });
  }
});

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

test('guarded media download checks declared size and deletes streamed partials', async (t) => {
  const path = join(await directory(t), 'media');
  for (const headers of [{ 'content-length': '10' }, {}] as Record<
    string,
    string
  >[]) {
    const response = Object.assign(
      Readable.from([Buffer.from('12345'), Buffer.from('67890')]),
      {
        headers,
        statusCode: 200,
      },
    );
    await assert.rejects(
      downloadMedia(new URL(url), path, 8, context.signal, {
        io: {
          resolve: async () => ['93.184.216.34'],
          connect: connectWebSocket,
          request: async () => response,
        },
      }),
      MediaSizeLimit,
    );
    assert.ok(response.destroyed);
    await assert.rejects(lstat(path), { code: 'ENOENT' });
  }
});

test('web.media keeps the chosen full subtitle and timestamped excerpt', async (t) => {
  const workdir = await directory(t);
  const srt = '1\n00:00:03,000 --> 00:00:04,000\n<i>A manual caption</i>\n';
  const tool = webMediaTool({
    workdir: async () => workdir,
    task: task(),
    extractors: [
      {
        name: 'test',
        supports: () => true,
        async extract(_request, { outputDirectory }) {
          await writeFile(join(outputDirectory, 'test.srt'), srt);
          return {
            language: 'ja',
            subtitles: [
              { language: 'ja', kind: 'auto' },
              { language: 'en', kind: 'manual', path: 'test.srt' },
              { language: 'zh', kind: 'manual' },
            ],
          };
        },
      },
    ],
  });
  const result = (await tool.run(
    { url, extractor: 'test', subtitles: ['ja', 'en', 'zh'], download: false },
    context,
  )) as {
    availableSubtitleLanguages: string[];
    subtitles: { kind: string; path: string; text: string };
  };
  assert.equal(result.subtitles.text, '[00:03] A manual caption');
  assert.equal(result.subtitles.kind, 'manual');
  assert.deepEqual(result.availableSubtitleLanguages, ['ja', 'zh']);
  assert.equal(
    await readFile(join(workdir, result.subtitles.path), 'utf8'),
    srt,
  );
});

test('subtitle excerpts deduplicate rolling VTT captions and cap text', () => {
  const vtt =
    'WEBVTT\n\n00:00.100 --> 00:01.200\nOne two\n\n00:01.200 --> 00:03.300 align:start\n<c>One two</c> three\n\n00:03.300 --> 00:04.300\nthree four &amp; five\n';
  assert.deepEqual(mediaSubtitleText(vtt, true), {
    text: '[00:00] One two\n[00:01] three\n[00:03] four & five',
    truncated: false,
  });
  assert.deepEqual(mediaSubtitleText(vtt, true, 27), {
    text: '[00:00] One two\n[00:01] thr',
    truncated: true,
  });
});

test('ffmpeg clips a direct media URL through the supplied HTTP proxy', async (t) => {
  const command = await findFfmpeg();
  if (!command) return t.skip('ffmpeg is unavailable');
  const workdir = await directory(t);
  const fixture = join(workdir, 'fixture.mp4');
  await promisify(execFile)(command, [
    '-hide_banner',
    '-loglevel',
    'error',
    '-f',
    'lavfi',
    '-i',
    'color=c=red:s=64x32:r=4:d=10',
    '-c:v',
    'mpeg4',
    '-threads',
    '1',
    '-movflags',
    '+faststart',
    fixture,
  ]);
  const video = await readFile(fixture);
  const target = new URL('http://media.example.test/fixture.mp4');
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(request.url ?? '');
    const start = Number(
      /^bytes=(\d+)-/u.exec(request.headers.range ?? '')?.[1] ?? 0,
    );
    response.writeHead(request.headers.range ? 206 : 200, {
      'content-type': 'video/mp4',
      'content-length': video.length - start,
      ...(request.headers.range && {
        'content-range': `bytes ${start}-${video.length - 1}/${video.length}`,
      }),
    });
    response.end(video.subarray(start));
  }).listen(0, '127.0.0.1');
  t.after(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  );
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const proxy = `http://127.0.0.1:${address.port}`;
  const clip = join(workdir, 'clip.mkv');
  await clipMedia(
    command,
    target,
    clip,
    { start: 4, end: 7 },
    1024 ** 2,
    proxy,
    context.signal,
  );
  const data = await inspectMedia(command, clip, context.signal);
  assert.equal(data.duration, 3);
  assert.ok(requests.length);
  assert.ok(requests.every((request) => new URL(request).href === target.href));
});

test('web.media returns twelve timed JPEGs for video and a hint without ffmpeg', async (t) => {
  const workdir = await directory(t);
  const command = await findFfmpeg();
  const fixture = join(workdir, 'fixture.mp4');
  if (command)
    await promisify(execFile)(command, [
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=c=red:s=640x320:r=2:d=24',
      '-c:v',
      'mpeg4',
      '-threads',
      '1',
      fixture,
    ]);
  const sample = async (ffmpegCommand: typeof findFfmpeg) => {
    const tool = webMediaTool({
      workdir: async () => workdir,
      task: task(),
      ffmpegCommand,
      extractors: [
        {
          name: 'test',
          supports: () => true,
          async extract(_request, { outputDirectory }) {
            await writeFile(
              join(outputDirectory, 'clip.mp4'),
              command ? await readFile(fixture) : 'video',
            );
            return {
              file: { path: 'clip.mp4', mime: 'video/mp4', duration: 24 },
            };
          },
        },
      ],
    });
    return splitToolResult(
      await tool.run({ url, extractor: 'test', range: '90-114' }, context),
    );
  };
  const missing = await sample(async () => undefined);
  assert.match((missing.result as { hint: string }).hint, /ffmpeg is missing/u);
  assert.equal(missing.images.length, 0);
  if (!command) return;
  const { images, result } = await sample(async () => command);
  assert.equal(images.length, 12);
  assert.ok(
    images.every(
      ({ mime, data }) =>
        mime === 'image/jpeg' && Buffer.from(data, 'base64')[0] === 0xff,
    ),
  );
  const frames = (result as { frames: { timestamp: number }[] }).frames;
  assert.deepEqual(
    frames.map(({ timestamp }) => timestamp),
    frameTimestamps(24).map((value) => 90 + value),
  );
});

test('web.media exports only approved scoped cookies privately and removes them on success and failure', async (t) => {
  const workdir = await directory(t);
  let approved = false;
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
  const tool = webMediaTool({
    workdir: async () => workdir,
    task: {
      ...task(),
      persistent: {
        browser: () => browser,
        task: context.signal,
        redactions: new Set(),
        sites: () =>
          approved ? [{ match: '93.184.216.34', profile: 'main' }] : [],
      },
    },
    extractors: [
      {
        name: 'test',
        supports: () => true,
        async extract(_request, { cookieFile }) {
          if (approved) {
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
          return { description: approved ? baseCookie.value : 'public' };
        },
      },
    ],
  });
  const run = () =>
    tool.run({ url, extractor: 'test', download: false }, context);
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
});

test('media directories expire after task end and startup preserves running tasks', async (t) => {
  const workspace = await directory(t);
  const workdir = join(workspace, 'chats', 'fixture', 'chat');
  await mkdir(workdir, { recursive: true });
  const active = await createMediaDirectory(workdir, 'running');
  const stale = await createMediaDirectory(workdir, 'old');
  const now = Date.now();
  const then = new Date(now - 300_000);
  await Promise.all([utimes(active, then, then), utimes(stale, then, then)]);
  await cleanupStaleMedia(
    workspace,
    60_000,
    (id) => id === 'running',
    () => assert.fail(),
    now,
  );
  assert.ok((await lstat(active)).isDirectory());
  await assert.rejects(lstat(stale), { code: 'ENOENT' });
  const temp = await createMediaDirectory(workdir, 'task');
  await finishMediaDirectories(new Set([temp]), 'task', 40, () =>
    assert.fail(),
  );
  assert.ok((await lstat(temp)).isDirectory());
  await delay(120);
  await assert.rejects(lstat(temp), { code: 'ENOENT' });
  await finishMediaDirectories(new Set([active]), 'running', 0, () =>
    assert.fail(),
  );
  await assert.rejects(lstat(active), { code: 'ENOENT' });
});
